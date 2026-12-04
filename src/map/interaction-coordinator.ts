/**
 * The InteractionCoordinator (D-0.7.0-058 ruling 5; the ratified design
 * review's one-interaction-model section; the S1 precedence table in
 * src/config/interaction-ranks.ts).
 *
 * One map click resolves exactly ONE primary target and renders exactly
 * ONE response. The per-layer `map.on('click', layerId)` handlers this
 * replaces each opened their own popup, so a click where several layers
 * overlap stacked popups, and the shared place selection and emphasis
 * were last-writer-wins in listener-registration order (which followed
 * network completion order at boot). Here every click-bearing layer
 * REGISTERS its target instead, and arbitration is semantic and
 * deterministic: rank by the precedence table, never by paint order,
 * network completion, or registration order. Lower-priority hits are
 * reachable through the "Other map features here (n)" disclosure inside
 * the one response; choosing one replaces the response in place.
 *
 * Response sinks: in Brief a place-bearing click opens the place's
 * briefing at every width (the phone's sheet at the half detent, the
 * desktop drawer; owner, 2026-11-13) and no popup paints; the Console,
 * an embed without its sheet, and every non-place response get the one
 * coordinator-owned MapLibre popup. S4's single shell can rehost that
 * response at the foot of the left panel by swapping the sink; the
 * arbitration above it does not change.
 *
 * While a studio route owns the screen the coordinator is inert: a
 * studio selection is an explicit catalog act, and no popup may paint
 * over a studio.
 */

import * as maplibregl from 'maplibre-gl';

import { interactionRank } from '../config/interaction-ranks';
import { keyboardIdentifyEnabled } from '../config/map-chrome';
import type { InteractionTargetKind } from '../config/interaction-ranks';
import type { BoundaryKind, BoundarySelectionContext, ContainingPlaces } from '../impact/types';
import { isStateCode } from '../config/state-codes';
import { getEmphasisTargets, emphasizePlaces } from '../state/place-emphasis';
import type { EmphasisTarget } from '../state/place-emphasis';
import { openStateBriefing } from '../state/deep-link';
import { getCommittedSnapshot, onCommittedSnapshotChange } from '../state/cluster-service';
import { getPlaceSelection, setPlaceSelection, standingBriefing } from '../state/place-selection';
import type { PlaceSelection } from '../state/place-selection';
import { onStudioRouteChange, studioOwnsScreen } from '../state/studio-route';
import { getViewMode, onViewModeChange } from '../state/view-mode';
import type { LocationIdentity } from '../state/location-identity';
import {
  isCurrentBriefingIntent,
  needsBriefingOutline,
  nextBriefingIntent,
  openClickedAreaBriefing,
  openImpactPanel,
  openTechnicalInformation,
  reserveBriefingIntent
} from '../ui/impact-panel';
import { isSheetActive } from '../ui/mobile-sheet';
import { frameSelectedPlace } from '../ui/place-frame';
import { desktopPanelShowing, desktopShellEligible } from '../ui/desktop-shell';
// Types only (zero bytes): the frame itself is loaded by the one dynamic
// import below (S30D P1-FRAME), never statically, since this module sits in
// the entry graph.
import type { PopupModel, serializePopupFrame, paintAdoptedPopupFrame } from '../ui/popup-frame';
import { createChunkLoader } from '../util/chunk-retry';
import { prefersReducedMotion } from '../util/motion';

/** The click location a response builder receives. */
export interface CoordinatorClick {
  readonly lngLat: maplibregl.LngLat;
  readonly point: maplibregl.Point;
}

/**
 * What a committed target renders and establishes: EXACTLY ONE of `model`
 * or `content` (S30D P1-FRAME, 2026-10-04).
 *
 * `model` is the popup frame's typed model (src/ui/popup-frame.ts); the
 * coordinator is the frame's one caller and serializes it, so a layer module
 * imports only the frame's types. `content` is the legacy answer (an HTML
 * string or a prebuilt DOM element), which no builder gives since D1 M26c;
 * a framed string there still renders framed, and an unframed one renders
 * whole in the body (the class-name split is retired).
 * An answer carrying both or neither is a builder bug the type forbids; at
 * runtime it is declined like a null answer (the next hit answers), never
 * a dead click.
 */
export type CoordinatedResponse =
  | (ResponseCommon & {
      /** Popup content: an HTML string or a prebuilt DOM element. */
      readonly content: string | HTMLElement;
      readonly model?: never;
    })
  | (ResponseCommon & {
      /** The frame's model; the coordinator renders `serializePopupFrame(model)`. */
      readonly model: PopupModel;
      readonly content?: never;
    });

/** What every response carries beside its popup content. */
interface ResponseCommon {
  /**
   * Popup chrome options. `closeOnClick` is always forced off: the
   * coordinator owns dismissal (the next click either replaces the
   * response or, hitting nothing, closes it), and two dismissal
   * mechanisms racing on the same click is the defect class this
   * module exists to end.
   */
  readonly popupOptions?: maplibregl.PopupOptions;
  /**
   * Place-bearing responses carry the briefing context; committing one
   * sets the shared place selection and wires the briefing trigger inside
   * the content. The response clears a selection it owns on close only
   * while it is still current. The desktop panel owns its selection separately.
   */
  readonly selection?: BoundarySelectionContext;
  /** Feature-state emphasis to light on commit (boundary layers). */
  readonly emphasis?: readonly EmphasisTarget[];
}

/** One layer module's registered click target. */
export interface ClickTargetSpec {
  readonly kind: InteractionTargetKind;
  /** The clickable layer ids this target answers for. */
  readonly layerIds: readonly string[];
  /**
   * Short display label for the disclosure list. Returning null marks
   * the hit as offering nothing (an unnamed place label); it is
   * skipped in arbitration entirely.
   */
  label(feature: maplibregl.MapGeoJSONFeature): string | null;
  /**
   * Build the response for a committed hit. Returning null declines
   * the commit (arbitration falls through to the next hit).
   */
  respond(
    feature: maplibregl.MapGeoJSONFeature,
    click: CoordinatorClick,
    map: maplibregl.Map
  ): CoordinatedResponse | null;
  /**
   * A GROUP-CAPABLE target (D2 supplies one; D1 computes no group,
   * grouping-contract.md 12.1). The coordinator hands `respond` EVERY
   * labelled feature of this target's layers under the click, in rendered
   * order, taken before the first-feature collapse. The target owes the
   * rest, inside its own lazy chunk: it assembles those features into
   * sections and dedupes them by resolved group key through
   * `assembleSections` (src/map/response-sections.ts), so two hits in one
   * group make ONE section and sections are ordered by key, and it answers
   * ONE response whose sections sit inside the one popup. A null answer
   * falls back to `respond` above for the first feature, then to the next
   * hit.
   */
  readonly group?: {
    respond(
      features: readonly maplibregl.MapGeoJSONFeature[],
      click: CoordinatorClick,
      map: maplibregl.Map
    ): CoordinatedResponse | null;
  };
}

/** One arbitration candidate: a registered spec's first rendered hit. */
interface Hit {
  readonly spec: ClickTargetSpec;
  readonly feature: maplibregl.MapGeoJSONFeature;
  readonly label: string;
  /** The effective kind after the selected-place promotion. */
  readonly kind: InteractionTargetKind;
  /** Rendered order (topmost first): the deterministic same-rank tiebreak. */
  readonly order: number;
  /** A group-capable target's every labelled feature under the click, in rendered order; null otherwise. */
  readonly features: maplibregl.MapGeoJSONFeature[] | null;
}

