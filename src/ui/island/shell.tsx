/**
 * The S4 main-screen shell island (the S4 design record sections 2-3;
 * D-0.7.0-042/052/074; ADR 0002: new UI surfaces are Preact islands).
 *
 * Shared desktop order: hazard, time horizon, the minimap, then the place
 * boxes: the search above the location drop-down. The search's results open
 * as a flyout over the map beside the panel, never in it. Variable view
 * details follow.
 * The map's top-right column holds, top to bottom and in every view, Reset,
 * Layer, Place, SAT, Help and Share. The Fire 3D stack (the 3D Fire view
 * button, its ground switches and the 3D information disclosure) is a
 * Console control: Brief's column draws none of it, so nothing in Brief
 * moves when the mode changes (owner, 2026-11-22; fire3d-control.tsx). The
 * active condition readout is one line under the map's Key chip in Brief and
 * below the hazard buttons in Console; source details stay available
 * through the map key and the Impact Briefing.
 * Place and Layers studios keep their existing route and restoration logic.
 *
 * The four cluster buttons render COMMITTED truth, never optimistic
 * click state: aria-pressed mirrors the CommittedShellSnapshot's
 * cluster (published synchronously by requestCluster), and a
 * data-pending marker rides the committed button while any intended
 * hazard layer is still loading, so the button can show work without
 * ever claiming a display that is not on the map.
 *
 * The summary block renders the S3 DisplaySummary verbatim: primary
 * sentence plus at most one caveat, the caveat aria-live polite (the
 * only part announced, per the S1 contract).
 *
 * Horizon chips: the committed TemporalHorizonKey register lives in the
 * timeline store (S3). A chip commits the horizon and re-requests the
 * committed cluster so the recipe re-resolves at the new time. A
 * 'custom' display has no recipe, so the chips whose switch the service
 * cannot honestly apply to it render DISABLED with the reason
 * (aria-disabled plus title; DG-080 r2 finding 1): a pressed chip must
 * never claim a register the map is not showing, and this shell does
 * not attempt the preserve-extras surface-switching variant (banked for
 * later shell units).
 */

import type * as maplibregl from 'maplibre-gl';
import { render } from 'preact';
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';

import {
  HAZARD_CLUSTERS,
  HAZARD_CLUSTER_KEYS,
  TEMPORAL_HORIZON_KEYS
} from '../../config/clusters';
import type { HazardClusterKey, TemporalHorizonKey } from '../../config/clusters';
import { HORIZON_CHROME, SHELL_HORIZON_KEY } from '../../impact/horizon-chrome';
import { clusterHorizonReason } from '../horizon-reason';
import type { FramingSelection } from '../../config/framings';
import { getLayerDef } from '../../config/layers';
import {
  getCommittedSnapshot,
  initClusterService,
  onCommittedSnapshotChange,
  requestCluster,
  requestHorizon
} from '../../state/cluster-service';
import type { CommittedShellSnapshot } from '../../state/cluster-service';
import { requestBasemapMode } from '../../map/basemap-switcher';
import { defaultBasemapFor } from '../../state/basemap-store';
import { takeEnsoCamera } from '../../map/enso-camera';
import { restoreCameraState } from '../../map/camera-fit';
import {
  backToMap,
  getStudioRoute,
  studioOwnsScreen
} from '../../state/studio-route';
import { setPlaceReturnDisplayCommand } from '../../state/place-return';
import { DESKTOP_SEATS_EVENT, desktopShellEligible } from '../desktop-shell';
import { onTimeBarSpecChange } from '../time-bar';
import { Fire3DControl } from './fire3d-control';
import { Minimap } from './minimap';
import { TimeCompact } from './time-popover';
import { wireShellPopover } from './popover-discipline';

// The desktop breakpoint, typed here as a literal: tests/fire3d-phone.test.mjs
// reads it from this file and holds it equal to SIDEBAR_DESKTOP_QUERY
// (src/state/url.ts), which `desktopShellEligible` tests.
const DESKTOP_SHELL_QUERY = '(min-width: 721px)';

