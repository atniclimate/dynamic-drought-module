/**
 * Search controller (U3d): the wiring behind the one search experience.
 *
 * The search component (src/ui/island/search.tsx) is a pure view: it renders
 * grouped results and calls back. This module assembles the searchable items
 * and routes a selection, keeping the island itself free of layer / impact /
 * deep-link imports (ADR 0002). It is injected into every host that shows the
 * search (the console catalog, the Brief head, the mobile sheet), so all three
 * share ONE component and ONE routing brain.
 *
 * A pick opens its briefing at once, except on the desktop panel (721 px and
 * wider, panel open), where it selects the place and frames it, and the
 * panel's IMPACT BRIEF button opens the briefing (pickOpensBriefing).
 *
 * Four result kinds:
 *   - tribal a Tribal land area (LARNAME) or a Census AIANNH area
 *            (census:<code>) for a Tribe LAR cannot locate; locates it live,
 *            frames it, lights it, and selects it (locateBoundary).
 *            A Nation neither source draws (hq:<Nation name>) is selected at
 *            its headquarters town (openHeadquarters).
 *   - place  a state; selects it and frames it (openStateBriefing).
 *   - city   a major city from the shipped Natural Earth points; moves the
 *            camera and selects the State that holds it (no layer change).
 *   - layer  a catalog layer; turns it on through the shared toggle command
 *            (which syncs the checkbox and respects surface exclusivity,
 *            exactly like a catalog toggle; no layer co-activates a partner
 *            since DR-168).
 *
 * Stewardship: the roster it searches is NAMES ONLY (public/data/tribal-roster
 * .json). Locations come from a LIVE AIAN-LAR or Census AIANNH query at
 * selection time, never a bundled polygon (hard rule 1). The selection is
 * titled with the row's gated formal name, not the service's area name. The briefing carries
 * the representation caveat through buildBoundaryContext, as a map click would.
 */

import { h, render } from 'preact';
import type * as maplibregl from 'maplibre-gl';
import type { FeatureCollection } from 'geojson';

import { HAZARD_CLUSTERS } from '../config/clusters';
import { LAYER_DEFS, getLayerDef, layerAllowedInMode } from '../config/layers';
import { getSelectedHazard } from '../state/cluster-service';
import { URLS } from '../config/urls';
import { STATE_LABEL } from '../impact/resources';
import type { StateCode } from '../impact/resources';
import { buildBoundaryContext, buildHeadquartersContext, stateAreaNote } from '../impact/context';
import { assertCompleteFeatureCollection, escapeSql, mergeArealGeometry } from '../util/arcgis-features';
import { bboxToContinuousBounds } from '../util/bbox';
import { geometryBboxAcrossAntimeridian } from '../util/antimeridian';
import { briefingCameraPadding, openStateBriefing } from '../state/deep-link';
import { showLocatedBoundary } from '../state/located-boundary';
import { clearEmphasis } from '../state/place-emphasis';
import { onPlaceSelectionChange, setPlaceSelection } from '../state/place-selection';
import {
  loadTribalRoster,
  loadTribalCensusAreas,
  loadTribalHeadquarters,
  gatedDisplayName,
  gatedCensusName
} from '../state/tribal-roster';
import type { TribalHeadquarters } from '../state/tribal-roster';
import { fetchBufferedWithBudget, fetchJsonWithBudget } from '../util/fetch';
import { isObject } from '../util/guards';
import { requestLayerOn } from './layer-toggle-command';
import {
  isCurrentBriefingIntent,
  nextBriefingIntent,
  onImpactPanelClose,
  openImpactPanel
} from './impact-panel';
import { showToast } from './overlay';
import { Search } from './island/search';
import type { SearchItem, SearchResultsHandle, SearchResultsParts } from './island/search';
import { desktopPanelShowing } from './desktop-shell';
import { openFlyout } from './flyout';
// The same normalization the roster build and the search component use.
import { foldSearchText } from '../util/search-fold';

const LOCATE_TIMEOUT_MS = 12_000;

/**
 * Whether a pick opens its briefing now. On the desktop panel it only selects
 * the place (and frames it): IMPACT BRIEF is the door to the briefing there
 * (owner 2026-12-03). Every other shell opens it at once. Asked when the pick
 * is acted on, after the pick's own lookups, not when it is made.
 */
