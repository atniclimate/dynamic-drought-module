/**
 * Embed deep-linking (E2): apply the one-shot `select` URL parameter.
 *
 * `?select=state:WA` opens the map already focused on a boundary with its
 * impact briefing open. The flagship use case is the embed contract: a
 * partner (a Tribal Nation, a state agency) embeds the module in an iframe
 * whose `src` carries `select`, so their page loads showing their place's
 * conditions and resources with zero clicks. Recommended companion
 * parameters for that use: `layers=states` (so the selected boundary is
 * visible) and `embed=true`.
 *
 * v1 wires the `state` kind against the bundled Census boundaries. Other
 * boundary kinds (an ecoregion by code, a reservation by its AIAN-LAR name)
 * extend `SelectParam` and this module without touching the URL grammar.
 *
 * The parameter is boot-time one-shot: `syncUrl` never re-emits it (see
 * `src/state/url.ts`), so the shareable URL always reflects what the user
 * actually sees. Failures (unknown code, fetch failure) surface as a toast
 * and a console warning, never a silent no-op.
 *
 * Alaska selections use the compact circular geometry bbox, then unwrap it
 * into a continuous MapLibre fit. The context carries the same compact bbox
 * so briefing envelope requests split at the antimeridian.
 */

import type * as maplibregl from 'maplibre-gl';
import type { Feature } from 'geojson';
import type { BoundarySelectionContext, ContainingPlaces } from '../impact/types';
import { postalCodeFromProperties } from '../config/geography';
import { isStateCode } from '../config/state-codes';

// The boot slice of the URL catalog, not the catalog (DR-008a): this
// resolver runs at boot and needs one bundled file.
import { BOOT_URLS } from '../config/urls-boot';
import { bboxToContinuousBounds } from '../util/bbox';
import { geometryBboxAcrossAntimeridian } from '../util/antimeridian';
import { fetchSharedJsonWithBudget, US_STATES_SHARED_KEY } from '../util/fetch';
import { parseUsStates } from '../util/geojson-checks';
import {
  isCurrentBriefingIntent,
  openImpactPanel,
  openImpactPanelUnavailable
} from '../ui/impact-panel';
import { isSheetActive, sheetCameraInset, sheetCameraSideInset } from '../ui/mobile-sheet';
import { edgeColumnInset } from '../ui/edge-column';
import { clearEmphasis } from './place-emphasis';
import { setPlaceSelection } from './place-selection';
import { getCurrentRegion } from './region-store';
import { showToast } from '../ui/overlay';
import type { SelectParam } from './url';

/** Per-call budget for the bundled boundaries fetch (same-origin). */
const FETCH_TIMEOUT_MS = 10_000;

/**
 * Panel-aware camera padding (U1, headroom A2; extended to the U2
 * three-detent model): a briefing fit always precedes the panel opening
 * over the map, so the framed boundary must not end up hidden under it.
 *
 * THE PAD FOLLOWS THE PANEL THAT WILL ACTUALLY RENDER (U-UX-FIX-1
 * DEF-5): `panelWillOpen` says whether THIS open will put the impact
 * panel over the map. A path that opens no right-side panel (Locate while
 * its sheet is closed) must not reserve the desktop right pad: that
 * shrank the effective viewport by up to 480px and computed a fit zoom
 * for a panel that never appeared (Washington at 5.71 instead of ~6.52,
 * Alberta in frame). Paths where the panel does open keep their exact
 * pre-fix padding values.
 *
 * Three cases:
 * - Desktop and tablet: the briefing covers the whole map, as a studio
 *   does (owner, 2026-11-13), so there is no band to keep clear. The
 *   pad is the symmetric margin either way, and "Back to map" reveals
 *   the place centred.
 * - Mobile with the phone sheet active: the briefing answers in a window
 *   that covers the whole screen (owner, 2026-11-13), so `sheetCameraInset`
 *   and `sheetCameraSideInset` are 0 and the fit centres the place for the
 *   moment the reader goes back to the map, clear of the right-edge column
 *   it returns to (`edgeColumnInset`).
 * - Mobile without the sheet (embed keeps today's hidden-chrome
 *   semantics; the no-JavaScript fallback stacks): the briefing overlay
 *   still covers the lower viewport, so the pre-U2 transient bottom pad
 *   stays; with no overlay coming, aesthetic margins only.
 */