/** The views a seat applies to. The desktop shell serves Brief and Console. */
type ShellSeatViews = 'brief' | 'console' | 'both';

const SHELL_REHOST_SEATS = [
  {
    // Parked unseen in the floating window's dock; the Key chip carries its lead reading (owner 2026-11-13).
    nodeId: 'conditions-strip',
    homeId: 'conditions-strip-home',
    hostId: 'conditions-strip-dock',
    onMap: true,
    views: 'brief'
  },
  {
    // The location drop-down, the briefing door and the readings: one node, under the search in both views.
    nodeId: 'panel-region',
    homeId: 'panel-region-home',
    hostId: 'shell-region-host',
    onMap: false,
    views: 'both'
  },
  {
    nodeId: 'brief-head',
    homeId: 'brief-head-home',
    hostId: 'shell-refine-host',
    onMap: false,
    views: 'brief'
  },
  {
    // Console's search is the Layers catalog's own box, seated above the
    // drop-down as Brief's is (owner 2026-12-03). The two tenants of the
    // search host exclude each other by view.
    nodeId: 'catalog-search',
    homeId: 'catalog-search-home',
    hostId: 'shell-refine-host',
    onMap: false,
    views: 'console'
  }
] as const;

interface ShellRehostSeat {
  readonly node: HTMLElement;
  readonly home: HTMLElement;
  readonly host: HTMLElement;
  readonly onMap: boolean;
  readonly views: ShellSeatViews;
}

/** The seats whose markup is all there: one that is missing leaves the others working. */
function shellRehostSeats(): readonly ShellRehostSeat[] {
  const seats: ShellRehostSeat[] = [];
  for (const ids of SHELL_REHOST_SEATS) {
    const node = document.getElementById(ids.nodeId);
    const home = document.getElementById(ids.homeId);
    const host = document.getElementById(ids.hostId);
    if (node && home && host) seats.push({ node, home, host, onMap: ids.onMap, views: ids.views });
  }
  return seats;
}

/**
 * Seat the existing place controls inside the ordered desktop shell, in
 * Brief and in Console: the search (the Brief head in Brief, the catalog's
 * box in Console) above the region panel. In Brief the condition readout is
 * parked, unseen, in the floating window's dock, where it keeps computing
 * the Key chip's lead reading. No surface is cloned or rewired: moving each
 * node preserves its island root, controls, listeners, and live state. Every
 * ineligible presentation returns every node to its static HTML home. The
 * eligibility is `desktopShellEligible`, the test `desktopPanelShowing`
 * builds on, and `DESKTOP_SEATS_EVENT` tells its listeners when nodes moved.
 */