function pickOpensBriefing(): boolean {
  return !desktopPanelShowing();
}

/** The options of a State pick: a newer choice wins, and the desktop panel selects first. */
function stateBriefingOptions(
  intent: number,
  fit: boolean
): NonNullable<Parameters<typeof openStateBriefing>[2]> {
  return {
    fit,
    guard: () => isCurrentBriefingIntent(intent),
    get open() {
      return pickOpensBriefing();
    }
  };
}

/** Places (states) and layers are available synchronously from the config tables. */
function buildSyncItems(
  permittedKinds: ReadonlySet<SearchItem['kind']> | null = null
): SearchItem[] {
  const items: SearchItem[] = [];
  if (!permittedKinds || permittedKinds.has('place')) {
    for (const [code, name] of Object.entries(STATE_LABEL) as Array<[StateCode, string]>) {
      items.push({ kind: 'place', id: code, label: name, haystack: foldSearchText(`${name} ${code}`) });
    }
  }
  if (!permittedKinds || permittedKinds.has('layer')) {
    for (const def of LAYER_DEFS) {
      // A ui-hidden layer (the deployer own-data slots, Unit I / D-0.7.0-038
      // part 3) is not a public-facing UI feature: no search result either.
      // The keys stay URL-reachable (?layers=tribal / ?layers=treaty).
      if (def.uiHidden) continue;
      items.push({
        kind: 'layer',
        id: def.key,
        label: def.name,
        sublabel: def.source,
        haystack: foldSearchText(
          `${def.name} ${def.source} ${(def.searchTerms ?? []).join(' ')}`
        )
      });
    }
  }
  return items;
}

let tribalCache: SearchItem[] | null = null;
let tribalInFlight: Promise<SearchItem[]> | null = null;
/** The headquarters-town rows (build rule 14), keyed by item id. */
const headquartersById = new Map<string, TribalHeadquarters>();
/** The briefing line of a state-recognized Census area's row (build rule 13), keyed by item id. */
const stateAreaNotes = new Map<string, string>();

const stateName = (code: string): string => STATE_LABEL[code as StateCode] ?? code;

// shortcut: rank <= 4 keeps names unique (111 cities); a deeper cut needs a state field in us-places.json
const MAJOR_CITY_MAX_RANK = 4;
/** Coordinates of the major-city items, keyed by item id (the city name). */
const cityCoords = new Map<string, [number, number]>();

let cityCache: SearchItem[] | null = null;
let cityInFlight: Promise<SearchItem[]> | null = null;

/** Major cities from the shipped Natural Earth points (us-places.json). */
async function loadCityItems(): Promise<SearchItem[]> {
  const json = await fetchJsonWithBudget(URLS.usPlacesLocal, null, null, LOCATE_TIMEOUT_MS);
  const places = isObject(json) ? json['places'] : undefined;
  if (!Array.isArray(places)) throw new Error('City index payload has no places list');
  const items: SearchItem[] = [];
  const seen = new Set<string>();
  for (const p of places) {
    if (!isObject(p)) continue;
    const { name, lon, lat, rank } = p;
    if (typeof name !== 'string' || typeof lon !== 'number' || typeof lat !== 'number') continue;
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || typeof rank !== 'number') continue;
    if (rank > MAJOR_CITY_MAX_RANK || seen.has(name)) continue;
    seen.add(name);
    cityCoords.set(name, [lon, lat]);
    items.push({ kind: 'city', id: name, label: name, haystack: foldSearchText(name) });
  }
  return items;
}

/**
 * Lazy-load the major cities (once, cached on success). REJECTS on a failed
 * or malformed index so the component shows the city group as unavailable and
 * a later search retries; a failure is never cached as an empty result.
 */
function loadCities(): Promise<SearchItem[]> {
  if (cityCache) return Promise.resolve(cityCache);
  if (cityInFlight) return cityInFlight;
  cityInFlight = loadCityItems()
    .then((items) => (cityCache = items))
    .catch((err: unknown) => {
      console.warn('[search] City list load failed.', err);
      throw err instanceof Error ? err : new Error(String(err));
    })
    .finally(() => {
      cityInFlight = null;
    });
  return cityInFlight;
}