export function briefingCameraPadding(panelWillOpen: boolean): maplibregl.PaddingOptions {
  const mobile = window.matchMedia('(max-width: 720px)').matches;
  if (mobile && isSheetActive()) {
    return {
      top: 24,
      left: 24 + sheetCameraSideInset(),
      // The right-edge column stays on screen with a sheet open.
      right: 24 + edgeColumnInset(),
      bottom: 24 + (panelWillOpen ? sheetCameraInset() : 0)
    };
  }
  if (mobile) {
    return {
      top: 24,
      left: 24,
      right: 24,
      bottom: panelWillOpen
        ? Math.min(Math.round(window.innerHeight * 0.45), 420)
        : 24
    };
  }
  // The full-cover briefing leaves no part of the map beside it, so the pad is uniform.
  return { top: 40, left: 40, bottom: 40, right: 40 };
}

/**
 * Apply a captured `select` parameter. Called once from boot, after the
 * sidebar has applied the region framing, so the deep link's fitBounds wins
 * over the region's (the more specific intent prevails).
 *
 * The caller captures the parameter with `parseSelectParam()` BEFORE the
 * sidebar boots: the sidebar's first `syncUrl` rewrites the URL via
 * `history.replaceState` and (deliberately) drops `select`, so parsing here
 * would race the rewrite and lose. The caller also captures the briefing
 * intent and supplies a route guard so a deferred command yields when a
 * newer briefing or route takes precedence.
 */
export async function applyDeepLink(
  map: maplibregl.Map,
  select: SelectParam,
  intent: number,
  routeGuard: () => boolean
): Promise<void> {
  // A fresh deep link frames the state (fit: true); the shared helper below is
  // also called by the keyboard region-briefing trigger with fit: false so it
  // preserves the user's current framing (#9). The deep link is boot-time
  // intent, so it carries the standard yield guard (U1 adversarial-review
  // fix): a briefing the user opens or closes while this boundary fetch is
  // in flight is NEWER intent and wins; the late deep link then yields
  // instead of stomping it.
  const guard = () => isCurrentBriefingIntent(intent) && routeGuard();
  if (!guard()) return;
  await openStateBriefing(map, select.id, {
    fit: true,
    guard
  });
}

/**
 * Open the impact briefing for a state by its two-letter USPS code.
 * Shared by the `select` deep link and the sidebar region-briefing trigger
 * (critical-review #9, the keyboard-reachable path to the briefing). Fetches
 * the bundled state boundary, optionally frames it, and opens the panel with
 * the same boundary context a map click would build (or, with `open: false`,
 * makes that context the selection and opens nothing). Failures surface as a
 * toast and a console warning, never a silent no-op; a caller whose `guard`
 * has gone false is owed neither the open nor a toast.
 * Returns the facade token when a regular briefing open was requested.
 */