function useDesktopShellRehost(): void {
  useLayoutEffect(() => {
    const app = document.getElementById('app');
    const widthQuery = window.matchMedia(DESKTOP_SHELL_QUERY);
    const seats = shellRehostSeats();
    if (!app || seats.length === 0) return;

    // A media-query restyle can hide the old host before its change callback
    // runs. Chromium then moves focus to the document body, so reading only
    // `document.activeElement` inside sync would lose the user's focused
    // control. Remember the last focus within a rehosted node; any deliberate
    // focus elsewhere clears it through the same focusin listener.
    let lastRehostFocus: HTMLElement | null =
      document.activeElement instanceof HTMLElement &&
      seats.some(({ node }) => node.contains(document.activeElement))
        ? document.activeElement
        : null;
    const rememberRehostFocus = (event: FocusEvent): void => {
      const target = event.target;
      lastRehostFocus =
        target instanceof HTMLElement &&
        seats.some(({ node }) => node.contains(target))
          ? target
          : null;
    };
    document.addEventListener('focusin', rememberRehostFocus);

    const sync = (): void => {
      const activeFocus =
        document.activeElement instanceof HTMLElement &&
        seats.some(({ node }) => node.contains(document.activeElement))
          ? document.activeElement
          : null;
      const documentOwnsFocus =
        document.activeElement === document.body ||
        document.activeElement === document.documentElement;
      const focused =
        activeFocus ??
        (documentOwnsFocus &&
        lastRehostFocus?.isConnected &&
        seats.some(({ node }) => node.contains(lastRehostFocus))
          ? lastRehostFocus
          : null);
      const eligible = desktopShellEligible();
      const view: 'brief' | 'console' = app.classList.contains('view-brief') ? 'brief' : 'console';
      const collapsed = app.classList.contains('sidebar-collapsed');
      let moved = false;

      for (const { node, home, host, onMap, views } of seats) {
        const usable = node.isConnected && home.isConnected && host.isConnected;
        const viewOk = views === 'both' || views === view;
        if (eligible && usable && viewOk && (onMap || !collapsed)) {
          if (node.parentElement !== host) {
            host.appendChild(node);
            moved = true;
          }
        } else if (
          node.parentElement !== home.parentElement ||
          node.previousElementSibling !== home
        ) {
          home.insertAdjacentElement('afterend', node);
          moved = true;
        }
      }

      if (
        focused &&
        focused.isConnected &&
        document.activeElement !== focused &&
        focused.getClientRects().length > 0
      ) {
        focused.focus({ preventScroll: true });
      }
      // Whoever asks `desktopPanelShowing` asks again now that the nodes are where they are.
      if (moved) window.dispatchEvent(new Event(DESKTOP_SEATS_EVENT));
    };

    const observer = new MutationObserver(sync);
    observer.observe(app, { attributes: true, attributeFilter: ['class', 'data-sheet-detent'] });
    widthQuery.addEventListener('change', sync);
    sync();

    return () => {
      observer.disconnect();
      widthQuery.removeEventListener('change', sync);
      document.removeEventListener('focusin', rememberRehostFocus);
      for (const { node, home } of seats) {
        if (home.isConnected) home.insertAdjacentElement('afterend', node);
      }
      window.dispatchEvent(new Event(DESKTOP_SEATS_EVENT));
    };
  }, []);
}

/** Whether the committed display is still settling: any intended
 * non-reference layer without a terminal status. Reference boundaries
 * are excluded so slow chrome never marks a hazard button pending. */
function isPending(snap: CommittedShellSnapshot): boolean {
  for (const key of snap.intendedKeys) {
    const def = getLayerDef(key);
    if (def === null || def.role === 'reference') continue;
    const status = snap.statuses.get(key);
    if (status === undefined || status === 'loading') return true;
  }
  return false;
}

/**
 * The honest reason a horizon chip is disabled, or null when the chip is
 * honestly applicable (DR-017 a). Two independent cases:
 *
 * CUSTOM composition (DG-080 r2 finding 1, unchanged): a custom set has
 * no recipe, so a horizon switch cannot re-resolve the displayed layers;
 * committing the register alone would press a chip for a time the map
 * does not show (the two review counterexamples: custom plus the US
 * Drought Monitor with Weeks ahead clicked, and custom plus the Seasonal
 * outlook with Current clicked). The ONE honest exception is flipping
 * BETWEEN the two outlook horizons while the CPC Drought Outlook surface
 * is part of the custom display: that mounted surface follows the
 * outlook register itself and re-renders the register the chip claims.
 * The committed chip stays enabled (an idempotent no-op press, and the
 * honest pressed state).
 *
 * A COMMITTED cluster (DDM-P8-T03): `clusterHorizonReason`
 * (src/ui/horizon-reason.ts), from the recipe's capability signature only;
 * no import of `matrix.ts`, `hydrate.ts` or any claim module may appear in
 * this file either.
 */
function horizonDisabledReason(
  snap: CommittedShellSnapshot,
  key: TemporalHorizonKey
): string | null {
  if (snap.cluster === 'custom') {
    if (key === snap.horizon) return null;
    const outlookDisplayed = snap.intendedKeys.has('drought');
    if (outlookDisplayed && key !== 'current') return null;
    return (
      'Not available for this custom layer set: applying this time horizon ' +
      'would change which layers are displayed, and a custom set keeps the ' +
      'layers you chose. Pick a hazard view to change the time horizon.'
    );
  }
  return clusterHorizonReason(snap.cluster, key);
}

interface ShellProps {
  readonly map: maplibregl.Map;
  readonly snap: ReadonlySignal<CommittedShellSnapshot>;
  readonly framing: ReadonlySignal<FramingSelection>;
  readonly onMinimapNoteChange: (note: string) => void;
}