/**
 * Lazy-load the NAMES-ONLY Tribal land-area index (once, cached) from the
 * shared roster module (src/state/tribal-roster.ts, which owns the
 * D-0.7.0-026 structural provenance gate): the AIAN-LAR land areas, then the
 * Census areas for Tribes LAR cannot locate. REJECTS on a roster failure
 * (invariant 6: a failed load must surface as "unavailable", never masquerade
 * as an empty result); the component renders the honest unavailable line and
 * a later attempt can retry. Cities load separately (loadCities), so a slow or
 * failed city index never delays or drops the Tribal results.
 */
function loadTribal(): Promise<SearchItem[]> {
  if (tribalCache) return Promise.resolve(tribalCache);
  if (tribalInFlight) return tribalInFlight;
  tribalInFlight = (async () => {
    try {
      const [areas, census, headquarters] = await Promise.all([
        loadTribalRoster(),
        loadTribalCensusAreas(),
        loadTribalHeadquarters()
      ]);
      const seen = new Map<string, number>();
      // Areas with a row on their own Census name: there, a Nation's row answers to the Nation's name alone,
      // so "comanche" does not also list the three Nations that share the Comanche Nation's statistical area.
      const ownRow = new Set(census.filter((a) => gatedCensusName(a) === a.name).map((a) => a.aiannh));
      const censusItems: SearchItem[] = census.map((a) => {
        const label = gatedCensusName(a);
        const areaName = label !== a.name && ownRow.has(a.aiannh) ? '' : `${a.name} `;
        // An area several Nations share has one row per Nation: the first keeps the plain id, later ones a suffix.
        const nth = seen.get(a.aiannh) ?? 0;
        seen.set(a.aiannh, nth + 1);
        const id = `census:${a.aiannh}${nth ? `:${nth}` : ''}`;
        if (a.stateArea) {
          stateAreaNotes.set(id, stateAreaNote(a.name));
        }
        return {
          kind: 'tribal' as const,
          id,
          label,
          ...(label !== a.name ? { sublabel: `Census area: ${a.name}` } : {}),
          // An OTSA is an Oklahoma Tribal Statistical Area: "of Oklahoma" finds it, never a same-named area elsewhere.
          haystack: foldSearchText(`${areaName}${label}${a.name.endsWith(' OTSA') ? ' oklahoma' : ''}`)
        };
      });
      const items: SearchItem[] = areas.map((a) => {
        // DDM-P2-T10 / DR-094: the shared gate helper (src/state/tribal-roster.ts),
        // not an open-coded check, so this list and the place catalog's
        // Tribal Nations list gate identically.
        const label = gatedDisplayName(a);
        return {
          kind: 'tribal' as const,
          id: a.larName,
          label,
          haystack: foldSearchText(`${a.larName} ${label}`),
          // exactOptionalPropertyTypes: omit sublabel rather than set undefined.
          ...(label !== a.larName ? { sublabel: `Land area: ${a.larName}` } : {})
        };
      });
      // A Nation no boundary source draws: found under its own name, opened at its headquarters town.
      const headquartersItems: SearchItem[] = headquarters.map((row) => {
        const id = `hq:${row.displayName}`;
        headquartersById.set(id, row);
        return {
          kind: 'tribal' as const,
          id,
          label: row.displayName,
          sublabel: `Headquarters town: ${row.town}, ${stateName(row.state)}`,
          haystack: foldSearchText(row.displayName)
        };
      });
      tribalCache = [...items, ...censusItems, ...headquartersItems];
      return tribalCache;
    } catch (err) {
      console.warn('[search] Tribal roster load failed.', err);
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      tribalInFlight = null;
    }
  })();
  return tribalInFlight;
}

/**
 * The master abort for the LARNAME locate (invariant 5): a newer locate
 * supersedes and CANCELS the prior in-flight request rather than only
 * dropping its late result.
 */
let locateAbort: AbortController | null = null;

// Every selection change and every briefing close supersedes an in-flight
// locate (invariant 5): a different briefing opening, or the panel closing
// (its "Back to map" keeps the selection, so the close is heard on its own),
// cancels the LARNAME request itself, not merely its late result. The
// locate's own completion also lands here, but only after its fetch has
// resolved, where the abort is a no-op.
const cancelLocate = (): void => {
  locateAbort?.abort();
  locateAbort = null;
};
onPlaceSelectionChange(cancelLocate);
onImpactPanelClose(cancelLocate);