export async function openStateBriefing(
  map: maplibregl.Map,
  stusps: string,
  opts: {
    fit?: boolean;
    /**
     * Evaluated after the boundary fetch, immediately before the panel
     * opens; returning false yields silently (no toast). Async openers
     * (the select= deep link, the region-briefing trigger) pass a guard
     * so a late-resolving open never overrides a briefing the user has
     * interacted with meanwhile.
     */
    guard?: () => boolean;
    /**
     * Widen the fit for chrome only the caller knows is over the map
     * (Locate's card rides above the sheet). It is handed the panel-aware
     * padding and returns the padding to use; it never replaces the rule.
     */
    padding?: (base: maplibregl.PaddingOptions) => maplibregl.PaddingOptions;
    /**
     * False selects the State without opening its briefing: the place becomes
     * the selection (framed when `fit` asks), and the desktop panel's IMPACT
     * BRIEF button is the door to the briefing (owner 2026-12-03). Omitted or
     * true opens the briefing. Read after the guard at completion, so a getter
     * can answer for the current shell.
     */
    open?: boolean;
  } = {}
): Promise<number | undefined> {
  // The words of a selection that failed, where a briefing was never asked for.
  const notSelected = 'The State could not be selected right now. Try again in a moment.';
  let feature: Feature | undefined;
  try {
    // Shared, page-lifetime transport (DDM-P14-T06): this opener never had a
    // cancellation seam of its own (the prior call passed a `null` master
    // signal, timeout-only), so a fresh controller stands in for it; nothing
    // else ever aborts it, which reproduces that same "no external cancel"
    // behavior while still letting this consumer's own wait be counted and
    // released like every other. Joins whatever fetch the states layer, the
    // Place studio, or another reader already made for the same bundled
    // file. `fc.features.find` below is read-only, so sharing the reference
    // is safe.
    const fc = await fetchSharedJsonWithBudget(
      US_STATES_SHARED_KEY,
      BOOT_URLS.usStatesLocal,
      null,
      new AbortController().signal,
      FETCH_TIMEOUT_MS,
      parseUsStates
    );
    const wanted = stusps.toUpperCase();
    feature = fc.features.find((f) => {
      const code = f.properties?.STUSPS;
      return typeof code === 'string' && code.toUpperCase() === wanted;
    });
  } catch (err) {
    console.warn('[briefing] state boundaries fetch failed.', err);
    // A person who has moved on since the open began is owed no toast for it.
    if (!opts.guard || opts.guard()) {
      showToast(
        opts.open === false ? notSelected : 'The impact briefing could not load the state boundaries.'
      );
    }
    return;
  }

  if (opts.guard && !opts.guard()) return;

  if (!feature) {
    console.warn(`[briefing] unknown state code "${stusps}".`);
    showToast(`No boundary found for state code ${stusps}.`);
    return;
  }

  const bbox = geometryBboxAcrossAntimeridian(feature.geometry);
  let lngLat: BoundarySelectionContext['lngLat'];
  try {
    if (!bbox) throw new Error('Missing State boundary bounds.');
    // Both selection and the briefing can read point sources at this location.
    // Keep the helper lazy and require a verified point before creating either.
    const { representativePoint } = await import('../util/point-in-polygon');
    const point = representativePoint(feature.geometry, bbox);
    if (!point) throw new Error('No interior point in the State boundary.');
    lngLat = point;
  } catch (err) {
    if (!opts.guard || opts.guard()) {
      console.warn('[briefing] State interior point could not be resolved.', err);
      showToast(
        opts.open === false ? notSelected : 'The impact briefing could not locate a point inside the state.'
      );
    }
    return;
  }
  let buildBoundaryContext: typeof import('../impact/context').buildBoundaryContext;
  try {
    ({ buildBoundaryContext } = await import('../impact/context'));
  } catch {
    if (!opts.guard || opts.guard()) {
      // A select-only call asked for no briefing, so no briefing window answers
      // its failure: it fails as any selection fails, with nothing selected and
      // the camera where it was.
      if (opts.open === false) {
        showToast(notSelected);
        return;
      }
      const name = feature.properties?.NAME;
      // This fallback fires only when the `../impact/context` module itself
      // fails to load, not from a missing STUSPS: `feature` was just found
      // BY matching its own STUSPS against `stusps` above, so its own
      // property is exactly what this context already knows, honestly
      // reported as 'feature-property' rather than left null.
      const rawCode = postalCodeFromProperties(feature.properties ?? null);
      const containing: ContainingPlaces =
        rawCode !== null && isStateCode(rawCode)
          ? { state: rawCode, basis: 'feature-property' }
          : { state: null, basis: 'none' };
      const context: BoundarySelectionContext = {
        kind: 'state',
        title:
          typeof name === 'string' && name.length > 0
            ? name
            : stusps.toUpperCase(),
        properties: feature.properties ?? null,
        lngLat,
        bbox,
        serviceBbox: bbox,
        regionKey: getCurrentRegion(),
        containing
      };
      openImpactPanelUnavailable(context);
    }
    return;
  }
  if (opts.guard && !opts.guard()) return;
  const panelWillOpen = opts.open !== false;

  // An open puts the impact panel over the map (the deep link, a search pick
  // off the desktop panel and the briefing trigger), so the camera pad reserves
  // the panel's side. Mobile full panels leave the map visible, so a requested
  // fit still frames the selected geometry behind the glass surface. A
  // select-only call (`open: false`, the desktop panel) opens no panel and
  // reserves nothing for one.
  if (opts.fit) {
    const padding = briefingCameraPadding(panelWillOpen);
    map.fitBounds(bboxToContinuousBounds(bbox), {
      padding: opts.padding ? opts.padding(padding) : padding
    });
  }

  if (opts.guard && !opts.guard()) return;

  const rawContext = buildBoundaryContext(
    'state',
    feature.properties ?? null,
    feature.geometry,
    lngLat
  );
  const context = { ...rawContext, bbox, pointInsidePlace: true, placeGeometry: feature.geometry };
  if (!panelWillOpen) {
    // This State selection has no rendered feature id to replace the prior highlight.
    clearEmphasis(map);
    setPlaceSelection({ label: context.title, context });
    return;
  }
  return openImpactPanel(context);
}