const specs: ClickTargetSpec[] = [];
const specByLayerId = new Map<string, ClickTargetSpec>();
let currentPopup: maplibregl.Popup | null = null;
let initialized = false;

// ---------------------------------------------------------------------------
// The popup frame's one caller (S30D P1-FRAME, 2026-10-04; a Tier 2 change to
// the D1 M23 contract). Builders answer a MODEL and the coordinator turns it
// into the frame's markup, so the 5 kB frame rides no layer's chunk. It is
// loaded by ONE dynamic import, WARMED when a click target registers, so a
// click normally finds it loaded and commits synchronously exactly as a
// legacy answer does. The import goes through createChunkLoader, the layer
// loader's own recovery (src/config/layers.ts): a failed import() is cached
// in the module map, so after a failure every later demand (the next
// registration, the next click) imports the chunk under a new retry URL.
// Demands while a load is in flight share it (one module record, one
// request).
//
// THE ONE AWAIT: a commit carrying a model that lands before the chunk has
// resolved records itself as `pendingCommit` and waits. After the wait it
// does nothing unless it is STILL that record. Every route that supersedes
// it clears or replaces the record: a later commit (cleared on entry to
// `commit`, before its builder runs), a dismissal (`dismissResponse`: an
// empty click, Escape on an open response, a studio route, a mode or horizon
// switch, entering Brief with the mobile sheet active, a station popup
// adopting the slot, the briefing door), Escape during the wait itself (a handler that lives as long
// as the wait), the current response closed by its close button (`closed`,
// the adopted station popup's included), the map's removal, the test reset,
// and the mobile Brief sheet ACTIVATING with no view-mode change (a resize
// below the phone breakpoint, an embed transition): activation settles
// synchronously and resizes the map, and on that resize a commit the sheet
// would then take is retired, so a sheet that deactivates again before the
// wait ends cannot hand it back. Nothing is written before the wait: no selection, no emphasis, no
// dismissal of the response on screen, no sink call.
// ---------------------------------------------------------------------------

const loadFrameChunk = createChunkLoader(() => import('../ui/popup-frame'), import.meta.url);
let serializeFrame: typeof serializePopupFrame | null = null;
let paintAdoptedFrame: typeof paintAdoptedPopupFrame | null = null;
/** The waiting commit; `briefRoute` says whether the place's briefing would now take it. */
let pendingCommit: { readonly briefRoute: () => boolean } | null = null;

function loadFrame(): Promise<void> {
  return loadFrameChunk().then((frame) => {
    serializeFrame = frame.serializePopupFrame;
    paintAdoptedFrame = frame.paintAdoptedPopupFrame;
  });
}

// ---------------------------------------------------------------------------
// The swappable response sink (S4c). The sanctioning authority is the S4
// design record section 3, S4c bullet: "the NEW structured coordinator
// response sink + the active-cluster-aware response". This file's own
// pre-existing header (the design-intent comment above) anticipated the
// same shape: a single shell rehosting the response by swapping the sink
// while the arbitration above it does not change; that sentence is this
// module's, not the design record's.
// ---------------------------------------------------------------------------

/**
 * The structured response handed to a swappable sink. The element is the
 * SAME assembled response the popup path renders: a frozen
 * `.coordinated-response-head` (title, briefing door, the "Other map
 * features here" disclosure) followed by a scrolling
 * `.coordinated-response-body` (agency line, meta, the full
 * representation caveat; D-0.7.0-072). Handing the assembled element
 * over keeps the two surfaces byte-identical in content.
 */
export interface StructuredResponse {
  readonly element: HTMLElement;
  /** The response title text, when the content carried one. */
  readonly title: string | null;
  /** True when the response established a place selection. */
  readonly placeBearing: boolean;
}

export interface ResponseSink {
  /**
   * Present the response, replacing any prior one in place. Return
   * false to DECLINE (the sink surface is not usable right now: a
   * collapsed sidebar, a narrow viewport); the coordinator then falls
   * back to its own popup, so a response is never silently dropped.
   */
  present(response: StructuredResponse): boolean;
  /** Retire the currently presented response. Idempotent. */
  dismiss(): void;
}

let sink: ResponseSink | null = null;
let sinkPresented = false;
let sinkSelection: PlaceSelection | null = null;

/**
 * Whether an Escape belongs to another control, so it never also dismisses
 * the response: one that control already used (the search box clearing its
 * query, the map-information panel closing), or one aimed inside a nested
 * surface, which owns its first Escape as in mobile-sheet.ts (some never
 * preventDefault). Every response Escape handler (sink, popup, the wait) asks.
 */
function escapeOwnedElsewhere(event: KeyboardEvent): boolean {
  const target = event.target;
  return (
    event.defaultPrevented ||
    (target instanceof HTMLElement &&
      target.closest('#impact-panel, #map-key, #map-info-panel, #place-studio-root, #layers-studio-root') !== null)
  );
}

/**
 * Escape dismisses a sink-presented response as it does a popup (the popup's
 * own handler is bindPopupKeyboard). Bound only while the sink holds one.
 */
function onSinkEscape(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !sinkPresented || escapeOwnedElsewhere(event)) return;
  dismissResponse();
}

/**
 * Install (or, with null, remove) the one alternate response sink. Only
 * PLACE-BEARING responses route to the sink, mirroring the shipped
 * mobile-sheet precedent: the map is the instrument for fire, smoke,
 * and condition responses, so those keep the map-anchored popup.
 * Installing over a presented response retires it first, so no response
 * is stranded on a surface the coordinator no longer tracks.
 */
export function setResponseSink(next: ResponseSink | null): void {
  if (sink === next) return;
  if (sinkPresented) dismissResponse();
  sink = next;
}

/**
 * Register a click target. Called from each layer module's `bindPopups`
 * (the layer-controller invokes that once, on first activation, so a
 * target registers together with its lazy chunk). Idempotent per layer
 * id so a test-driven double bind never doubles a hit.
 */
export function registerClickTarget(spec: ClickTargetSpec): void {
  if (spec.layerIds.every((id) => specByLayerId.has(id))) return;
  specs.push(spec);
  for (const id of spec.layerIds) specByLayerId.set(id, spec);
  // The identify-paths census (M23, tests/identify-paths.spec.ts): each
  // registered target appended as `kind:layerId,layerId`, space-separated,
  // DOM only, never read here.
  const census = document.getElementById('map-container');
  if (census) {
    census.setAttribute(
      'data-ddm-click-targets',
      `${census.getAttribute('data-ddm-click-targets') ?? ''} ${spec.kind}:${spec.layerIds.join(',')}`.trim()
    );
  }
  // Warm the frame chunk with the first registration (later ones share the
  // same load; after a failed warm-up a later registration tries again).
  warmPopupFrame();
}

/**
 * Warm the frame chunk: from a click target's registration, and from the
 * station layer's activation (its markers register no target, M26c), so a
 * first click or a first station popup normally paints at once. A warm-up
 * failure is silent: the paint that needs the frame reports it.
 */
export function warmPopupFrame(): void {
  if (!serializeFrame) loadFrame().catch(() => {});
}