/** One live boundary service a search selection can locate against. */
interface LocateSpec {
  readonly url: string;
  readonly kind: 'bia-reservation' | 'aiannh';
  readonly layerKey: 'bia-reservations' | 'aiannh';
  readonly failToast: string;
  readonly emptyToast: string;
  /** The row's gated label: a trusted formal Nation name is never abbreviated to the service's area name. */
  readonly title: string;
  /** The row's sublabel, the service's own area name, set only when the title differs from it. */
  readonly areaLabel?: string;
  /** The row's plain briefing line, set only for a state-recognized Census area. */
  readonly landNote?: string;
}
type LocateLabels = Pick<LocateSpec, 'title' | 'areaLabel' | 'landNote'>;

/**
 * Locate a Tribal land area: one live boundary query (AIAN-LAR by LARNAME, or
 * Census AIANNH by code), frame the merged extent, light the located geometry,
 * turn on that service's layer for surrounding context, and open the briefing.
 * Carries the standard briefing intent guard so a newer user action wins any
 * race, plus a master abort so a superseded request is actively cancelled.
 * Failures surface honestly as a toast (invariant 6), never as a silent no-op.
 */
async function locateBoundary(map: maplibregl.Map, spec: LocateSpec): Promise<void> {
  const intent = nextBriefingIntent();
  locateAbort?.abort();
  const abort = new AbortController();
  locateAbort = abort;

  let fc: FeatureCollection;
  try {
    // cache: 'no-store': this response carries sovereign-boundary geometry,
    // so it must never persist in the browser HTTP cache (hard rule 1;
    // the same transport guard as the three live Tribal-geography layers).
    const res = await fetchBufferedWithBudget(spec.url, { cache: 'no-store' }, abort.signal, LOCATE_TIMEOUT_MS);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    fc = assertCompleteFeatureCollection(await res.json());
  } catch (err) {
    // A deliberate supersede is not an error to log or report; anything else is
    // surfaced honestly (the service failed, no result will appear).
    if (abort.signal.aborted || !isCurrentBriefingIntent(intent)) return;
    console.warn('[search] Tribal land area locate failed.', err);
    showToast(spec.failToast);
    return;
  }

  const { features } = fc;
  if (features.length === 0) {
    if (isCurrentBriefingIntent(intent)) {
      showToast(spec.emptyToast);
    }
    return;
  }
  if (!isCurrentBriefingIntent(intent)) return;

  // Use the aggregate geometry for both camera and context provenance. This
  // retains a compact Aleutian extent and lets the context's crossing evidence
  // describe the same subject the camera frames.
  const aggregateGeometry =
    mergeArealGeometry(features) ?? features[0]?.geometry ?? null;
  const bbox = geometryBboxAcrossAntimeridian(aggregateGeometry);
  let lngLat: { lng: number; lat: number };
  try {
    if (!bbox) throw new Error('Missing Tribal land area boundary bounds.');
    const { representativePoint } = await import('../util/point-in-polygon');
    const point = representativePoint(aggregateGeometry, bbox);
    if (!point) throw new Error('No interior point in the Tribal land area boundary.');
    lngLat = point;
  } catch (err) {
    if (abort.signal.aborted || !isCurrentBriefingIntent(intent)) return;
    console.warn('[search] Tribal land area interior point could not be resolved.', err);
    showToast('Could not select this Tribal land area. Try again in a moment.');
    return;
  }
  // A newer selection during the lazy import wins: commit nothing stale.
  if (abort.signal.aborted || !isCurrentBriefingIntent(intent)) return;

  const continuous = bboxToContinuousBounds(bbox);
  map.fitBounds(
    [
      [continuous[0], continuous[1]],
      [continuous[2], continuous[3]]
    ],
    { padding: briefingCameraPadding(true) }
  );

  // Surrounding areas for context; the located highlight guarantees THIS
  // land area reads regardless of the layer's clipped viewport.
  requestLayerOn(spec.layerKey);

  const primary = features[0]!;
  // ORDER MATTERS: the located-boundary highlight records the selection
  // current when it is shown and clears on a close or a different subject
  // (the stage-5 major 4 fix), so the selection is set first and the
  // highlight for THIS subject renders after; any prior subject's is gone. A
  // search pick asks for the place, so its briefing opens at once (owner
  // 2026-11-13), as Locate and the Place studio do, unless the desktop panel
  // is showing when the boundary has arrived: there the pick only selects.
  const rawContext = buildBoundaryContext(
    spec.kind,
    primary.properties ?? null,
    aggregateGeometry,
    lngLat,
    spec.title
  );
  const context = {
    ...rawContext,
    bbox,
    pointInsidePlace: true,
    placeGeometry: aggregateGeometry,
    ...(spec.areaLabel ? { areaLabel: spec.areaLabel } : {}),
    ...(spec.landNote ? { landNote: spec.landNote } : {})
  };
  setPlaceSelection({ label: context.title, context });
  // Asked here, after the fetch and the import: the window may have crossed
  // the desktop line while they ran.
  if (pickOpensBriefing()) openImpactPanel(context);
  // The located overlay marks this subject; a place an earlier click lit is unlit.
  clearEmphasis(map);
  showLocatedBoundary(map, aggregateGeometry);
}