/**
 * The compact-band framing door and its popover (the 600-699px height
 * band's only "where" control). Carries the shared popover discipline:
 * focus moves in on open, restores to the door on close, and the
 * light-dismissing pointer gesture is consumed rather than clicking
 * through to the map.
 */
function MinimapPopover({
  map,
  framing,
  metricContext,
  horizon
}: {
  readonly map: maplibregl.Map;
  readonly framing: ReadonlySignal<FramingSelection>;
  readonly metricContext: HazardClusterKey;
  readonly horizon: CommittedShellSnapshot['horizon'];
}) {
  const doorRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const pop = popRef.current;
    if (!pop) return;
    return wireShellPopover(pop, () => doorRef.current);
  }, []);

  return (
    <div class="shell-minimap-popover-wrap">
      <button
        type="button"
        id="shell-minimap-door"
        class="shell-popover-door"
        ref={doorRef}
        popovertarget="shell-minimap-popover"
        aria-expanded={popRef.current?.matches(':popover-open') ?? false}
      >
        Map areas
      </button>
      <div
        popover="auto"
        id="shell-minimap-popover"
        class="shell-popover"
        ref={popRef}
        aria-label="Map framing"
      >
        <Minimap
          map={map}
          framing={framing}
          idPrefix="shell-minimap-pop"
          metricContext={metricContext}
          horizon={horizon}
        />
      </div>
    </div>
  );
}