/**
 * Bind the one map click handler and the response-sink transitions.
 * Called once at boot; registrations may arrive before or after
 * (layers register lazily as they first activate).
 */
export function initInteractionCoordinator(map: maplibregl.Map): void {
  if (initialized) return;
  initialized = true;
  map.on('click', (e) => {
    handleClick(map, e);
  });
  // The pointer shows exactly where a click would answer (same box, same
  // label filter). Set once per frame, after every layer's own hover pair in
  // the same dispatch, so a mouseleave over a still-clickable layer (the
  // state fill under everything) cannot leave the arrow showing.
  let cursorPoint: maplibregl.Point | null = null;
  map.on('mousemove', (e) => {
    if (cursorPoint === null) {
      requestAnimationFrame(() => {
        if (cursorPoint === null) return;
        map.getCanvas().style.cursor = collectHits(map, cursorPoint).length > 0 ? 'pointer' : '';
        cursorPoint = null;
      });
    }
    cursorPoint = e.point;
  });
  if (keyboardIdentifyEnabled()) bindKeyboardIdentify(map);
  // A studio owns the screen: entering one dismisses any open response
  // (the PLACE studio is a left-side route on desktop, so a lingering
  // popup would stay visibly painted on the exposed map and reappear
  // stale on return; adversarial finding 5, 2026-07-17 review).
  onStudioRouteChange((route) => {
    if (route !== null) dismissResponse();
  });
  // Entering Brief with the mobile sheet active: the sheet's at-hand
  // block is the response surface there, so a popup carried over from
  // console mode would be a second response beside it.
  onViewModeChange((mode) => {
    if (mode === 'brief' && isSheetActive()) dismissResponse();
    // A Console place click still waiting for the frame would, once in Brief, paint where Brief never shows a
    // place (the panel-foot card): retire it, as a resize that hands it to the sheet does.
    if (pendingCommit?.briefRoute()) pendingCommit = null;
  });
  // A mode or horizon switch replaces the drawn surfaces, so an open response
  // (popup or panel foot) would describe what is no longer on the map. A
  // republish in the same mode and horizon (a layer toggle, a status) keeps
  // it; a briefing opened from it holds its own selection, so it stays.
  const shownView = (): string => {
    const { selectedHazard, horizon } = getCommittedSnapshot();
    return `${selectedHazard}|${horizon}`;
  };
  let view = shownView();
  onCommittedSnapshotChange(() => {
    const next = shownView();
    if (next === view) return;
    view = next;
    dismissResponse();
  });
  // The mobile Brief sheet activating with no view-mode change (a resize, an
  // embed transition, revealSheetAtPeek) settles synchronously, and its
  // settle resizes this map before anything else (src/ui/mobile-sheet.ts,
  // settle; MapLibre fires 'resize' from inside the call): a commit waiting
  // for the frame that the sheet would now take is retired then and there,
  // so activation wins and is remembered even if the sheet deactivates again
  // before the wait ends. Any other resize re-checks the same predicate.
  map.on('resize', () => {
    if (pendingCommit?.briefRoute()) pendingCommit = null;
  });
  // The map's removal retires a commit still waiting for the frame: a popup
  // on the map retires one through its own close, but a first cold click
  // has no popup yet.
  map.on('remove', () => {
    pendingCommit = null;
    cancelDoor();
  });
}

/**
 * Adopt a popup the coordinator did not create as THE current response.
 *
 * The one shipped popup producer outside the registration path is the
 * telemetry station marker: markers are DOM elements in the canvas
 * container, their popups open through MapLibre's own marker click
 * observer (or Enter/Space on the marker element), and their features
 * are invisible to queryRenderedFeatures, so they can never arbitrate
 * as rendered hits. A station is the table's top 'point-event', so the
 * station popup WINS the click: adopting it dismisses any coordinator
 * response (including one committed earlier in the same click's event
 * dispatch, since the boot-bound coordinator listener runs before the
 * marker's later-registered one), and the adopted popup then occupies
 * the single response slot so the next commit or empty click retires
 * it like any other response.
 *
 * Since D1 M26c the adopter paints only through the returned handle: it
 * hands a MODEL, and the coordinator, the frame's one caller, paints the
 * frame into the adopted popup (`paintAdopted`).
 */
export function adoptExternalResponse(
  popup: maplibregl.Popup,
  map: maplibregl.Map,
  origin: HTMLElement
): ExternalResponse {
  replacingPopup = true;
  try {
    dismissResponse();
  } finally {
    replacingPopup = false;
  }
  // The native popup may already have focused its close control before its
  // open event reaches us. Its opener explicitly supplies the return target.
  focusBeforeCommit = origin;
  const token = {};
  adoption = token;
  const closeKeyboard = bindPopupKeyboard(popup, map);
  popup.once('close', () => {
    if (adoption === token) adoption = null;
    closed(popup);
    closeKeyboard();
  });
  currentPopup = popup;
  return { paint: (model, mount) => paintAdopted(popup, token, model, mount) };
}

/** What an adopter paints through (D1 M26c). */
export interface ExternalResponse {
  /**
   * Paint the adopted popup with the frame of `model`, head and body
   * together, then run `mount` on the painted frame root (a lazy builder's
   * own drawing, PF1). Ignored once this adoption is no longer the current
   * response: closed, replaced, dismissed, or the popup adopted again.
   */
  paint(model: PopupModel, mount?: (root: HTMLElement) => void): void;
}

/** The current adoption's token; null when no adopted popup is the response. */
let adoption: object | null = null;

/**
 * Paint an adoption's model (D1 M26c). The first paint sets the popup's
 * content (MapLibre then builds its element); a repaint (the live read, or
 * a reopen over the last paint) replaces the frame root whole, and focus
 * that was on a control inside it moves to the same control in the new one.
 * The adopted card takes the coordinated classes, so the tier table, the
 * close seat and the framed measure hold for it as for the coordinator's own
 * popup. A paint that lands before the frame chunk waits for it, and after
 * the wait paints only if its adoption is still current; a chunk that fails,
 * or a model the frame refuses after the wait, is reported and dismissed as
 * a commit's is (`frameFailed`). A model refused warm throws to the adopter
 * (a caller bug, as for a click target).
 */
function paintAdopted(
  popup: maplibregl.Popup,
  token: object,
  model: PopupModel,
  mount: ((root: HTMLElement) => void) | undefined
): void {
  if (adoption !== token) return;
  if (!serializeFrame) {
    loadFrame().then(
      () => {
        try {
          paintAdopted(popup, token, model, mount);
        } catch (err) {
          frameFailed(err);
        }
      },
      (err: unknown) => {
        if (adoption === token) frameFailed(err);
      }
    );
    return;
  }
  const holder = document.createElement('div');
  holder.innerHTML = serializeFrame(model);
  const frame = takeFrame(holder);
  if (!frame) return;
  paintAdoptedFrame!(popup, frame, mount);
}

/**
 * The current response's popup closed by a route other than
 * `dismissResponse` (its close button): the slot empties, and a commit still
 * waiting for the frame is retired with it (a dismissal wins).
 */
function closed(popup: maplibregl.Popup): void {
  if (currentPopup !== popup) return;
  currentPopup = null;
  pendingCommit = null;
}