/** Locate an AIAN-LAR land area by LARNAME (SQL-escaped). */
function locateTribalLandArea(map: maplibregl.Map, larName: string, labels: LocateLabels): Promise<void> {
  const params = new URLSearchParams({
    where: `LARNAME='${escapeSql(larName)}'`,
    outFields: 'LARID,LARNAME,CLASSIFICATION,GISACRES,REGION',
    returnGeometry: 'true',
    outSR: '4326',
    f: 'geojson'
  });
  return locateBoundary(map, {
    url: `${URLS.biaLarFeatureServer}/query?${params.toString()}`,
    kind: 'bia-reservation',
    layerKey: 'bia-reservations',
    failToast: 'Could not reach the BIA Land Area Representation (AIAN-LAR) service. Try again in a moment.',
    emptyToast: 'The BIA Land Area Representation (AIAN-LAR) service returned no boundary for this land area.',
    ...labels
  });
}

/** Locate a Census AIANNH area by its four-digit code (layer 47, the live aiannh layer's). */
function locateCensusArea(map: maplibregl.Map, code: string, labels: LocateLabels): Promise<void> {
  if (!/^\d{4}$/.test(code)) return Promise.resolve();
  const params = new URLSearchParams({
    where: `AIANNH='${code}'`,
    outFields: 'NAME,AIANNHCC,MTFCC,BASENAME,AIANNHNS,AREALAND,AREAWATER',
    returnGeometry: 'true',
    outSR: '4326',
    geometryPrecision: '5',
    maxAllowableOffset: '0.002',
    f: 'geojson'
  });
  return locateBoundary(map, {
    url: `${URLS.censusAiannhMapServer}/47/query?${params.toString()}`,
    kind: 'aiannh',
    layerKey: 'aiannh',
    failToast: 'Could not reach the Census Tribal area service. Try again in a moment.',
    emptyToast: 'The Census service returned no boundary for this area.',
    ...labels
  });
}

/**
 * A city's briefing is its State's: the State that holds the city's point
 * (the shared resolver, rendered states layer first, then the bundled Census
 * outlines) opens with its own header, and the camera stays on the city
 * (fit: false). On the desktop panel that State is selected and IMPACT BRIEF
 * opens the briefing. A point no State holds opens nothing; a newer choice wins.
 */
async function openContainingStateBriefing(
  map: maplibregl.Map,
  [lng, lat]: [number, number],
  intent: number
): Promise<void> {
  const abort = new AbortController();
  locateAbort = abort;
  try {
    // Briefing-cluster code, kept out of the eager bundle as the Tribal path keeps point-in-polygon.
    const { resolveContainingState } = await import('../state/location-identity');
    if (abort.signal.aborted || !isCurrentBriefingIntent(intent)) return;
    const state = await resolveContainingState(map, { lng, lat }, abort.signal);
    // null: no State holds the point (silent, as a click outside every State). A failed read rejects into the catch.
    if (!state || abort.signal.aborted || !isCurrentBriefingIntent(intent)) return;
    await openStateBriefing(map, state.code, stateBriefingOptions(intent, false));
  } catch (err) {
    // A newer pick aborted this lookup on purpose: nothing failed. Any other failure is shown, never silent (invariant 6).
    if (abort.signal.aborted || !isCurrentBriefingIntent(intent)) return;
    console.warn('[search] City State lookup failed.', err);
    showToast("Could not open the briefing for this city's State. Try again in a moment.");
  }
}