function Shell({ map, snap, framing, onMinimapNoteChange }: ShellProps) {
  useDesktopShellRehost();

  // The sticky horizon row sits under the sticky mode row, so it needs that
  // row's live height (font load, touch floor, text zoom); the column's
  // scroll padding needs both, so they sit on the scroller.
  const shellRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const shell = shellRef.current;
    const view = shell?.querySelector<HTMLElement>('.shell-view');
    const when = shell?.querySelector<HTMLElement>('.shell-when');
    if (!shell || !view || !when || typeof ResizeObserver !== 'function') return;
    const scroller = shell.closest<HTMLElement>('.sidebar-scroll') ?? shell;
    const observer = new ResizeObserver(() => {
      scroller.style.setProperty('--shell-view-h', `${view.offsetHeight}px`);
      scroller.style.setProperty('--shell-when-h', `${when.offsetHeight}px`);
    });
    observer.observe(view);
    observer.observe(when);
    return () => observer.disconnect();
  }, []);

  const snapshot = snap.value;
  const pending = isPending(snapshot);

  /**
   * Run a display command that the Place studio would otherwise reverse
   * (Codex adversarial review 2026-09-10, finding 6).
   *
   * The sidebar became reachable from inside a studio on 2026-09-10, which
   * was an accessibility fix: the narrowed inert scope means a keyboard or
   * screen-reader user can finally reach these controls while a studio is
   * open. Making a control FOCUSABLE, though, does not make its command
   * compatible with the state machine underneath it. The Place studio
   * captures the display on entry and reasserts that capture on every intent
   * change (`enforceCleanIntent`, src/state/display-snapshot.ts), then
   * restores it again on exit. A cluster or horizon requested from the
   * exposed sidebar was therefore stripped within a microtask and then
   * overwritten a second time on the way out: an apparently operative choice
   * that did not survive, which is worse than one that was never offered.
   *
   * The fix is to sequence, not to suppress. The command is deferred behind
   * the studio's OWN exit, using the ruled restore-then-act ordering the
   * selected-exit briefing hand-off already uses (run by the island's
   * unmount cleanup AFTER `restoreDisplaySnapshot`). So clicking Wildfire
   * from inside Place studio leaves the studio and lands on Wildfire, which
   * is what the control says it does. Nothing about the snapshot contract
   * changes: the studio still captures on entry and still restores on exit,
   * and the new display is applied after that restore rather than in a race
   * with it.
   *
   * The command has its OWN hand-off slot (`setPlaceReturnDisplayCommand`,
   * src/state/place-return.ts), not the briefing's. The first cut wrote it
   * through `setPlaceReturnBriefing`, the single slot the studio uses for
   * the briefing of its selected place, so a hazard click after a selection
   * silently dropped the promised briefing (/code-review, 2026-09-10). Both
   * now survive: the exit runs the display command, then opens the briefing.
   *
   * Only the PLACE studio needs this. The Layers studio is the layer editor;
   * edits there are meant to persist and it captures no snapshot to reassert.
   */
  const runDisplayCommand = (apply: () => void): void => {
    if (studioOwnsScreen() && getStudioRoute() === 'place') {
      setPlaceReturnDisplayCommand(apply);
      backToMap();
      return;
    }
    apply();
  };

  const chooseCluster = (key: HazardClusterKey): void => {
    runDisplayCommand(() => {
      requestCluster(key);
      // Every switch applies the new mode's default; a SAT press does not outlive its mode.
      requestBasemapMode(map, defaultBasemapFor(key));
      // Leaving ENSO from a custom composition: the store already said drought, so
      // the cluster subscriber saw no change; the held camera is restored here.
      if (key !== 'enso') {
        const heldCamera = takeEnsoCamera();
        if (heldCamera) restoreCameraState(map, heldCamera);
      }
    });
  };

  const chooseHorizon = (key: TemporalHorizonKey): void => {
    // One transaction, one revision: the service owns the horizon
    // commit (it re-resolves an explicit cluster once via its own
    // timeline subscription, applies the derived boot case itself, and
    // lets a 'custom' display keep its set).
    runDisplayCommand(() => requestHorizon(key));
  };

  return (
    <div class="shell" ref={shellRef}>
      <div class="shell-view" role="group" aria-label="Hazard view">
        {HAZARD_CLUSTER_KEYS.map((key) => {
          const def = HAZARD_CLUSTERS[key];
          const committed = snapshot.cluster === key;
          return (
            <button
              type="button"
              key={key}
              class="shell-cluster-btn"
              data-cluster={key}
              aria-pressed={committed}
              data-pending={committed && pending ? 'true' : 'false'}
              title={def.description}
              // First-use acronym expansion (DG-080
              // review finding 7): the ruled visual
              // label stays 'ENSO'; the accessible name spells it out
              // (and contains the visible label, per WCAG label-in-name).
              aria-label={
                key === 'enso'
                  ? 'El Niño / Southern Oscillation (ENSO)'
                  : undefined
              }
              onClick={() => chooseCluster(key)}
            >
              {def.title}
            </button>
          );
        })}
      </div>

      <div class="shell-when" role="group" aria-label="Time horizon">
        <div class="shell-horizons">
          {TEMPORAL_HORIZON_KEYS.map((key) => {
            // DDM-P8-T03 step 3 STOP RULE: a visible `.shell-horizon-note`
            // per disabled chip was tried and reverted (interface-
            // responsive.spec.ts's tablet band at 900x675 landscape went
            // red: "button.shell-horizon-btn over button.conditions-metric",
            // a real control collision, not a flaky measurement). The
            // reason still reaches every consumer honestly through
            // `aria-disabled` plus `title` (unchanged, WCAG-valid, and the
            // pattern this shell already used for the custom-composition
            // case); only the always-visible prose line is deferred. See
            // "Owner decisions" in this task's report: the visible-text
            // half of DR-017 a needs an `app.css` grant (DDM-P10-T04
            // territory), and this clause lands partial until then.
            const disabledReason = horizonDisabledReason(snapshot, key);
            const chrome = HORIZON_CHROME[SHELL_HORIZON_KEY[key]];
            return (
              <button
                type="button"
                key={key}
                class="shell-horizon-btn"
                data-horizon={key}
                aria-pressed={snapshot.horizon === key}
                aria-disabled={disabledReason !== null ? 'true' : undefined}
                // The sub-line ("now", "days to weeks") left the face (visual
                // uniformity wave 1, D4): it is the tooltip and the accessible
                // description. A disabled chip states its reason there instead;
                // the briefing's horizon headings carry the sub-line always.
                title={disabledReason ?? chrome.subtitle}
                onClick={() => {
                  if (disabledReason === null) chooseHorizon(key);
                }}
              >
                <span class="shell-horizon-btn-title">{chrome.title}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div class="shell-minimap-map">
        <Minimap
          map={map}
          framing={framing}
          idPrefix="shell-minimap"
          metricContext={snapshot.selectedHazard}
          horizon={snapshot.horizon}
          onNoteChange={onMinimapNoteChange}
        />
      </div>
      <MinimapPopover
        map={map}
        framing={framing}
        metricContext={snapshot.selectedHazard}
        horizon={snapshot.horizon}
      />
      {/* The place boxes: the search, then the location drop-down under it
          (owner 2026-12-03). DOM order, so Tab order matches what is seen. */}
      <div class="shell-rehost" id="shell-refine-host" />
      <div class="shell-rehost" id="shell-region-host" />
    </div>
  );
}

/**
 * Variable claims and optional controls do not displace shared navigation.
 * The Fire 3D stack is mounted in both views and draws itself in Console only.
 */
function ShellDetails({ map, snap, framingNote }: {
  readonly map: maplibregl.Map;
  readonly snap: ReadonlySignal<CommittedShellSnapshot>;
  readonly framingNote: ReadonlySignal<string>;
}) {
  const snapshot = snap.value;
  return (
    <>
      <Fire3DControl cluster={snapshot.cluster} map={map} />
      <section class="shell-summary" id="shell-conditions-summary" aria-labelledby="shell-conditions-heading">
        {/* The strip owns the "Conditions in view" region; this one names what is displayed. */}
        <h2 class="panel-title sr-only" id="shell-conditions-heading">Display summary</h2>
        <p class="shell-summary-primary sr-only" id="shell-summary-primary">{snapshot.summary.primary}</p>
        {/* Keep the live regions mounted as their text changes. */}
        <p class="shell-summary-caveat" id="shell-summary-caveat" aria-live="polite">
          {snapshot.summary.caveat ?? ''}
        </p>
      </section>
      <p class="sr-only" id="shell-framing-note" aria-live="polite">{framingNote.value}</p>
      {/* The disabled chips' reasons ride each chip's title; their visible text reads in Technical information. */}
    </>
  );
}

/**
 * The date line at the very foot of the column (owner 2026-11-13): drawn in
 * Console only by CSS, so Brief keeps it mounted for text and attributes.
 * A wrapper so this root subscribes to the committed snapshot.
 */
function ShellTimeFoot({ snap, specTick }: {
  readonly snap: ReadonlySignal<CommittedShellSnapshot>;
  readonly specTick: ReadonlySignal<number>;
}) {
  return <TimeCompact specTick={specTick} pressedHorizon={snap.value.horizon} />;
}

/**
 * Mount the shell island into its static host. Called from
 * mountSidebarIsland; idempotent by construction (a re-render into the
 * same host replaces the tree). Initializes the S3 cluster service (the
 * boot wiring S3 deferred to S4) before the first render so the first
 * snapshot is live.
 */
export function mountShell(host: HTMLElement, map: maplibregl.Map): void {
  initClusterService();

  const first = getCommittedSnapshot();
  const snap = signal<CommittedShellSnapshot>(first);
  const framing = signal<FramingSelection>(first.framing);
  onCommittedSnapshotChange(() => {
    const s = getCommittedSnapshot();
    snap.value = s;
    framing.value = s.framing;
  });

  const specTick = signal(0);
  onTimeBarSpecChange(() => {
    specTick.value = specTick.value + 1;
  });

  const framingNote = signal('');
  const onMinimapNoteChange = (note: string): void => { framingNote.value = note; };
  render(
    <Shell map={map} snap={snap} framing={framing} onMinimapNoteChange={onMinimapNoteChange} />,
    host
  );
  const detailsHost = document.getElementById('shell-details-island');
  if (detailsHost) render(<ShellDetails map={map} snap={snap} framingNote={framingNote} />, detailsHost);
  const timeHost = document.getElementById('shell-time-island');
  if (timeHost) render(<ShellTimeFoot snap={snap} specTick={specTick} />, timeHost);
}