/** TEST SEAM: reset module state between jsdom-style unit runs. */
export function resetInteractionCoordinatorForTest(): void {
  specs.length = 0;
  specByLayerId.clear();
  currentPopup = null;
  adoption = null;
  initialized = false;
  sink = null;
  sinkPresented = false;
  sinkSelection = null;
  document.removeEventListener('keydown', onSinkEscape);
  // A waiting commit never outlives a reset, and the frame is forgotten so
  // the next registration warms it again (a test can then commit cold).
  pendingCommit = null;
  cancelDoor();
  serializeFrame = null;
  paintAdoptedFrame = null;
  focusBeforeCommit = null;
  // The census stamp follows the registry, so a re-registration after a
  // reset never appends a stale or duplicate token.
  document.getElementById('map-container')?.removeAttribute('data-ddm-click-targets');
}

/**
 * Keyboard identify (S30D D1 M28; interface-chrome R3 a), behind
 * KEYBOARD_IDENTIFY in src/config/map-chrome.ts. Enter or Space on the
 * focused canvas commits a coordinator click at the canvas centre, the
 * point the focus-only cross marks (app.css), through the same collection
 * and `commit` a pointer click takes, so arbitration, sinks and dismissal
 * are unchanged. MapLibre's own keyboard handler binds neither key. The
 * popup takes focus on open (MapLibre focusAfterOpen) and Escape returns
 * it to the canvas (focus return, below). A place response the panel-foot
 * sink takes keeps that sink's own rule: it appears without moving focus
 * and is announced by its live region (panel-response.tsx).
 */
function bindKeyboardIdentify(map: maplibregl.Map): void {
  const canvas = map.getCanvas();
  map.getContainer().setAttribute('data-ddm-keyboard-identify', '');
  canvas.addEventListener('keydown', (e) => {
    if ((e.key !== 'Enter' && e.key !== ' ') || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) {
      return;
    }
    e.preventDefault();
    cancelDoor();
    if (studioOwnsScreen()) return;
    noteFocusBeforeCommit();
    const point = new maplibregl.Point(canvas.clientWidth / 2, canvas.clientHeight / 2);
    const hits = collectHits(map, point);
    if (hits.length === 0) dismissResponse();
    else commit(map, hits, hits[0]!, { lngLat: map.unproject(point), point });
  });
}

/**
 * A named door (I16): a map key button identifies one registered target at a
 * known position through the click's own collection and commit, so the
 * popup, its "Other map features here" list and Escape's focus return to the
 * door are a click's. `named`, when given, picks the one feature the door
 * names (a storm's advisory point) before the registration's first-feature
 * collapse; neither another target nor another feature opens in its place.
 * Out of view, the camera eases there first (a jump under reduced motion).
 * A miss (tiles still drawing) is looked at again for a bounded time, then
 * dismissed. A newer door, a map click, a dismissal, Escape or Tab cancels a pending one.
 * Map-wide keyboard identify stays behind KEYBOARD_IDENTIFY.
 */
export function identifyAt(
  map: maplibregl.Map,
  layerIds: readonly string[],
  lng: number,
  lat: number,
  named?: (feature: maplibregl.MapGeoJSONFeature) => boolean
): void {
  cancelDoor();
  if (studioOwnsScreen()) return;
  // The opener as the door is pressed, before any camera move or retry.
  const opener = document.activeElement;
  const isTarget = (f: maplibregl.MapGeoJSONFeature): boolean =>
    layerIds.includes(f.layer.id) && (named?.(f) ?? true);
  // The world copy nearest the view (ENSO frames the Pacific across the antimeridian).
  const at = { lng: lng + 360 * Math.round((map.getCenter().lng - lng) / 360), lat };
  let deadline: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run = (): void => {
    timer = null;
    if (pendingDoor !== cancel) return;
    if (studioOwnsScreen()) {
      cancelDoor();
      return;
    }
    const point = map.project(at);
    const hits = collectHits(map, point, isTarget);
    const primary = hits.find((h) => isTarget(h.feature));
    deadline ??= Date.now() + DOOR_WAIT_MS;
    if (primary) {
      cancelDoor();
      noteFocusBeforeCommit(opener);
      commit(map, hits, primary, { lngLat: map.unproject(point), point });
    } else if (Date.now() < deadline) {
      // Tiles at a new view can still be drawing: look again shortly.
      timer = setTimeout(run, DOOR_RETRY_MS);
    } else {
      cancelDoor();
      dismissResponse();
    }
  };
  // Escape or Tab while the door waits (no popup yet, so no popup Escape
  // handler) means the person moved on: no popup opens later to take their focus.
  // shortcut: a pointer move to another control does not cancel, only a map click
  // does; add a focusin cancel (guarding the opener) if that jump is reported.
  const onEscape = (e: KeyboardEvent): void => {
    if ((e.key === 'Escape' || e.key === 'Tab') && pendingDoor === cancel) cancelDoor();
  };
  const cancel = (): void => {
    if (timer !== null) clearTimeout(timer);
    map.off('moveend', run);
    document.removeEventListener('keydown', onEscape);
  };
  pendingDoor = cancel;
  document.addEventListener('keydown', onEscape);
  const { x, y } = map.project(at);
  const canvas = map.getCanvas();
  if (x >= 0 && y >= 0 && x <= canvas.clientWidth && y <= canvas.clientHeight) {
    run();
    return;
  }
  // Bound before the ease: a reduced-motion jump ends its move inside easeTo.
  map.once('moveend', run);
  map.easeTo({ center: [at.lng, at.lat], ...(prefersReducedMotion() ? { animate: false } : {}) });
}

/** How long a named door looks again for its feature after a miss, and how often. */
const DOOR_WAIT_MS = 2000;
const DOOR_RETRY_MS = 100;

/** The pending named door's cancel; null when none is pending. */
let pendingDoor: (() => void) | null = null;

function cancelDoor(): void {
  const cancel = pendingDoor;
  pendingDoor = null;
  cancel?.();
}

function handleClick(map: maplibregl.Map, e: maplibregl.MapMouseEvent): void {
  cancelDoor();
  if (studioOwnsScreen()) return;
  noteFocusBeforeCommit();
  const hits = collectHits(map, e.point);
  const click: CoordinatorClick = { lngLat: e.lngLat, point: e.point };
  if (hits.length === 0) {
    dismissResponse();
    return;
  }
  commit(map, hits, hits[0]!, click);
}

// ---------------------------------------------------------------------------
// Focus return (S30D D1 M28; interface-chrome-popups-text.md section 2.7,
// the focus table, P3). A popup that closes while focus is inside it hands
// focus back to the element focused before the commit, when that element
// is still connected and visible, otherwise to the canvas; never to the
// page. A replacement in place (the "Other map features here" switcher, a
// re-commit) keeps the first commit's element and returns nothing, since
// the new popup takes focus on open. Focus that already left the popup for
// a real element (a pointer press elsewhere, the briefing door) stays there.
// ---------------------------------------------------------------------------

let focusBeforeCommit: Element | null = null;
let replacingPopup = false;

/** Remember what had focus as a commit starts, unless it is inside the response it replaces. */
function noteFocusBeforeCommit(active: Element | null = document.activeElement): void {
  if (!currentPopup?.getElement()?.contains(active)) focusBeforeCommit = active;
}