/** Move the camera to a point (a city, a headquarters town), clear of the phone's briefing sheet. */
function easeToPoint(map: maplibregl.Map, center: [number, number]): void {
  // On a phone the point lands in the part of the map the sheet leaves clear (the centre of the
  // padded view; `offset` shifts this move only, unlike a persistent `padding`). Elsewhere the
  // padding is even, the offset is zero and the point is centred.
  const pad = briefingCameraPadding(true);
  map.easeTo({
    center,
    zoom: Math.max(map.getZoom(), 8),
    offset: [((pad.left ?? 0) - (pad.right ?? 0)) / 2, ((pad.top ?? 0) - (pad.bottom ?? 0)) / 2]
  });
  // Every search host passes here; the sidebar's region menu listens (it is not imported into this chunk).
  window.dispatchEvent(new Event('ddm:city-view'));
}

/**
 * A Nation neither boundary source draws (build rule 14): its briefing, under
 * its full Federal Register name, opens at its headquarters town. No outline
 * is lit and no service asked: the town is where the office is, not the
 * Nation's land, and the briefing says so in one line.
 */
function openHeadquarters(map: maplibregl.Map, row: TribalHeadquarters): void {
  nextBriefingIntent();
  locateAbort?.abort();
  locateAbort = null;
  const [lng, lat] = row.point;
  easeToPoint(map, [lng, lat]);
  requestLayerOn('aiannh');
  const context = buildHeadquartersContext(row);
  setPlaceSelection({ label: context.title, context });
  if (pickOpensBriefing()) openImpactPanel(context);
  clearEmphasis(map);
}

/** Route a chosen search result to its action. */
function selectResult(map: maplibregl.Map, item: SearchItem): void {
  if (item.kind === 'layer') {
    // A layer that belongs to one mode (LayerDef.onlyInMode) is found by search
    // everywhere, so a person learns where it lives, and is loaded only there.
    // (The list is built once, so it cannot simply leave the layer out by mode.)
    const mode = getSelectedHazard();
    if (!layerAllowedInMode(item.id, mode)) {
      const home = HAZARD_CLUSTERS[getLayerDef(item.id)!.onlyInMode!].title;
      showToast(`${item.label} is shown in ${home} mode. Choose ${home}, then turn it on.`);
      return;
    }
    requestLayerOn(item.id);
    return;
  }
  if (item.kind === 'place') {
    const intent = nextBriefingIntent();
    // The place briefing sets its selection only after its own fetch, so the
    // subscription above would fire too late; supersede the locate NOW.
    locateAbort?.abort();
    locateAbort = null;
    // A search pick opens the State's briefing (owner 2026-11-13), except on
    // the desktop panel, where it selects and frames the State and IMPACT
    // BRIEF opens the briefing (owner 2026-12-03).
    void openStateBriefing(map, item.id, stateBriefingOptions(intent, true));
    return;
  }
  if (item.kind === 'city') {
    // A city moves the camera and takes its State as the pick (the briefing opens, or the State is
    // selected on the desktop panel); no layer change, so the mode stays as it is.
    const intent = nextBriefingIntent();
    locateAbort?.abort();
    locateAbort = null;
    // The earlier place no longer describes the view; a city has no outline of its own, so none is set yet.
    setPlaceSelection(null);
    const center = cityCoords.get(item.id);
    if (center) {
      easeToPoint(map, center);
      void openContainingStateBriefing(map, center, intent);
    }
    return;
  }
  const headquarters = headquartersById.get(item.id);
  if (headquarters) {
    openHeadquarters(map, headquarters);
    return;
  }
  // The row's gated label titles the selection (a formal Nation name is never abbreviated).
  const landNote = stateAreaNotes.get(item.id);
  const labels = {
    title: item.label,
    ...(item.sublabel ? { areaLabel: item.sublabel } : {}),
    ...(landNote ? { landNote } : {})
  };
  if (item.id.startsWith('census:')) {
    void locateCensusArea(map, item.id.slice('census:'.length, 'census:'.length + 4), labels);
    return;
  }
  void locateTribalLandArea(map, item.id, labels);
}

/** The props the search component needs, assembled and routed for a map. */
export interface SearchWiring {
  items: SearchItem[];
  loadTribal?: () => Promise<SearchItem[]>;
  loadCities?: () => Promise<SearchItem[]>;
  onSelect: (item: SearchItem) => void;
  placeholder: string;
}