function returnFocus(map: maplibregl.Map): void {
  const active = document.activeElement;
  if (active && active !== document.body) return;
  let before = focusBeforeCommit;
  focusBeforeCommit = null;
  // A key re-render replaces a named door's button (src/ui/map-key.ts): find its replacement by name.
  const door = before instanceof HTMLElement && !before.isConnected ? before.getAttribute('data-feature-door') : null;
  if (door !== null) before = document.querySelector(`[data-feature-door="${CSS.escape(door)}"]`);
  const target =
    before instanceof HTMLElement && before.isConnected && before.getClientRects().length > 0
      ? before
      : map.getCanvas();
  target.focus({ preventScroll: true });
}

/** One Escape/focus lifecycle for both created and adopted popups. */
function bindPopupKeyboard(popup: maplibregl.Popup, map: maplibregl.Map): () => void {
  const contains = (target: EventTarget | null): boolean =>
    target instanceof Node && (popup.getElement()?.contains(target) ?? false);
  let focusInside = contains(document.activeElement);
  const onEscape = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && currentPopup === popup && !escapeOwnedElsewhere(event)) dismissResponse();
  };
  // An adopted popup can open before its lazy frame creates any DOM. Listen
  // on the document so the first paint and later hydration keep the same
  // focus lifecycle even when the popup's element is not available yet.
  const onFocusIn = (event: FocusEvent): void => {
    focusInside = contains(event.target);
  };
  const onFocusOut = (event: FocusEvent): void => {
    if (event.relatedTarget instanceof Node && !contains(event.relatedTarget)) focusInside = false;
  };
  document.addEventListener('keydown', onEscape);
  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('focusout', onFocusOut);
  return () => {
    document.removeEventListener('keydown', onEscape);
    document.removeEventListener('focusin', onFocusIn);
    document.removeEventListener('focusout', onFocusOut);
    if (focusInside && !replacingPopup) returnFocus(map);
  };
}

/**
 * Pointer-sized click tolerance (EF-7). A bare-point
 * `queryRenderedFeatures` demands sub-pixel accuracy, which makes a thin
 * hydrography line, a small island, or a narrow boundary sliver effectively
 * unclickable, and a finger lands further from what it aims at than a mouse
 * does. The click therefore queries a small box around the point, mirroring
 * the hover inspector (src/ui/hover-inspector.ts, BOX = 3). Arbitration is
 * untouched: candidates are still ranked by the precedence table and then
 * rendered order, so a direct hit still wins and everything else stays
 * reachable through the one response's other-features disclosure.
 */
const CLICK_BOX_FINE_PX = 6;
const CLICK_BOX_COARSE_PX = 12;

function clickBoxRadius(): number {
  return window.matchMedia?.('(pointer: coarse)').matches === true
    ? CLICK_BOX_COARSE_PX
    : CLICK_BOX_FINE_PX;
}

/**
 * Collect and rank the candidates under the click point: one query over
 * every present registered layer, the first rendered feature per
 * registration, ranked by the precedence table with the selected-place
 * promotion (a hit that IS the currently emphasized place outranks its
 * own class; re-clicking inside a selected boundary re-affirms it
 * rather than switching subjects). Same-rank ties break by rendered
 * order, which is deterministic under the E1 z-order. A named door's
 * `named` features are taken first, so its registration's hit is the named
 * feature (each keeps its rendered order for the tiebreak).
 */
function collectHits(
  map: maplibregl.Map,
  point: maplibregl.Point,
  named?: (feature: maplibregl.MapGeoJSONFeature) => boolean
): Hit[] {
  const present = [...specByLayerId.keys()].filter((id) => map.getLayer(id));
  if (present.length === 0) return [];

  const radius = clickBoxRadius();
  const box: [maplibregl.PointLike, maplibregl.PointLike] = [
    [point.x - radius, point.y - radius],
    [point.x + radius, point.y + radius]
  ];
  const features = [...map.queryRenderedFeatures(box, { layers: present }).entries()];
  if (named) features.sort((a, b) => Number(named(b[1])) - Number(named(a[1])));
  const hits: Hit[] = [];
  const taken = new Map<ClickTargetSpec, Hit>();

  // The first-feature collapse per registration. The collection seam sits
  // before it (tests/interaction-coordinator-collect.test.mjs): a
  // group-capable target's hit keeps every later labelled feature too.
  for (const [order, feature] of features) {
    const spec = specByLayerId.get(feature.layer.id);
    if (!spec) continue;
    const prior = taken.get(spec);
    if (prior && !prior.features) continue;
    const label = spec.label(feature);
    if (label === null) continue;
    if (prior) {
      prior.features?.push(feature);
      continue;
    }
    const hit: Hit = {
      spec,
      feature,
      label,
      kind: isSelectedPlace(feature, label) ? 'selected-place' : spec.kind,
      order,
      features: spec.group ? [feature] : null
    };
    taken.set(spec, hit);
    hits.push(hit);
  }

  hits.sort(
    (a, b) => interactionRank(a.kind) - interactionRank(b.kind) || a.order - b.order
  );
  return hits;
}

/**
 * Whether this hit IS the currently selected place, by either identity
 * the application carries: the feature-state emphasis (boundary clicks,
 * the search's multi-representation emphasis, studio restores), or,
 * where a selection exists without an emphasis identity (the
 * summary-first state search, an ecoregion selection), an exact label
 * match against the place-selection store. The label comparison is
 * deliberately exact-string: where a source's display name diverges
 * from the stored selection label, the promotion honestly does not
 * apply rather than fuzzy-matching a sovereign boundary.
 */
function isSelectedPlace(feature: maplibregl.MapGeoJSONFeature, label: string): boolean {
  if (feature.id !== undefined && feature.id !== null) {
    const source = feature.source;
    const sourceLayer = feature.sourceLayer ?? undefined;
    const emphasized = getEmphasisTargets().some(
      (t) => t.source === source && t.id === feature.id && t.sourceLayer === sourceLayer
    );
    if (emphasized) return true;
  }
  const selection = getPlaceSelection();
  return selection !== null && selection.label === label;
}

/**
 * Commit one hit as the primary response. The full hit list rides along
 * so the disclosure can offer every other candidate, and choosing one
 * re-commits it in place (the former primary joins the disclosure). A
 * group-capable target answers for every feature under the click first
 * (ClickTargetSpec.group); its null falls back to its single response for
 * the first feature, and a hit that declines both drops out and the next
 * one is tried.
 *
 * A MODEL answer needs the frame (S30D P1-FRAME). Normally it is already
 * loaded and the commit finishes synchronously, as a legacy answer does.
 * If not, the commit waits (THE ONE AWAIT, the block comment at
 * `loadFrameChunk`), writing nothing first, and finishes only if it is
 * still the pending commit (Escape meanwhile, or the mobile Brief sheet
 * activating to take it, retires it). A load that fails, if still pending,
 * is reported once and dismisses (a click that yields no response
 * dismisses, as an empty click does); the next click tries the chunk again.
 * The mobile Brief sheet route paints no popup, so it never waits. A model
 * the frame refuses throws its PopupFrameError before any selection or
 * emphasis is written: on a warm commit to the caller, exactly as a
 * builder's own serializer call did (a caller bug, never a data condition;
 * M23); after a wait, where no caller can see it, it is reported and
 * dismissed like a failed load. Only that refusal is caught after a wait: a
 * failure in the rendering that follows propagates, as it does warm.
 */
function commit(
  map: maplibregl.Map,
  hits: readonly Hit[],
  primary: Hit,
  click: CoordinatorClick
): void {
  // A later commit retires a waiting one before it asks its builder, so even
  // a builder that throws cannot leave the earlier commit to paint later.
  pendingCommit = null;
  const response =
    answer(primary.features && primary.spec.group?.respond(primary.features, click, map)) ??
    answer(primary.spec.respond(primary.feature, click, map));
  if (!response) {
    const rest = hits.filter((h) => h !== primary);
    if (rest.length > 0) commit(map, rest, rest[0]!, click);
    else dismissResponse();
    return;
  }

  // In Brief, a place-bearing click goes to that place's briefing and no
  // popup paints (owner, 2026-11-13: "clicking on a place should open the
  // impact briefing drawer"). On the desktop panel the click selects and
  // frames the place and the panel's IMPACT BRIEF button opens the briefing
  // (owner, 2026-12-03; see `finish`). The phone's sheet (at the half
  // detent, as the shipped U2 route did), an embed whose sheet is up and a
  // collapsed panel open it at once. The Console is the instrument and keeps
  // its popup; an embed keeps its popup unless its sheet is up. Non-place
  // responses keep their popups everywhere. Decided before the selection
  // writes below: nothing those writes notify changes the view mode, the
  // sheet detent or the embed class, so it is the same decision.
  const briefRoute = (): boolean =>
    !!response.selection &&
    getViewMode() === 'brief' &&
    (isSheetActive() || !document.getElementById('app')?.classList.contains('embed'));
  const brief = briefRoute();
  // The markup, always taken before `finish` writes anything, so a refused
  // model throws before any write.
  const markup = (): string | HTMLElement | undefined =>
    brief || response.model === undefined ? response.content : serializeFrame!(response.model);

  const finish = (content: string | HTMLElement | undefined): void => {
    // Set selection before dismissing the outgoing response, whose close clears the
    // selection only if it still owns it.
    // A place-bearing commit OWNS the emphasis state: it lights what the
    // response supplies and clears a prior subject's emphasis when it
    // supplies none (an ecoregion response replacing a reservation must
    // not leave the reservation lit; adversarial finding 3). A non-place
    // commit deliberately leaves selection and emphasis alone: a selected
    // briefing place is cleared only by its own explicit control
    // (D-0.7.0-041; src/ui/view-shell.ts reopenSelectedPlace), so a fire
    // or condition click beside it never silently drops the subject.
    let selection: PlaceSelection | null = null;
    if (response.selection) {
      nextBriefingIntent();
      selection = { label: response.selection.title, context: response.selection };
      setPlaceSelection(selection);
      emphasizePlaces(map, response.emphasis ?? []);
    }

    const desktopPlace = !!response.selection && desktopPanelShowing();
    if (brief && response.selection) {
      dismissResponse();
      // On the desktop panel selecting comes first (owner 2026-12-03): the
      // click selects the place, frames it, and reveals IMPACT BRIEF and the
      // readings in the panel; the button opens the briefing, so the map
      // stays in sight and a pulsing button can be seen. Where that panel is
      // not showing (the phone's sheet, a collapsed panel, a shell that has
      // not mounted) there is no such button, and the briefing opens at once.
      if (desktopPlace) {
        frameSelectedPlace(map, response.selection);
        return;
      }
      openImpactPanel(response.selection);
      return;
    }

    renderPopup(map, response, content!, selection, desktopPlace, hits, primary, click);
    if (desktopPlace && response.selection) frameSelectedPlace(map, response.selection);
  };

  if (response.model === undefined || brief || serializeFrame) {
    finish(markup());
    return;
  }
  const record = { briefRoute };
  const intent = response.selection ? reserveBriefingIntent() : null;
  pendingCommit = record;
  const stillWanted = (): boolean => {
    if (pendingCommit !== record) return false;
    if (intent === null || isCurrentBriefingIntent(intent)) return true;
    pendingCommit = null;
    return false;
  };
  // Escape during the wait retires the commit: nothing is on screen yet, so
  // no popup's own Escape handler exists. This one lives exactly as long as
  // the wait, however it ends, acts only while this commit is still the
  // waiting one, and swallows nothing.
  const onEscape = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && stillWanted() && !escapeOwnedElsewhere(e)) dismissResponse();
  };
  document.addEventListener('keydown', onEscape);
  loadFrame().finally(() => document.removeEventListener('keydown', onEscape)).then(
    () => {
      if (!stillWanted()) return;
      // After the wait no caller sees a throw: a model the frame refuses is
      // reported and dismissed like a failed load, never left as an
      // unhandled rejection. The catch covers the serialization only, before
      // any write; the writes and the rendering after it (sink callbacks
      // included) stay outside it, so their failure can never dismiss a
      // newer response.
      let content: string | HTMLElement | undefined;
      try {
        content = markup();
      } catch (err) {
        frameFailed(err);
        return;
      }
      finish(content);
    },
    (err: unknown) => {
      if (stillWanted()) frameFailed(err);
    }
  );
}

/**
 * A model commit that cannot paint after its wait (the chunk failed to
 * load, or the frame refused the model): reported once for a developer,
 * then dismissed, as a click that yields no response is. No new wording.
 */
function frameFailed(err: unknown): void {
  console.error('[coordinator] the popup frame could not paint this response:', err);
  dismissResponse();
}

/**
 * A target's answer when it carries exactly one of `model` or `content`,
 * else null: both or neither is a builder bug the type forbids, declined
 * like a null answer (fail soft: the next hit answers, never a dead click).
 */
function answer(response: CoordinatedResponse | null | undefined): CoordinatedResponse | null {
  return response && (response.model === undefined) !== (response.content === undefined) ? response : null;
}