export interface SearchWiringOptions {
  readonly permittedKinds: readonly SearchItem['kind'][];
  readonly placeholder: string;
}

/** Build search wiring bound to a map, optionally scoped for a specialized host. */
export function buildSearchWiring(
  map: maplibregl.Map,
  options?: SearchWiringOptions
): SearchWiring {
  const permittedKinds = options ? new Set(options.permittedKinds) : null;
  const permitsTribal = permittedKinds?.has('tribal') ?? true;
  const permitsCity = permittedKinds?.has('city') ?? true;
  return {
    items: buildSyncItems(permittedKinds),
    ...(permitsTribal ? { loadTribal } : {}),
    ...(permitsCity ? { loadCities } : {}),
    onSelect: (item) => {
      if (!permittedKinds || permittedKinds.has(item.kind)) selectResult(map, item);
    },
    placeholder: options?.placeholder ?? 'Search Tribes, states, cities, and layers'
  };
}

/**
 * The line of the result list held level with the typed text: the middle of
 * the first line of the centre option's name. With an even count the extra
 * option is below (eight options: three above the centre, four below). Options
 * differ in height (a long name that wraps, a second line, a heading above),
 * so this is measured from what is drawn, never computed from a row height.
 */
function searchCentreLine(listbox: HTMLElement): number {
  const rows = listbox.querySelectorAll<HTMLElement>('[role="option"]');
  const centre = rows[Math.floor((rows.length - 1) / 2)];
  // A loading, unavailable or no-match line has no option: its own middle.
  if (!centre) return listbox.offsetHeight / 2;
  const name = centre.querySelector<HTMLElement>('.ddm-search-result-label') ?? centre;
  // A wrapped name is level by its first line, not by the middle of the block.
  const range = document.createRange();
  range.selectNodeContents(name);
  const firstLine = range.getClientRects()[0] ?? name.getBoundingClientRect();
  return (
    firstLine.top + firstLine.height / 2 - listbox.getBoundingClientRect().top + listbox.scrollTop
  );
}

/**
 * Show a search's results in the desktop shell's flyout: to the right of the
 * panel, over the map, the centre option level with the typed text, shrinking
 * around it as typing narrows the list, filling the band and scrolling inside
 * it when the options are many. A press anywhere outside the flyout and the
 * box, Escape, focus leaving the box and the list, a change of view or width,
 * or another flyout taking the screen closes the flyout and clears the box.
 * Only the component handing the list back (the handle's `dispose`) leaves the
 * box as it is. Off the desktop shell this answers null and the list stays
 * under the box.
 */
export function attachSearchFlyout(parts: SearchResultsParts): SearchResultsHandle | null {
  const { input, listbox, close } = parts;
  const flyout = openFlyout({
    surface: listbox,
    anchor: input,
    fit: 'hold',
    line: searchCentreLine,
    release: true,
    onClose: (reason) => {
      input.removeEventListener('focusout', onFocusOut);
      listbox.removeEventListener('focusout', onFocusOut);
      // The list has gone back inline, so a search that goes on would show it
      // there on the panel: the box is cleared and the component forgets this handle.
      if (reason !== 'dispose') close();
    }
  });
  if (flyout === null) return null;
  // Tab away from the box or from the list is a press elsewhere by keyboard. A
  // window losing focus names no next element and leaves the list as it is.
  function onFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget;
    if (!(next instanceof Node) || input.contains(next) || listbox.contains(next)) return;
    flyout?.close('outside');
  }
  input.addEventListener('focusout', onFocusOut);
  listbox.addEventListener('focusout', onFocusOut);
  return {
    reposition: () => flyout.reposition(),
    dispose: () => flyout.close('dispose')
  };
}

export interface SearchMountOptions {
  /** Show the results in the desktop shell's flyout (the Brief head). */
  readonly flyout?: boolean;
}

/**
 * Render the search into a container (the Brief head, the mobile sheet at-hand
 * block). The console catalog mounts it through the island itself; these other
 * hosts call here. Same component, same wiring, one search experience.
 */
export function mountSearchInto(
  map: maplibregl.Map,
  container: HTMLElement,
  options?: SearchMountOptions
): void {
  const wiring = buildSearchWiring(map);
  render(
    h(Search, options?.flyout ? { ...wiring, attachResults: attachSearchFlyout } : wiring),
    container
  );
}