function renderPopup(
  map: maplibregl.Map,
  response: CoordinatedResponse,
  content: string | HTMLElement,
  selection: PlaceSelection | null,
  desktopPlace: boolean,
  hits: readonly Hit[],
  primary: Hit,
  click: CoordinatorClick
): void {
  replacingPopup = true;
  try {
    dismissResponse();
  } finally {
    replacingPopup = false;
  }

  // A FROZEN head and a SCROLLING body. Body scrolling never moves the head
  // (the body, not the card, is the scroll container via
  // .ddm-coordinated-popup); whether the head is VISIBLE at a given popup
  // size is governed solely by the canonical tier table in
  // src/ui/popup-viewport.ts, which does not promise head visibility in
  // every tier.
  //
  // D1 M23: a FRAMED response (the DOM contract of src/ui/popup-frame.ts,
  // validated in takeFrame: a model this coordinator serialized, or an
  // answer that carries the frame's markup) keeps its article as the one
  // real root. Its head and body regions take the coordinated classes the
  // tier table and the panel host rules read, and no node moves out of it
  // (listeners and the title stay where the builder put them). Every
  // builder answers a model since D1 M26c, which retired the legacy
  // class-name split (the title, the kind-of-place line, the Conditions
  // block and the door lifted out of unframed markup into the head): an
  // unframed answer, which no builder gives, renders whole in the body
  // under an empty head, and the identify-paths observer fails it.
  const raw = document.createElement('div');
  if (typeof content === 'string') raw.innerHTML = content;
  else raw.appendChild(content);
  const frame = takeFrame(raw);
  const head = frame?.head ?? document.createElement('div');
  head.classList.add('coordinated-response-head');
  const body = frame?.body ?? document.createElement('div');
  body.classList.add('coordinated-response-body');
  while (raw.firstChild) body.appendChild(raw.firstChild);

  // The escape hatch sits at the foot of the frozen head, below the door
  // (in a framed head, after the actions slot).
  const others = hits.filter((h) => h !== primary);
  if (others.length > 0) {
    head.appendChild(buildDisclosure(map, hits, others, click));
  }

  const container = frame?.root ?? document.createElement('div');
  container.classList.add('coordinated-response');
  // The committed target's layer id, for the identify-paths observer (M23).
  container.setAttribute('data-ddm-response', primary.feature.layer.id);
  if (!frame) {
    container.appendChild(head);
    container.appendChild(body);
  }
  // The sink's title: the frame's title slot (.popup-title).
  const titleNode = head.querySelector('.popup-title');

  // The frame's door opens the response's own place. On a popup that is not
  // about a place (the Nino 3.4 box, a tropical storm) it opens what its
  // builder named from the same read (`standingBriefing`): the selected
  // place, else the region's briefing as the sidebar's trigger opens it,
  // else, with nothing to brief, the panel at Technical information.
  let door = container.querySelector<HTMLButtonElement>('[data-ddm-impact-trigger]');
  const briefing = selection ?? standingBriefing();
  if (door?.matches('[data-ddm-technical-door]')) {
    // Its popup closes with the click, so the panel's close hands focus to the map.
    door.addEventListener('click', () => {
      openTechnicalInformation(map.getCanvas());
      dismissResponse();
    });
  } else if (door && briefing) {
    door.addEventListener('click', () => {
      if ('context' in briefing) {
        if (desktopShellEligible() && needsBriefingOutline(briefing)) {
          void openClickedAreaBriefing(
            briefing,
            () => container.isConnected && desktopShellEligible() && getPlaceSelection() === briefing,
            dismissResponse
          );
          return;
        }
        openImpactPanel(briefing.context);
      } else {
        const intent = nextBriefingIntent();
        void openStateBriefing(map, briefing.id, { fit: false, guard: () => isCurrentBriefingIntent(intent) });
      }
      dismissResponse();
    });
  } else if (door) {
    // Nothing to open any more (the selection cleared while the frame loaded): no dead control.
    door.remove();
    door = null;
  }

  // The swappable sink (S4c): a PLACE-BEARING response offers itself to
  // the installed sink first (the shell's panel-foot response). The sink
  // may decline (collapsed sidebar, narrow viewport), in which case the
  // popup below renders exactly as before. Non-place responses never
  // route here; the map stays the instrument for those.
  const ownedSelection = desktopPlace ? null : selection;
  if (sink && selection) {
    const presented = sink.present({
      element: container,
      title: titleNode?.textContent ?? null,
      placeBearing: true
    });
    if (presented) {
      sinkPresented = true;
      sinkSelection = ownedSelection;
      document.addEventListener('keydown', onSinkEscape);
      return;
    }
  }

  // One usable close control per sink (D1 M23; DDM-P17-T11): the close
  // button is forced AFTER a response's own options, which may still set
  // the offset and the rest (the place label asked for none, places.ts).
  // A framed card takes the frame's measure on the desktop shell through
  // `.ddm-popup-framed` (app.css), not MapLibre's 240 px default.
  const popup = new maplibregl.Popup({
    ...response.popupOptions,
    className: frame ? 'ddm-coordinated-popup ddm-popup-framed' : 'ddm-coordinated-popup',
    closeButton: true,
    closeOnClick: false
  })
    .setLngLat(click.lngLat)
    .setDOMContent(container)
    .addTo(map);

  // MapLibre focuses popup content on open but does not bind Escape.
  const closeKeyboard = bindPopupKeyboard(popup, map);
  popup.on('close', () => {
    closed(popup);
    if (ownedSelection && getPlaceSelection() === ownedSelection) setPlaceSelection(null);
    closeKeyboard();
  });
  currentPopup = popup;

  // DR-042 option a (session-ruled 2026-09-09): a NON-place response (the
  // map feature itself is the subject: drought category, fire perimeter,
  // smoke plume, alert, and their peers) painted above with no door. Try,
  // asynchronously, to resolve the tap's PLACE anyway, and if one exists
  // append a place-specific door to the already-painted head. This never
  // races the paint above (the popup is already on screen) and never
  // routes straight to the briefing (only a person clicking the door
  // opens it); see `attachConditionDoor`.
  //
  // found-139 (M26c): never for a place LABEL. A label names a populated
  // place, which is no briefing subject, so the door would open the
  // briefing for the containing Tribal land or state: a door to a place
  // the label does not name ("for Washington" on a Washington town).
  //
  // Never beside a door the frame already carries: a popup has one door.
  // The Technical information door is a placeholder a resolved place
  // replaces (a storm over land); over open water it stays.
  if (
    !selection &&
    (!door || door.matches('[data-ddm-technical-door]')) &&
    container.getAttribute('data-popup-kind') !== 'label'
  ) {
    void attachConditionDoor(map, popup, head, click);
  }
}

/**
 * The place a condition-surface or point-event tap resolves to, for
 * `attachConditionDoor` below: the containing Tribal / reservation land
 * first (D-0.8.0-052 already resolved which active layer wins that), the
 * containing state otherwise. Null over open country or open water, where
 * `resolveLocationIdentity` itself resolves nothing -- the honest case in
 * which no door is offered.
 */
function doorSubjectFromIdentity(
  identity: LocationIdentity
): { kind: BoundaryKind; title: string } | null {
  if (identity.containingTribal) {
    return { kind: identity.containingTribal.source, title: identity.containingTribal.name };
  }
  if (identity.state) {
    return { kind: 'state', title: identity.state.name };
  }
  return null;
}

/**
 * DR-042 option a: resolve a condition-surface or point-event tap's PLACE
 * through the same location-identity stack the briefing panel's own state
 * tier reads (src/state/location-identity.ts), and, only when one
 * resolves, append a place-specific door to the popup's frozen `head`.
 *
 * The popup above has ALREADY painted (this runs after `currentPopup =
 * popup`), so a slow resolve never delays or blocks the response the tap
 * aimed at; the door is a later addition a person may click, never a
 * redirect. This deliberately does NOT call `setPlaceSelection` or
 * `emphasizePlaces`: those are owned by a true boundary commit (the
 * comment above `commit`), and a condition tap must never silently
 * promote or replace the subject a selected boundary or a prior briefing
 * still owns.
 *
 * Stale guard: `currentPopup !== popup` once resolution settles means a
 * later click already replaced or dismissed this popup, so the resolved
 * door is simply dropped rather than appended to detached markup.
 */
async function attachConditionDoor(
  map: maplibregl.Map,
  popup: maplibregl.Popup,
  head: HTMLElement,
  click: CoordinatorClick
): Promise<void> {
  // Dynamic, not static: `interaction-coordinator.ts` sits in the eager
  // entry graph (first paint), and a static import of any of these three
  // drags the location-identity stack, popups.ts, and the urls catalog
  // chunk into first paint too (DDM-P11-T02 fix-wave: measured 31.1 kB to
  // 50.2 kB gzip at the entry chunk, over the DR-008 45 kB budget). This
  // path only runs after a non-place-bearing popup has ALREADY painted
  // (see the call site below), so the import cost lands on that later
  // async step, never on boot.
  let identity: LocationIdentity;
  try {
    const { resolveLocationIdentity } = await import('../state/location-identity');
    identity = await resolveLocationIdentity(
      map,
      { lng: click.lngLat.lng, lat: click.lngLat.lat },
      new AbortController().signal
    );
  } catch {
    return;
  }
  if (currentPopup !== popup || !head.isConnected) return;

  const subject = doorSubjectFromIdentity(identity);
  if (!subject) return;

  const [{ getCurrentRegion }, { buildImpactTriggerButtonHtml }] = await Promise.all([
    import('../state/region-store'),
    import('../ui/popups')
  ]);
  // A BIA land area or a Census area takes the title a click on the area itself
  // gives: the roster's gated name, its own area name beside the source.
  let areaLabel: string | undefined;
  if (subject.kind === 'bia-reservation') {
    const { loadBiaNationNames, resolveBoundaryTitle } = await import('../impact/context');
    await loadBiaNationNames().catch(() => {});
    if (currentPopup !== popup || !head.isConnected) return;
    const landArea = subject.title;
    subject.title = resolveBoundaryTitle('bia-reservation', { LARNAME: landArea });
    if (subject.title !== landArea) areaLabel = `Land area: ${landArea}`;
  } else if (subject.kind === 'aiannh') {
    const { loadBiaNationNames, loadCensusNationNames, resolveBoundaryTitle } = await import('../impact/context');
    const landArea = identity.containingTribal?.biaLandArea;
    await Promise.all([loadCensusNationNames().catch(() => {}), landArea && loadBiaNationNames().catch(() => {})]);
    if (currentPopup !== popup || !head.isConnected) return;
    const censusArea = subject.title;
    // A legal Census area over a BIA land area takes the Nation name a click on
    // the land area gives, only when the roster's gate names one (never a bare LARNAME).
    const nation = landArea && resolveBoundaryTitle('bia-reservation', { LARNAME: landArea });
    subject.title = nation && nation !== landArea ? nation : resolveBoundaryTitle('aiannh', { NAME: censusArea });
    // DRAFT wording: "Census area", the search's own sublabel word (as buildBoundaryContext).
    if (subject.title !== censusArea) areaLabel = `Census area: ${censusArea}`;
  }

  // `identity.state` came from `resolveState` (src/state/location-identity.ts
  // :201-222), which never reads a postal code off the thing this click
  // actually hit (there is none here; `properties` above is null): it
  // either hit-tests the rendered `states` fill at the point or, failing
  // that, walks the bundled Census polygons for the one containing it. Both
  // branches are a point-containment test against a state's OWN boundary,
  // never a property carried by the tapped feature, so this is
  // 'point-in-polygon' rather than 'feature-property' even on the
  // rendered-layer branch; `StateIdentity` (location-identity.ts) carries no
  // field distinguishing the two branches for a finer basis than that.
  const containing: ContainingPlaces =
    identity.state && isStateCode(identity.state.code)
      ? { state: identity.state.code, basis: 'point-in-polygon' }
      : { state: null, basis: 'none' };

  const context: BoundarySelectionContext = {
    kind: subject.kind,
    title: subject.title,
    properties: null,
    lngLat: { lng: click.lngLat.lng, lat: click.lngLat.lat },
    ...(areaLabel ? { areaLabel } : {}),
    regionKey: getCurrentRegion(),
    containing
  };

  const wrapper = document.createElement('div');
  wrapper.innerHTML = buildImpactTriggerButtonHtml(subject.title);
  const button = wrapper.firstElementChild;
  if (!(button instanceof HTMLButtonElement)) return;
  button.addEventListener('click', () => {
    openImpactPanel(context);
    dismissResponse();
  });

  // The same head order a place-bearing commit uses, before the "Other map
  // features here" disclosure: the frame's actions slot (after the source,
  // PF3).
  const actions = head.querySelector('[data-popup-slot="actions"]');
  head.querySelector('[data-ddm-technical-door]')?.remove();
  (actions ?? head).appendChild(button);
}

/**
 * The frame's DOM contract, checked on the markup itself (a model this
 * module serialized, or a legacy answer's own framed markup): the
 * content is exactly one `[data-popup-frame]` root (nothing beside it but
 * whitespace) whose only child NODES, text included, are the head region,
 * then the body region (the frame module writes no text between them, so
 * this is stricter than the identify-paths validator, which also allows
 * whitespace there). Detaches the root and returns it with its regions; null means
 * legacy content (a broken frame then renders unframed, which the
 * identify-paths observer fails once its builder has left the allowance).
 */
function takeFrame(raw: HTMLElement): { root: HTMLElement; head: HTMLElement; body: HTMLElement } | null {
  const root = raw.firstElementChild as HTMLElement | null;
  const head = root?.children[0] as HTMLElement | undefined;
  const body = root?.children[1] as HTMLElement | undefined;
  if (
    raw.childElementCount !== 1 ||
    !root?.matches('[data-popup-frame]') ||
    root.childNodes.length !== 2 ||
    !head?.matches('[data-popup-region=head]') ||
    !body?.matches('[data-popup-region=body]') ||
    raw.textContent?.trim() !== root.textContent?.trim()
  ) {
    return null;
  }
  root.remove();
  return { root, head, body };
}

/**
 * The escape hatch: a quiet disclosure listing every lower-priority
 * hit as a plain button. Native `details` keeps it keyboard and touch
 * reachable; choosing an entry replaces the primary response in place
 * (never a second popup). A group-capable target's several groups are
 * likewise never a second popup: they are sections inside the one
 * response (ClickTargetSpec.group), and the group hit is one entry here
 * like any other target.
 */
function buildDisclosure(
  map: maplibregl.Map,
  hits: readonly Hit[],
  others: readonly Hit[],
  click: CoordinatorClick
): HTMLElement {
  const details = document.createElement('details');
  details.className = 'popup-other-features';

  const summary = document.createElement('summary');
  summary.textContent = `Other map features here (${others.length})`;
  details.appendChild(summary);

  const list = document.createElement('div');
  list.className = 'popup-other-list';
  for (const other of others) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'popup-other-item';
    button.textContent = other.label;
    button.addEventListener('click', () => {
      commit(map, hits, other, click);
    });
    list.appendChild(button);
  }
  details.appendChild(list);
  return details;
}

/**
 * Close the coordinator's current response, wherever it is presented
 * (the map popup or the installed sink). The sink path clears the
 * response's place selection only if still current, exactly as the
 * popup's close handler does, so a rapid follow-up selection is never
 * clobbered by a late dismissal. A commit still waiting for the frame is
 * retired too: a dismissal wins over it.
 */
export function dismissResponse(): void {
  cancelDoor();
  pendingCommit = null;
  const popup = currentPopup;
  currentPopup = null;
  popup?.remove();
  if (sinkPresented) {
    sinkPresented = false;
    document.removeEventListener('keydown', onSinkEscape);
    const sel = sinkSelection;
    sinkSelection = null;
    sink?.dismiss();
    if (sel && getPlaceSelection() === sel) setPlaceSelection(null);
  }
}
