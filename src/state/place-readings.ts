/**
 * The four readings of whatever is selected (owner, 2026-12-03): the U.S.
 * Drought Monitor category, the wildfire perimeters, the heat and fire
 * weather products in effect, and the seasonal precipitation outlook. They
 * feed the IMPACT BRIEF button's fill and the box of readings under it
 * (`src/config/brief-ladder.ts`, `src/ui/brief-indicators.ts`).
 *
 * WHAT IS SELECTED, in this order: a place chosen by search or by a click on
 * the map (a State, a Tribe's land, a city's State); else a framing chosen in
 * the drop-down or on the minimap; else a region chosen in the drop-down. The
 * default view (the drop-down on "United States", nothing chosen) and an
 * ocean view select nothing.
 *
 * THE PLACE'S OWN BOUNDARY. The readings are made over the selected place's
 * own outline: a fire elsewhere in the State does not count for a Tribe's
 * land. A place chosen by search carries its outline already. A place clicked
 * on the map carries only the piece one map tile drew, so its whole outline
 * is read from the source that publishes it (the bundled Census State
 * outlines, the BIA Land Area Representation service, the Census AIANNH
 * service, the EPA ecoregion service, the deployer's own Tribal and Treaty
 * layers), held for the selection and never stored. Only a headquarters town
 * is a point. An area whose outline cannot be found has `unread` readings.
 *
 * No mode draws all four layers, so the map alone cannot answer. Each reading
 * uses what a drawn layer already holds when that layer's own read was whole
 * and covers the place, and otherwise makes one read of the issuer's own
 * service, the same services the layers and the briefing use. Whole answers
 * from the two national reads (products, outlook) are kept briefly across
 * selections.
 *
 * A reading that has not arrived is `pending`; one that could not be read is
 * `unread` and draws nothing; one whose source answered only in part is
 * `read` with `complete` false and keeps what was found. Nothing here invents
 * an all-clear: white on the button needs all four readings whole.
 */

import type * as maplibregl from 'maplibre-gl';
import type { Feature, FeatureCollection, Geometry, MultiPolygon, Polygon } from 'geojson';

import { HEAT_FIRE_ALERTS } from '../config/clusters';
import { ALL_FRAMING_BOUNDS, FRAMINGS } from '../config/framings';
import type { FramingKey } from '../config/framings';
import { CPC_SEASONAL_COLORS } from '../config/palette';
import { DEFAULT_REGION, REGIONS } from '../config/regions';
import type { RegionKey } from '../config/regions';
import { BOOT_URLS } from '../config/urls-boot';
import { PENDING_READINGS } from '../config/brief-ladder';
import type { AlertReading, FireReading, OutlookReading, PlaceReadings, Reading } from '../config/brief-ladder';
import type { BoundaryKind, BoundarySelectionContext } from '../impact/types';
import { geometryBboxAcrossAntimeridian } from '../util/antimeridian';
import type { LngLatBbox } from '../util/antimeridian';
import {
  bboxCoveredByEnvelope,
  bboxIntersection,
  bboxIntersects,
  leafletBoundsToMapLibre,
  serviceBboxPieces,
  unionBboxes
} from '../util/bbox';
import { fetchBufferedWithBudget, fetchJsonWithBudget, fetchSharedJsonWithBudget, US_STATES_SHARED_KEY } from '../util/fetch';
import { parseUsStates } from '../util/geojson-checks';
import { isObject } from '../util/guards';
import { getOceanFraming } from './cluster-store';
import { getFraming } from './framing-store';
import { getMap } from './map-store';
import { getPlaceSelection, onPlaceSelectionChange } from './place-selection';
import { getCurrentRegion } from './region-store';
import { registry } from './registry';

type ArealGeometry = Polygon | MultiPolygon;
/** One of the four readings. */
type Family = keyof PlaceReadings;

/** What the button and the box are about. */
export type BriefSubject =
  | {
      readonly kind: 'place';
      readonly key: string;
      readonly label: string;
      readonly context: BoundarySelectionContext;
    }
  | {
      readonly kind: 'framing';
      readonly key: string;
      readonly label: string;
      readonly framing: FramingKey | 'all';
    }
  | {
      readonly kind: 'region';
      readonly key: string;
      readonly label: string;
      readonly region: RegionKey;
      /**
       * The State's postal code when the region is that State (Washington
       * State, Alaska, Hawaii): its readings are made over the State's own
       * outline and its button opens the State's briefing. Null for every
       * other region, which is read and briefed as its own area.
       */
      readonly state: string | null;
    };

/** A region or a framing: an area chosen in the drop-down or on the minimap. */
type AreaSubject = Exclude<BriefSubject, { readonly kind: 'place' }>;

export interface PlaceReadingsSnapshot {
  readonly subject: BriefSubject | null;
  readonly readings: PlaceReadings;
}

const FETCH_TIMEOUT_MS = 15_000;
// Single national ecoregion responses can exceed the shared 8 MiB default.
const ECOREGION_OUTLINE_MAX_BYTES = 32 * 1024 * 1024;
// How long each family's answer stays current: past it, the next call reads
// that family again. The same windows hold the two national reads.
/** The Drought Monitor map is weekly; an hour is current. */
const DROUGHT_KEEP_MS = 60 * 60_000;
/** The perimeters service is refreshed by its issuer about every five minutes. */
const FIRES_KEEP_MS = 5 * 60_000;
/** The products service is refreshed by its issuer about every five minutes. */
const ALERTS_KEEP_MS = 5 * 60_000;
/** The seasonal outlook is issued monthly; half an hour is fresh. */
const OUTLOOK_KEEP_MS = 30 * 60_000;
/** A drawn layer's set past its own five-minute check window is not current. */
const LOADED_FRESH_MS = 5 * 60_000;
const KEEP_MS: Readonly<Record<Family, number>> = {
  drought: DROUGHT_KEEP_MS,
  fires: FIRES_KEEP_MS,
  alerts: ALERTS_KEEP_MS,
  outlook: OUTLOOK_KEEP_MS
};
const FAMILIES: readonly Family[] = ['drought', 'fires', 'alerts', 'outlook'];
const NIFC_PAGE_SIZE = 200;
// The local overlap test can compare every pair of vertices. Bound that work per read.
const NIFC_OVERLAP_PAIR_LIMIT = 1_000_000;
/** A guard against a runaway read (5,000 perimeters); a read that reaches it is not complete. */
const NIFC_MAX_PAGES = 25;
/** The room around a point read inside British Columbia, so a perimeter at the point is found. */
const BC_POINT_PAD_DEG = 0.01;

/** The words of the "All of North America" entry of the drop-down. */
const ALL_FRAMING_LABEL = 'All of North America';

/** The properties in which a boundary source carries its own identifier for a feature. */
const PLACE_ID_PROPERTIES = ['STUSPS', 'LARID', 'AIANNHNS', 'AIANNH', 'US_L4CODE', 'US_L3CODE', 'huc4', 'huc2'] as const;

/** The map sources of the deployer-published layers, which keep each feature whole. */
const DEPLOYER_SOURCES: Partial<Record<BoundaryKind, string>> = { tribal: 'tribal-lands', treaty: 'treaty-areas' };

let snapshot: PlaceReadingsSnapshot = { subject: null, readings: PENDING_READINGS };
let alertExpiryTimer: number | undefined;
const listeners = new Set<(next: PlaceReadingsSnapshot) => void>();

export function getPlaceReadings(): PlaceReadingsSnapshot {
  return snapshot;
}

export function onPlaceReadingsChange(listener: (next: PlaceReadingsSnapshot) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function publish(next: PlaceReadingsSnapshot): void {
  window.clearTimeout(alertExpiryTimer);
  alertExpiryTimer = undefined;
  const alerts = next.readings.alerts;
  if (alerts.state === 'read') {
    const now = Date.now();
    let nextExpiry = Infinity;
    const value = alerts.value.flatMap((alert) => {
      const polygons = alert.polygons.filter(({ expiresAt }) => {
        if (expiresAt <= now) return false;
        nextExpiry = Math.min(nextExpiry, expiresAt);
        return true;
      });
      return polygons.length > 0 ? [{ ...alert, polygons }] : [];
    });
    next = { ...next, readings: { ...next.readings, alerts: { ...alerts, value } } };
    if (Number.isFinite(nextExpiry)) {
      alertExpiryTimer = window.setTimeout(() => publish(snapshot), Math.min(nextExpiry - now, 2_147_000_000));
    }
  }
  snapshot = next;
  for (const listener of listeners) {
    try {
      listener(next);
    } catch (err) {
      console.error('[place-readings] listener threw:', err);
    }
  }
}

/**
 * The area each area briefing was built for, by its outline. Opening a
 * region's or framing's briefing makes that area the selected place for as
 * long as the briefing holds it; it is still the same subject, so its
 * readings are kept. Every copy of the context (the briefing re-states it with
 * the State it finds at the area's point) shares the outline.
 */
const areaSubjects = new WeakMap<Geometry, AreaSubject>();

function areaSubjectOf(context: BoundarySelectionContext): AreaSubject | undefined {
  return context.placeGeometry ? areaSubjects.get(context.placeGeometry) : undefined;
}

/** Whether a selection is a region's or framing's own area, not a place a person picked. */
export function isAreaContext(context: BoundarySelectionContext): boolean {
  return areaSubjectOf(context) !== undefined;
}

/** What is selected right now, or null in the default view and under an ocean view. */
export function currentBriefSubject(): BriefSubject | null {
  const place = getPlaceSelection();
  if (place) {
    const { context } = place;
    const area = areaSubjectOf(context);
    if (area) return area;
    return { kind: 'place', key: placeKey(context), label: place.label, context };
  }
  // An ocean view names no land: the drop-down shows an ocean, not a place.
  if (getOceanFraming() !== null) return null;
  const framing = getFraming();
  if (framing !== null) {
    return {
      kind: 'framing',
      key: `framing:${framing}`,
      label: framing === 'all' ? ALL_FRAMING_LABEL : FRAMINGS[framing].label,
      framing
    };
  }
  const region = getCurrentRegion();
  if (region === null || region === DEFAULT_REGION) return null;
  const { label, briefing } = REGIONS[region];
  // A region named for the State its briefing describes is that State
  // ("Washington State", "Alaska"); a region inside a State is its own area.
  const state =
    briefing && (label === briefing.label || label === `${briefing.label} State`) ? briefing.id.toUpperCase() : null;
  return { kind: 'region', key: `region:${region}`, label, region, state };
}

/**
 * A place's key: the source's own identifier for the feature when it carries
 * one, so two clicks on one land are one place; else its title and where it
 * was picked.
 */
function placeKey(context: BoundarySelectionContext): string {
  let id: string | null;
  if (context.kind === 'ecoregion') {
    const level = context.ecoregionLevel ?? (stringProperty(context, ['US_L4CODE']) ? 'IV' : 'III');
    const code = stringProperty(context, [ecoregionCodeField(level)]);
    id = code === null ? null : `${level}:${code}`;
  } else {
    id = context.place
      ? `${context.place.scheme}:${context.place.code}`
      : stringProperty(context, PLACE_ID_PROPERTIES);
  }
  if (id !== null) return `place:${context.kind}:${id}`;
  const { lng, lat } = context.lngLat;
  return `place:${context.kind}:${context.title}:${lng.toFixed(4)},${lat.toFixed(4)}`;
}

/** The State a subject is, whichever way it was chosen: a State region, or a State picked on the map or by search. */
function stateOf(subject: BriefSubject): string | null {
  if (subject.kind === 'region') return subject.state;
  if (subject.kind !== 'place' || subject.context.kind !== 'state') return null;
  const code = subject.context.properties?.['STUSPS'];
  return typeof code === 'string' && code.trim() !== '' ? code.trim().toUpperCase() : null;
}

/** Whether two subjects are read over the same ground, so one's readings are the other's. */
export function sameGround(a: BriefSubject | null, b: BriefSubject | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.key === b.key) return true;
  const state = stateOf(a);
  return state !== null && state === stateOf(b);
}

// ---------------------------------------------------------------------------
// The footing: the outline, a point inside it, and the context the readers take
// ---------------------------------------------------------------------------

interface Footing {
  readonly context: BoundarySelectionContext;
  /** The place's outline; null only for a selection that truly is a point (a headquarters town). */
  readonly outline: ArealGeometry | null;
  readonly point: { readonly lng: number; readonly lat: number };
  /** The outline's box, west greater than east across the antimeridian; null for a bare point. */
  readonly bbox: LngLatBbox | null;
}

function isAreal(geometry: Geometry | null | undefined): geometry is ArealGeometry {
  return geometry?.type === 'Polygon' || geometry?.type === 'MultiPolygon';
}

function rectangle([west, south, east, north]: LngLatBbox): Polygon {
  return {
    type: 'Polygon',
    coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]]
  };
}

/** A box as geometry. A box across the antimeridian is two rectangles, one on each side of it, never one clamped at 180. */
function boxGeometry(bbox: LngLatBbox): ArealGeometry {
  const pieces = serviceBboxPieces(bbox);
  return pieces.length === 1
    ? rectangle(pieces[0])
    : { type: 'MultiPolygon', coordinates: pieces.map((piece) => rectangle(piece).coordinates) };
}

function stringProperty(context: BoundarySelectionContext, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = context.properties?.[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

function ecoregionCodeField(level: 'III' | 'IV'): 'US_L3CODE' | 'US_L4CODE' {
  return level === 'IV' ? 'US_L4CODE' : 'US_L3CODE';
}

function isFeature(value: unknown): value is Feature {
  return isObject(value) && value.type === 'Feature';
}

/** The features of an ArcGIS answer; null when it is an error envelope or not a list of features. */
function featuresOf(json: unknown): Feature[] | null {
  if (!isObject(json) || 'error' in json || !Array.isArray(json.features)) return null;
  const features = json.features.filter(isFeature);
  return features.length === json.features.length ? features : null;
}

/** Whether the service says it cut the answer at its transfer limit. */
function transferLimited(json: unknown): boolean {
  return (
    isObject(json) &&
    (json.exceededTransferLimit === true || (isObject(json.properties) && json.properties.exceededTransferLimit === true))
  );
}

/** The outline a boundary service answers with, its parts joined. An error envelope or a cut answer is a failure, never an empty or a partial place. */
async function serviceOutline(url: string, signal: AbortSignal): Promise<ArealGeometry | null> {
  // cache: 'no-store': the answer is boundary geometry read live from its
  // publishing service, as the live Tribal layers and the search read it.
  const response = await fetchBufferedWithBudget(url, { cache: 'no-store' }, signal, FETCH_TIMEOUT_MS);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const json: unknown = await response.json();
  const features = featuresOf(json);
  if (features === null) throw new Error('Boundary service did not answer with features.');
  if (transferLimited(json)) throw new Error('Boundary service cut its answer at the transfer limit.');
  const { mergeArealGeometry } = await import('../util/arcgis-features');
  return mergeArealGeometry(features);
}

/** A State's Census feature, from the bundled outlines; null when the code names none. */
async function stateFeature(code: string, signal: AbortSignal): Promise<Feature<ArealGeometry> | null> {
  const features = featuresOf(
    await fetchSharedJsonWithBudget(
      US_STATES_SHARED_KEY, BOOT_URLS.usStatesLocal, null, signal, FETCH_TIMEOUT_MS, parseUsStates
    )
  );
  if (features === null) throw new Error('The bundled State outlines did not read as features.');
  const feature = features.find((candidate) => String(candidate.properties?.['STUSPS'] ?? '').toUpperCase() === code);
  return feature && isAreal(feature.geometry) ? { ...feature, geometry: feature.geometry } : null;
}

/** The whole outline of a feature of a deployer-published layer, read from the layer's own map source. */
async function deployerOutline(context: BoundarySelectionContext): Promise<ArealGeometry | null> {
  const sourceId = DEPLOYER_SOURCES[context.kind];
  const wanted: Array<[string, unknown]> = context.properties ? Object.entries(context.properties) : [];
  const source = sourceId === undefined ? undefined : (getMap()?.getSource(sourceId) as maplibregl.GeoJSONSource | undefined);
  if (!source || typeof source.getData !== 'function' || wanted.length === 0) return null;
  const data = await source.getData();
  if (data.type !== 'FeatureCollection') return null;
  const { mergeArealGeometry } = await import('../util/arcgis-features');
  // The click carried the feature's own properties: every feature that carries them is this place.
  return mergeArealGeometry(
    data.features.filter((feature) => wanted.every(([key, value]) => feature.properties?.[key] === value))
  );
}

/** One outline read per selection, shared by the readings and the camera; it goes when the selection does. */
const outlineLoads = new WeakMap<BoundarySelectionContext, Promise<ArealGeometry | null>>();

/**
 * The whole outline of a selected place, from the source that publishes it.
 * A selection that carries its outline (a search, a State briefing, an area)
 * answers at once. Null for a place with no outline to find: a headquarters
 * town, which is a point, or an area the source could not identify. Rejects
 * when the source does not answer; the next call asks again.
 */
export function resolvePlaceOutline(context: BoundarySelectionContext): Promise<ArealGeometry | null> {
  if (isAreal(context.placeGeometry)) return Promise.resolve(context.placeGeometry);
  let load = outlineLoads.get(context);
  if (!load) {
    // The read belongs to the selection: it ends when another place is
    // selected or the selection clears, and not when one caller leaves. The
    // same place re-stated by its briefing keeps it.
    const own = new AbortController();
    const key = placeKey(context);
    const stopFollowing = onPlaceSelectionChange((selection) => {
      if (selection === null || placeKey(selection.context) !== key) own.abort();
    });
    load = readPlaceOutline(context, own.signal);
    load.then(stopFollowing, () => {
      stopFollowing();
      outlineLoads.delete(context);
    });
    outlineLoads.set(context, load);
  }
  return load;
}

async function readPlaceOutline(
  context: BoundarySelectionContext,
  signal: AbortSignal
): Promise<ArealGeometry | null> {
  // A headquarters town is a point by design: there is no outline to read.
  if (context.readAt !== undefined) return null;
  if (context.kind === 'state') {
    const code = (stringProperty(context, ['STUSPS']) ?? context.containing.state)?.toUpperCase();
    return code ? ((await stateFeature(code, signal))?.geometry ?? null) : null;
  }
  if (context.kind === 'ecoregion') {
    const level = context.ecoregionLevel;
    if (level === undefined) return null;
    const codeField = ecoregionCodeField(level);
    const code = stringProperty(context, [codeField]);
    if (code === null) return null;
    const [{ URLS }, { assertCompleteFeatureCollection, escapeSql, mergeArealGeometry }] = await Promise.all([
      import('../config/urls'),
      import('../util/arcgis-features')
    ]);
    // The national service includes parts beyond the clipped Region 10 tiles.
    const params = new URLSearchParams({
      where: `${codeField}='${escapeSql(code)}'`,
      outFields: codeField,
      returnGeometry: 'true',
      outSR: '4326',
      geometryPrecision: '5',
      f: 'geojson'
    });
    const layer = level === 'IV' ? 7 : 11;
    const collection = assertCompleteFeatureCollection(await fetchJsonWithBudget(
      `${URLS.epaEcoregionsMapServer}/${layer}/query?${params}`,
      { cache: 'no-cache' },
      signal,
      FETCH_TIMEOUT_MS,
      ECOREGION_OUTLINE_MAX_BYTES
    ));
    if (!collection.features.every((feature) =>
      feature?.type === 'Feature' &&
      String(feature.properties?.[codeField] ?? '').trim() === code &&
      isAreal(feature.geometry)
    )) throw new Error('EPA ecoregions did not answer with the selected boundary.');
    signal.throwIfAborted();
    return mergeArealGeometry(collection.features);
  }
  if (DEPLOYER_SOURCES[context.kind] !== undefined) return deployerOutline(context);
  if (context.kind === 'bia-reservation') {
    const name = stringProperty(context, ['LARNAME', 'LARName']);
    if (!name) return null;
    const [{ URLS }, { escapeSql }] = await Promise.all([
      import('../config/urls'),
      import('../util/arcgis-features')
    ]);
    const params = new URLSearchParams({
      where: `LARNAME='${escapeSql(name)}'`,
      outFields: 'LARID,LARNAME',
      returnGeometry: 'true',
      outSR: '4326',
      f: 'geojson'
    });
    return serviceOutline(`${URLS.biaLarFeatureServer}/query?${params.toString()}`, signal);
  }
  if (context.kind === 'aiannh') {
    const code = stringProperty(context, ['AIANNH']);
    if (!code || !/^\d{4}$/.test(code)) return null;
    const { URLS } = await import('../config/urls');
    const params = new URLSearchParams({
      where: `AIANNH='${code}'`,
      outFields: 'NAME,AIANNH',
      returnGeometry: 'true',
      outSR: '4326',
      geometryPrecision: '5',
      maxAllowableOffset: '0.002',
      f: 'geojson'
    });
    return serviceOutline(`${URLS.censusAiannhMapServer}/47/query?${params.toString()}`, signal);
  }
  return null;
}

/**
 * The geography whose sources an area's readings are gated by (the source
 * policy reads each source by country, from the briefing's own region table):
 * Alaska and Hawaii their own, the Canadian north the Canadian family, Mexico
 * none, the rest and the whole continent the United States. It says which
 * sources may run for the area, not what the area is.
 */
function framingFallbackRegion(framing: FramingKey | 'all'): RegionKey | null {
  switch (framing) {
    case 'hawaii':
      return 'hawaii';
    case 'alaska-northwest':
      return 'alaska';
    case 'boreal-arctic':
      return 'british_columbia';
    case 'mexico':
      return null;
    default:
      return 'national';
  }
}

/** The region an area's readings are gated by. */
function readingRegion(subject: AreaSubject): RegionKey | null {
  return subject.kind === 'region' ? subject.region : framingFallbackRegion(subject.framing);
}

/**
 * The region an area's briefing can stand on, or null when none can. The
 * briefing reads every source by one geography, a State or a country, so an
 * area is briefed only when it lies wholly in one: a region the table declares
 * inside a single State, or a framing wholly in the United States whose region
 * is one State (Hawaii). An area of several States, one that crosses a border
 * or the antimeridian, and one outside the United States has no true area
 * briefing here.
 */
function briefingRegion(subject: AreaSubject): RegionKey | null {
  const region = readingRegion(subject);
  if (region === null || REGIONS[region].memberStates?.length !== 1) return null;
  return subject.kind === 'region' || (subject.framing !== 'all' && FRAMINGS[subject.framing].unitedStates) ? region : null;
}

/**
 * One authored framing polygon with its rings closed on their first point (the
 * services that take an outline want that) and its longitudes inside
 * [-180, 180]: a piece drawn west of -180 (the western Aleutians) is the same
 * ground 360 degrees east.
 */
function wrapPolygon(polygon: Polygon['coordinates']): Polygon['coordinates'] {
  const longitudes = polygon.flatMap((ring) => ring.map((position) => position[0]!));
  const shift = Math.max(...longitudes) < -180 ? 360 : Math.min(...longitudes) > 180 ? -360 : 0;
  return polygon.map((ring) => {
    const moved = shift === 0 ? ring : ring.map((position) => [position[0]! + shift, position[1]!]);
    const first = moved[0];
    const last = moved[moved.length - 1];
    return first && last && (first[0] !== last[0] || first[1] !== last[1]) ? [...moved, first] : moved;
  });
}

async function areaGeometry(subject: AreaSubject): Promise<ArealGeometry> {
  if (subject.kind === 'region') return boxGeometry(leafletBoundsToMapLibre(REGIONS[subject.region].bounds));
  // The continent's camera box reaches past the antimeridian for the Aleutians.
  if (subject.framing === 'all') return boxGeometry(leafletBoundsToMapLibre(ALL_FRAMING_BOUNDS));
  const { framingGeometry } = await import('./minimap-wildfire');
  const geometry = framingGeometry(subject.framing);
  if (geometry.type !== 'MultiPolygon') throw new Error('Framing has no outline.');
  return { type: 'MultiPolygon', coordinates: geometry.coordinates.map(wrapPolygon) };
}

/**
 * A region or framing as the briefing takes a place: its outline (a framing's
 * authored shape, a region's bounds), a point inside it, and no State of its
 * own. `regionKey` is the geography the source policy reads the area by.
 */
async function areaContext(subject: AreaSubject, regionKey: RegionKey | null): Promise<BoundarySelectionContext> {
  const geometry = await areaGeometry(subject);
  const bbox = geometryBboxAcrossAntimeridian(geometry);
  if (bbox === null) throw new Error(`${subject.label} has no extent.`);
  const [{ buildBoundaryContext }, { representativePoint }] = await Promise.all([
    import('../impact/context'),
    import('../util/point-in-polygon')
  ]);
  const point = representativePoint(geometry, bbox);
  if (!point) throw new Error(`${subject.label} has no interior point.`);
  return {
    // The State's kind, because it is the State's footing: an administrative
    // area with no boundary caveat, and none of the wording an ecoregion or a
    // watershed brings. `kindLabel` names it for what it is.
    ...buildBoundaryContext('state', null, geometry, point, subject.label),
    pointInsidePlace: true,
    placeGeometry: geometry,
    kindLabel: 'Map area',
    landNote:
      'A map area, not a boundary. A reading made at one point is taken at a point inside the area.',
    regionKey,
    // No State and no basis: nothing here resolved one. A briefing that
    // opens finds the State at the point itself, as for any place without one.
    containing: { state: null, basis: 'none' }
  };
}

/**
 * The Impact Briefing's context for a region or framing, on the footing a
 * State has (its outline and a point inside it), when a true area briefing
 * can be made. The briefing reads each source by one geography, so an area is
 * briefed only when it lies wholly in one (`briefingRegion`); for any other
 * area this rejects with an Error that names it, and the caller opens a titled
 * window with the area's readings instead.
 */
export async function buildAreaContext(subject: AreaSubject): Promise<BoundarySelectionContext> {
  const regionKey = briefingRegion(subject);
  if (regionKey === null) {
    throw new Error(`No area briefing can be made for ${subject.label}: it does not lie within a single State.`);
  }
  const context = await areaContext(subject, regionKey);
  if (context.placeGeometry) areaSubjects.set(context.placeGeometry, subject);
  return context;
}

/** A State by its postal code, as its briefing takes it: the bundled Census outline and a point inside it. */
async function buildStateContext(code: string, signal: AbortSignal): Promise<BoundarySelectionContext> {
  const feature = await stateFeature(code, signal);
  if (feature === null) throw new Error(`No outline for State ${code}.`);
  const bbox = geometryBboxAcrossAntimeridian(feature.geometry);
  if (bbox === null) throw new Error(`State ${code} has no extent.`);
  const [{ buildBoundaryContext }, { representativePoint }] = await Promise.all([
    import('../impact/context'),
    import('../util/point-in-polygon')
  ]);
  const point = representativePoint(feature.geometry, bbox);
  if (!point) throw new Error(`State ${code} has no interior point.`);
  return {
    ...buildBoundaryContext('state', feature.properties ?? null, feature.geometry, point),
    bbox,
    pointInsidePlace: true,
    placeGeometry: feature.geometry
  };
}

function footingOf(context: BoundarySelectionContext, outline: ArealGeometry | null): Footing {
  return {
    context,
    outline,
    point: context.lngLat,
    bbox: outline ? geometryBboxAcrossAntimeridian(outline) : null
  };
}

/**
 * What the readings are made over. An area is read over its whole outline;
 * when that cannot be found this rejects, and its readings are `unread`,
 * never made at its label point. Only a headquarters town is a point.
 */
async function subjectFooting(subject: BriefSubject, signal: AbortSignal): Promise<Footing> {
  if (subject.kind === 'place') {
    const { context } = subject;
    const outline = await resolvePlaceOutline(context);
    if (outline === null) {
      if (context.readAt === undefined) throw new Error(`The outline of ${context.title} could not be found.`);
      return footingOf(context, null);
    }
    return footingOf(isAreal(context.placeGeometry) ? context : { ...context, placeGeometry: outline }, outline);
  }
  const context =
    subject.kind === 'region' && subject.state !== null
      ? await buildStateContext(subject.state, signal)
      : await areaContext(subject, readingRegion(subject));
  const outline = context.placeGeometry;
  if (!isAreal(outline)) throw new Error(`${subject.label} has no outline.`);
  return footingOf(context, outline);
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** What one reader found, and whether its source answered whole (see `Reading`). */
interface Found<T> {
  readonly value: T;
  readonly complete: boolean;
  readonly asOf?: number;
}

/**
 * The reads of a settled set that answered, and whether every one did. When
 * none answered this rejects with the first failure: nothing at all was read.
 */
function answered<T>(settled: readonly PromiseSettledResult<T>[]): { readonly values: T[]; readonly allAnswered: boolean } {
  const values: T[] = [];
  let failure: PromiseRejectedResult | undefined;
  for (const result of settled) {
    if (result.status === 'fulfilled') values.push(result.value);
    else failure ??= result;
  }
  if (values.length === 0 && failure) throw failure.reason;
  return { values, allAnswered: failure === undefined };
}

interface SpatialTests {
  /** Whether a shape shares ground with the place (its outline, or its point). */
  meets(geometry: Geometry | null | undefined): boolean;
  /** Whether a shape holds the place's point. */
  holdsPoint(geometry: Geometry | null | undefined): boolean;
}

async function spatialTests(footing: Footing): Promise<SpatialTests> {
  const [{ geometriesOverlap }, { pointInPolygonGeometry }] = await Promise.all([
    import('../util/polygon-overlap'),
    import('../util/point-in-polygon')
  ]);
  const { outline, point, bbox } = footing;
  const holdsPoint = (geometry: Geometry | null | undefined): boolean =>
    pointInPolygonGeometry(point.lng, point.lat, geometry);
  return {
    holdsPoint,
    meets: outline
      ? (geometry) => {
          // The cheap test first: a shape whose own box misses the place's box shares no ground with it.
          const box = geometryBboxAcrossAntimeridian(geometry);
          return box !== null && (bbox === null || bboxIntersects(box, bbox)) && geometriesOverlap(geometry, outline);
        }
      : holdsPoint
  };
}

/**
 * A drawn GeoJSON layer's own data, when that layer is on and its own read
 * was whole. The layers mark a whole read `ready`; one cut at the service's
 * transfer limit reports `degraded`, a failed one `error`, and neither is
 * used here.
 */
async function drawnCollection(
  map: maplibregl.Map,
  layerKey: string,
  sourceId: string
): Promise<FeatureCollection | null> {
  if (registry.getStatus(layerKey) !== 'ready') return null;
  const source = map.getSource(sourceId) as maplibregl.GeoJSONSource | undefined;
  if (!source || typeof source.getData !== 'function') return null;
  try {
    const data = await source.getData();
    return data.type === 'FeatureCollection' ? data : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Drought: the U.S. Drought Monitor's worst category on the place
// ---------------------------------------------------------------------------

type DroughtCategory = 0 | 1 | 2 | 3 | 4 | null;

async function readDrought(footing: Footing, signal: AbortSignal): Promise<Found<DroughtCategory>> {
  const [{ fetchUsdmClaims }, { briefingSourcePolicy, sourceMayRun }] = await Promise.all([
    import('../impact/sources'),
    import('../impact/source-policy')
  ]);
  // Outside the Monitor's coverage "no category" would not be a finding.
  if (!sourceMayRun(briefingSourcePolicy(footing.context), 'usdm')) {
    throw new Error('Outside U.S. Drought Monitor coverage.');
  }
  const result = await fetchUsdmClaims(footing.context, signal);
  // A cut answer may have dropped a worse category: it states nothing.
  if (!result.ok || result.partial) throw new Error('U.S. Drought Monitor read incomplete.');
  for (const { reading } of result.claims) {
    if (reading?.kind !== 'usdm-category') continue;
    // An outline the read could not send (too long, or past 180 degrees) is
    // read at one point, which answers for the point and not for the area.
    if (footing.outline !== null && reading.scope !== 'area') {
      throw new Error('U.S. Drought Monitor was read at a point, not over the outline.');
    }
    return { value: reading.dm, complete: true };
  }
  throw new Error('U.S. Drought Monitor read carried no category.');
}

// ---------------------------------------------------------------------------
// Fires: every wildfire perimeter that meets the place
// ---------------------------------------------------------------------------

const NIFC_FIRE_FIELDS =
  'attr_IncidentName,poly_IncidentName,attr_IncidentTypeCategory,attr_UniqueFireIdentifier,attr_IrwinID,attr_FireDiscoveryDateTime';

interface AgencyFires {
  readonly issuer: 'nifc' | 'bcws';
  readonly rows: readonly FireReading[];
  readonly features: readonly Feature[];
}

/** One fire, kept with the box of each of its shapes that meets the place. */
interface FireParts {
  readonly names: Set<string>;
  readonly boxes: LngLatBbox[];
}

function noteFire(found: Map<string, FireParts>, key: string, name: string, bounds: LngLatBbox): void {
  const held = found.get(key);
  if (held) {
    held.names.add(name);
    held.boxes.push(bounds);
  } else {
    found.set(key, { names: new Set([name]), boxes: [bounds] });
  }
}

/** A fire's row: its name, and the box that holds every one of its shapes. */
function fireReadings(found: ReadonlyMap<string, FireParts>): FireReading[] {
  return [...found].flatMap(([key, { names, boxes }]) => {
    const bounds = unionBboxes(boxes);
    return bounds === null ? [] : [{ key, name: [...names].join(' / '), bounds }];
  });
}

/** A key for a fire its issuer gives no identifier: its name and where it is. */
function unkeyedFire(issuer: 'nifc' | 'bcws', name: string, bounds: LngLatBbox): string {
  return `${issuer}:unkeyed:${name}@${bounds.map((edge) => edge.toFixed(3)).join(',')}`;
}

/** A bounded service predicate against the actual outline or selected point. */
async function nifcSpatialFilter(footing: Footing): Promise<Record<string, string> | null> {
  if (!footing.outline) {
    return { geometry: `${footing.point.lng},${footing.point.lat}`, geometryType: 'esriGeometryPoint' };
  }
  const { esriPlacePolygon } = await import('../impact/sources');
  const outline = esriPlacePolygon(footing.outline, true);
  return outline === null ? null : { geometry: outline, geometryType: 'esriGeometryPolygon' };
}

/**
 * Every perimeter the service holds for one spatial filter, in a stable order
 * and page by page: each page starts after the perimeters actually returned,
 * and the read ends when the service says no more remain. A guard that stops
 * it early leaves it not complete.
 */
async function nifcPages(
  endpoint: string,
  filter: Record<string, string>,
  signal: AbortSignal
): Promise<{ readonly features: Feature[]; readonly complete: boolean }> {
  const { parseArcGisPolygonFeatureCollection } = await import('../config/wildfire-presentation');
  signal.throwIfAborted();
  const features: Feature[] = [];
  for (let page = 0; page < NIFC_MAX_PAGES; page += 1) {
    const body = new URLSearchParams({
      where: '1=1',
      ...filter,
      inSR: '4326',
      spatialRel: 'esriSpatialRelIntersects',
      outFields: NIFC_FIRE_FIELDS,
      returnGeometry: 'true',
      outSR: '4326',
      orderByFields: 'OBJECTID ASC',
      resultOffset: String(features.length),
      resultRecordCount: String(NIFC_PAGE_SIZE)
    });
    try {
      const json = await fetchJsonWithBudget(
        `${endpoint}/query?f=geojson`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/geo+json, application/json',
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
          },
          body
        },
        signal,
        FETCH_TIMEOUT_MS
      );
      const { collection, truncated } = parseArcGisPolygonFeatureCollection(json, 'NIFC');
      const returned = collection.features;
      features.push(...returned);
      // The service says when more remain; a full page with no word is asked past once more.
      if (!truncated && returned.length < NIFC_PAGE_SIZE) return { features, complete: true };
      // More remain but none came back: the read cannot advance.
      if (returned.length === 0) break;
    } catch (error) {
      signal.throwIfAborted();
      if (page === 0) throw error;
      break;
    }
  }
  return { features, complete: false };
}

async function readNifcFires(
  footing: Footing,
  tests: SpatialTests,
  signal: AbortSignal
): Promise<Found<AgencyFires>> {
  const [{ URLS }, { classifyNifcIncidentType }, { pickIncidentName, textField }, { fireRecordKey }, { overlapVertexCount }] = await Promise.all([
    import('../config/urls'),
    import('../config/wildfire-presentation'),
    import('../layers/fire-records'),
    import('../layers/fire-areas'),
    import('../util/polygon-overlap')
  ]);
  const filter = await nifcSpatialFilter(footing);
  signal.throwIfAborted();
  const { bbox, outline } = footing;
  const filters = filter === null
    ? (bbox ? serviceBboxPieces(bbox) : []).map((piece) => ({
        geometry: piece.join(','), geometryType: 'esriGeometryEnvelope'
      }))
    : [filter];
  if (filters.length === 0) return { value: { issuer: 'nifc', rows: [], features: [] }, complete: false };
  // Drawn perimeters are generalized. Get full-detail geometry for fire-area grouping.
  const { values, allAnswered } = answered(
    await Promise.allSettled(filters.map((item) => nifcPages(URLS.nifcFires, item, signal)))
  );
  signal.throwIfAborted();
  let complete = allAnswered && values.every((read) => read.complete);
  const localVertexCount = filter === null && outline ? overlapVertexCount(outline) : 0;
  let pairBudget = NIFC_OVERLAP_PAIR_LIMIT;
  const found = new Map<string, FireParts>();
  const matches: Feature[] = [];
  for (const feature of values.flatMap((read) => read.features)) {
    const properties = feature.properties ?? {};
    if (!Object.hasOwn(properties, 'attr_IncidentTypeCategory')) {
      complete = false;
      continue;
    }
    // A fire is what the Wildfire mode draws as a wildfire perimeter (WF and CX); a Prescribed fire is not one.
    if (classifyNifcIncidentType(properties['attr_IncidentTypeCategory']) !== 'wildfire') continue;
    const bounds = geometryBboxAcrossAntimeridian(feature.geometry);
    if (!bounds || (feature.geometry?.type !== 'Polygon' && feature.geometry?.type !== 'MultiPolygon')) {
      complete = false;
      continue;
    }
    if (filter === null) {
      if (bbox && !bboxIntersects(bounds, bbox)) continue;
      const work = localVertexCount === 0 ? 0 : localVertexCount * overlapVertexCount(feature.geometry);
      if (work === 0 || work > pairBudget) {
        complete = false;
        continue;
      }
      pairBudget -= work;
      if (!tests.meets(feature.geometry)) continue;
    }
    const number = textField(properties['attr_UniqueFireIdentifier']);
    const named = pickIncidentName(properties);
    // A fire with no name in its source shows its number.
    const name = named === 'Mapped Fire Perimeter' && number !== null ? number : named;
    // Keyed by the issuer's own identifier, so two incidents of one name stay two; a fire's shapes join in one row.
    noteFire(found, fireRecordKey('nifc', properties) ?? unkeyedFire('nifc', name, bounds), name, bounds);
    matches.push(feature);
  }
  return { value: { issuer: 'nifc', rows: fireReadings(found), features: matches }, complete };
}

/** The drawn British Columbia layer's own set, when its read was whole, current and covers every box asked for. */
async function loadedBcFeatures(
  boxes: readonly LngLatBbox[]
): Promise<{ features: readonly Feature[]; asOf: number } | null> {
  const status = registry.getStatus('bcws-fires');
  if (status !== 'ready' && status !== 'no-data') return null;
  const { loadedBcwsCollection } = await import('../layers/bcws-fires');
  const loaded = loadedBcwsCollection();
  if (loaded === null || !loaded.complete || loaded.coverage === null || loaded.fetchedAt === null) return null;
  if (Date.now() - loaded.fetchedAt >= LOADED_FRESH_MS) return null;
  const { coverage } = loaded;
  return boxes.every((box) => bboxCoveredByEnvelope(coverage, box))
    ? { features: loaded.collection.features, asOf: loaded.fetchedAt }
    : null;
}

/** British Columbia's perimeters, for a place whose box reaches the Province. */
async function readBcFires(
  footing: Footing,
  tests: SpatialTests,
  signal: AbortSignal
): Promise<Found<AgencyFires>> {
  const bcws = await import('../util/bcws-perimeter-read');
  const { lng, lat } = footing.point;
  const pad = BC_POINT_PAD_DEG;
  const place: LngLatBbox = footing.bbox ?? [lng - pad, lat - pad, lng + pad, lat + pad];
  // Each piece of a box across the antimeridian is cut to the Province on its own.
  const pieces: readonly LngLatBbox[] = serviceBboxPieces(place);
  const boxes = pieces.flatMap((piece) => {
    const cut = bboxIntersection(piece, bcws.BCWS_COVERAGE);
    return cut !== null && cut[0] < cut[2] && cut[1] < cut[3] ? [cut] : [];
  });
  if (boxes.length === 0) return { value: { issuer: 'bcws', rows: [], features: [] }, complete: true };
  const [{ URLS }, { textField }, { fireRecordKey }] = await Promise.all([
    import('../config/urls'),
    import('../layers/fire-records'),
    import('../layers/fire-areas')
  ]);
  let features: readonly Feature[];
  let complete = true;
  const loaded = await loadedBcFeatures(boxes);
  if (loaded !== null) {
    features = loaded.features;
  } else {
    const { values, allAnswered } = answered(
      await Promise.allSettled(
        boxes.map((bounds) =>
          bcws.readBcwsPerimeters({
            ...bcws.BCWS_READ_LIMITS,
            endpoint: `${URLS.bcwsFirePerimeters}/query`,
            bounds,
            signal
          })
        )
      )
    );
    features = values.flatMap((read) => read.collection.features);
    complete = allAnswered && values.every((read) => read.complete);
  }
  const found = new Map<string, FireParts>();
  const matches: Feature[] = [];
  for (const feature of features) {
    const properties = feature.properties ?? {};
    // The layer reads every stage; a missing one is a schema failure, never an inactive fire.
    if (!Object.hasOwn(properties, 'FIRE_STATUS')) throw new Error('BC perimeters carried no FIRE_STATUS.');
    // The Wildfire mode marks the issuer's three active stages as fires; Out and an unstated stage are drawn as outlines only.
    if (bcws.bcwsStatusClass(properties['FIRE_STATUS']) !== 'active') continue;
    const bounds = geometryBboxAcrossAntimeridian(feature.geometry);
    if (!bounds || !tests.meets(feature.geometry)) continue;
    // British Columbia's perimeters carry a number and no name: the map's own title for them.
    const name = `Fire Number ${textField(properties['FIRE_NUMBER']) ?? 'not stated'}`;
    noteFire(found, fireRecordKey('bcws', properties) ?? unkeyedFire('bcws', name, bounds), name, bounds);
    matches.push(feature);
  }
  return {
    value: { issuer: 'bcws', rows: fireReadings(found), features: matches },
    complete,
    asOf: loaded?.asOf ?? Date.now()
  };
}

async function readFires(footing: Footing, signal: AbortSignal): Promise<Found<readonly FireReading[]>> {
  const tests = await spatialTests(footing);
  // The two issuers answer on their own: one failing, or answering in part,
  // leaves what the other found. Only when neither answers is nothing read.
  const { values, allAnswered } = answered(
    await Promise.allSettled([readNifcFires(footing, tests, signal), readBcFires(footing, tests, signal)])
  );
  signal.throwIfAborted();
  let fires = values.flatMap((read) => read.value.rows);
  let complete = allAnswered && values.every((read) => read.complete);
  const bcws = values.find((read) => read.value.issuer === 'bcws')?.value.features;
  const nifc = values.find((read) => read.value.issuer === 'nifc')?.value.features;
  if (bcws?.length && nifc?.length) {
    try {
      const [{ groupFireAreas, FIRE_AREA_JOB_DEADLINE_MS, FIRE_AREA_JOB_LIMITS }, { groupPerimetersInWorker }] =
        await Promise.all([import('../layers/fire-areas'), import('../util/perimeter-job-client')]);
      signal.throwIfAborted();
      const areas = await groupFireAreas(bcws, nifc, (sourceJson) =>
        groupPerimetersInWorker(sourceJson, {
          signal,
          generation: 0,
          deadlineMs: FIRE_AREA_JOB_DEADLINE_MS,
          limits: FIRE_AREA_JOB_LIMITS
        })
      );
      signal.throwIfAborted();
      const grouped = new Map<string, FireParts>();
      for (const { key, name, bounds } of fires) {
        const areaKey = areas.areaOf.get(key);
        noteFire(grouped, areaKey ?? key, name, bounds);
      }
      fires = fireReadings(grouped);
      complete = complete && areas.status === 'complete' && areas.unresolved.size === 0;
    } catch {
      signal.throwIfAborted();
      complete = false;
    }
  }
  fires.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  return { value: fires, complete, asOf: Math.min(...values.map((read) => read.asOf ?? Date.now())) };
}

// ---------------------------------------------------------------------------
// Heat and fire weather: the NWS products in effect on the place
// ---------------------------------------------------------------------------

interface AlertShape {
  readonly event: string;
  readonly geometry: ArealGeometry;
  /** When the product stops being in effect; it is judged at use, not only when it was read. */
  readonly expiresAt: number;
}

/** The products in force, and whether the service answered whole. */
interface AlertsAnswer {
  readonly shapes: readonly AlertShape[];
  readonly complete: boolean;
  readonly asOf: number;
}

let alertsKept: AlertsAnswer | null = null;

/** Read national heat and fire weather products for this selection; keep a whole answer for five minutes. */
async function nationalAlerts(signal: AbortSignal): Promise<AlertsAnswer> {
  signal.throwIfAborted();
  if (alertsKept && Date.now() - alertsKept.asOf < ALERTS_KEEP_MS) return alertsKept;
  const { buildQueryUrl, parseMapPayload } = await import('../layers/nws-alerts');
  signal.throwIfAborted();
  const json = await fetchJsonWithBudget(buildQueryUrl(HEAT_FIRE_ALERTS.events), null, signal, FETCH_TIMEOUT_MS);
  signal.throwIfAborted();
  const payload = parseMapPayload(json, HEAT_FIRE_ALERTS.events);
  if (payload === null) throw new Error('NWS products service did not answer whole.');
  const answer: AlertsAnswer = {
    asOf: Date.now(),
    shapes: payload.held.map(({ alert, expiresAt }) => ({ event: alert.event, geometry: alert.geometry, expiresAt })),
    // A payload the service cut at its transfer limit may have dropped products.
    complete: !payload.truncated
  };
  if (answer.complete) alertsKept = answer;
  return answer;
}

/** The products in force: the drawn layer's own whole set where it holds one, else the national read. */
async function currentAlerts(signal: AbortSignal): Promise<AlertsAnswer> {
  const { currentHeatFireSnapshot } = await import('../layers/nws-alerts');
  signal.throwIfAborted();
  const drawn = currentHeatFireSnapshot();
  if (drawn && (!alertsKept || drawn.asOf >= alertsKept.asOf)) {
    return {
      shapes: drawn.held.map(({ alert, expiresAt }) => ({ event: alert.event, geometry: alert.geometry, expiresAt })),
      complete: true,
      asOf: drawn.asOf
    };
  }
  return nationalAlerts(signal);
}

async function readAlerts(
  footing: Footing,
  signal: AbortSignal
): Promise<Found<readonly AlertReading[]>> {
  signal.throwIfAborted();
  const [{ shapes, complete, asOf }, tests] = await Promise.all([currentAlerts(signal), spatialTests(footing)]);
  signal.throwIfAborted();
  const known = new Set(HEAT_FIRE_ALERTS.events);
  const now = Date.now();
  const byEvent = new Map<string, AlertReading['polygons'][number][]>();
  for (const shape of shapes) {
    if (shape.expiresAt <= now || !known.has(shape.event) || !tests.meets(shape.geometry)) continue;
    const bounds = geometryBboxAcrossAntimeridian(shape.geometry);
    if (!bounds) continue;
    const held = byEvent.get(shape.event);
    const polygon = { bounds, expiresAt: shape.expiresAt };
    if (held) held.push(polygon);
    else byEvent.set(shape.event, [polygon]);
  }
  return { value: [...byEvent].map(([event, polygons]) => ({ event, polygons })), complete, asOf };
}

// ---------------------------------------------------------------------------
// Seasonal precipitation outlook: the strongest lean on the place
// ---------------------------------------------------------------------------

/** The outlook's classes as drawn, and whether the service answered whole. */
interface OutlookAnswer {
  readonly collection: FeatureCollection;
  readonly complete: boolean;
}

let outlookKept: { readonly at: number; readonly answer: OutlookAnswer } | null = null;

/** Read national seasonal precipitation classes for this selection; keep a whole answer for half an hour. */
async function nationalOutlook(signal: AbortSignal): Promise<OutlookAnswer> {
  signal.throwIfAborted();
  if (outlookKept && Date.now() - outlookKept.at < OUTLOOK_KEEP_MS) return outlookKept.answer;
  const [{ createCpcSeasonalReader }, { CPC_SEASONAL_PRODUCTION }] = await Promise.all([
    import('../layers/cpc-seasonal-read'),
    import('../layers/cpc-seasonal-outlook')
  ]);
  signal.throwIfAborted();
  const answer = await new Promise<OutlookAnswer>((resolve, reject) => {
    const reader = createCpcSeasonalReader((state) => {
      if (state.status === 'loading') return;
      if (state.status === 'error') {
        reject(new Error('Seasonal outlook read failed.'));
      } else {
        // A cut ('degraded') answer may have dropped the place's class: what it holds is known, not whole.
        resolve({ collection: state.collection, complete: state.status !== 'degraded' });
      }
    });
    const abort = (): void => {
      reader.cancel();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    void reader
      .read('precipitation', CPC_SEASONAL_PRODUCTION.limits)
      .finally(() => signal.removeEventListener('abort', abort))
      .catch(reject);
  });
  signal.throwIfAborted();
  if (answer.complete) outlookKept = { at: Date.now(), answer };
  return answer;
}

/** The outlook's classes: the drawn layer's own whole set where it holds one, else the national read. */
async function currentOutlook(map: maplibregl.Map, signal: AbortSignal): Promise<OutlookAnswer> {
  const drawn = await drawnCollection(map, 'cpc-seasonal-precip', 'cpc-seasonal-precip');
  signal.throwIfAborted();
  return drawn ? { collection: drawn, complete: true } : nationalOutlook(signal);
}

/**
 * The lean of one outlook feature: only a real CPC class of Above or Below
 * counts, matched on the class and percent as the layer's own renderer matches
 * them. Near Normal and Equal Chances are no lean, and so no row; anything
 * that is not a class of the issuer's key is no lean either.
 */
function outlookLean(properties: Feature['properties']): OutlookReading | null {
  const row = CPC_SEASONAL_COLORS.precipitation.find(
    (candidate) => properties?.['cat'] === candidate.cat && properties?.['prob'] === candidate.prob
  );
  return row && (row.cat === 'Above' || row.cat === 'Below') ? { cat: row.cat, prob: row.prob } : null;
}

async function readOutlook(
  map: maplibregl.Map,
  footing: Footing,
  signal: AbortSignal
): Promise<Found<OutlookReading | null>> {
  signal.throwIfAborted();
  const [{ collection, complete }, tests] = await Promise.all([currentOutlook(map, signal), spatialTests(footing)]);
  signal.throwIfAborted();
  let best: OutlookReading | null = null;
  let bestHoldsPoint = false;
  for (const feature of collection.features) {
    const lean = outlookLean(feature.properties);
    if (lean === null || !tests.meets(feature.geometry)) continue;
    // Where several classes meet the place the highest percent counts; of two
    // at one percent, the class at the place's own point.
    const holdsPoint = tests.holdsPoint(feature.geometry);
    if (best === null || lean.prob > best.prob || (lean.prob === best.prob && holdsPoint && !bestHoldsPoint)) {
      best = lean;
      bestHoldsPoint = holdsPoint;
    }
  }
  return { value: best, complete };
}

// ---------------------------------------------------------------------------
// The session: one selection's reads, kept on screen and read again
// ---------------------------------------------------------------------------

/** One reading's place in the readings, so a read lands without a cast. */
interface Lens<T> {
  readonly family: Family;
  readonly get: (readings: PlaceReadings) => Reading<T>;
  readonly set: (readings: PlaceReadings, reading: Reading<T>) => PlaceReadings;
}

const DROUGHT_LENS: Lens<DroughtCategory> = {
  family: 'drought',
  get: (readings) => readings.drought,
  set: (readings, drought) => ({ ...readings, drought })
};
const FIRES_LENS: Lens<readonly FireReading[]> = {
  family: 'fires',
  get: (readings) => readings.fires,
  set: (readings, fires) => ({ ...readings, fires })
};
const ALERTS_LENS: Lens<readonly AlertReading[]> = {
  family: 'alerts',
  get: (readings) => readings.alerts,
  set: (readings, alerts) => ({ ...readings, alerts })
};
const OUTLOOK_LENS: Lens<OutlookReading | null> = {
  family: 'outlook',
  get: (readings) => readings.outlook,
  set: (readings, outlook) => ({ ...readings, outlook })
};

const REFRESH_FAMILIES = ['fires', 'alerts'] as const;
type RefreshFamily = (typeof REFRESH_FAMILIES)[number];

/** What is being read for the selection that holds the readings now. */
interface Session {
  /** Ends every read of this selection when another is chosen. */
  readonly controller: AbortController;
  /** The footing, made once and shared by every read; asked for again after a failure. */
  footing: Promise<Footing> | null;
  /** The families being read now, so a second call starts no second read. */
  readonly reading: Set<Family>;
  /** When each family last answered, for its freshness window. */
  readonly answeredAt: Record<Family, number>;
  readonly refreshAt: Record<RefreshFamily, number>;
  readonly refreshTimers: Partial<Record<RefreshFamily, number>>;
}

let session: Session | null = null;

function sessionFooting(mine: Session, subject: BriefSubject): Promise<Footing> {
  if (mine.footing !== null) return mine.footing;
  const load = subjectFooting(subject, mine.controller.signal);
  mine.footing = load;
  load.catch(() => {
    if (mine.footing === load) mine.footing = null;
  });
  return load;
}

/**
 * Land one family's read in the readings. A read that failed leaves a family
 * already read on screen, no longer whole; a family never read stays unread.
 */
function settle<T>(mine: Session, lens: Lens<T>, read: Promise<Found<T>>): Promise<void> {
  const { signal } = mine.controller;
  const land = (reading: Reading<T>): void => {
    if (signal.aborted) return;
    mine.reading.delete(lens.family);
    publish({ subject: snapshot.subject, readings: lens.set(snapshot.readings, reading) });
  };
  return read.then(
    ({ value, complete, asOf }) => {
      mine.answeredAt[lens.family] = asOf ?? Date.now();
      if (lens.family === 'fires' || lens.family === 'alerts') {
        mine.refreshAt[lens.family] = mine.answeredAt[lens.family] + KEEP_MS[lens.family];
      }
      land({ state: 'read', value, complete });
    },
    (err: unknown) => {
      if (lens.family === 'fires' || lens.family === 'alerts') {
        mine.refreshAt[lens.family] = Date.now() + KEEP_MS[lens.family];
      }
      if (!signal.aborted) console.warn(`[place-readings] ${lens.family} could not be read.`, err);
      const known = lens.get(snapshot.readings);
      land(known.state === 'read' ? { ...known, complete: false } : { state: 'unread' });
    }
  );
}

/** Keep perimeters and alerts current even when their layers are off. */
function scheduleRefresh(map: maplibregl.Map, mine: Session, subject: BriefSubject, family: RefreshFamily): void {
  window.clearTimeout(mine.refreshTimers[family]);
  if (document.hidden || mine.controller.signal.aborted || mine.reading.has(family)) return;
  const at = mine.refreshAt[family];
  if (!Number.isFinite(at)) return;
  if (at <= Date.now()) {
    readFamily(map, mine, subject, family);
    return;
  }
  mine.refreshTimers[family] = window.setTimeout(() => scheduleRefresh(map, mine, subject, family), at - Date.now());
}

/** Start the read of one family, unless it is being read already. */
function readFamily(map: maplibregl.Map, mine: Session, subject: BriefSubject, family: Family): void {
  if (mine.controller.signal.aborted || mine.reading.has(family)) return;
  mine.reading.add(family);
  const { signal } = mine.controller;
  const footing = sessionFooting(mine, subject);
  switch (family) {
    case 'drought':
      settle(mine, DROUGHT_LENS, footing.then((place) => readDrought(place, signal)));
      break;
    case 'fires':
      // An expired perimeter, or an expired all-clear, no longer describes the place.
      if (snapshot.readings.fires.state === 'read' && Date.now() - mine.answeredAt.fires >= FIRES_KEEP_MS) {
        publish({ ...snapshot, readings: FIRES_LENS.set(snapshot.readings, PENDING_READINGS.fires) });
      }
      void settle(mine, FIRES_LENS, footing.then((place) => readFires(place, signal))).then(() => {
        scheduleRefresh(map, mine, subject, 'fires');
      });
      break;
    case 'alerts':
      void settle(mine, ALERTS_LENS, footing.then((place) => readAlerts(place, signal))).then(() => {
        scheduleRefresh(map, mine, subject, 'alerts');
      });
      break;
    case 'outlook':
      settle(mine, OUTLOOK_LENS, footing.then((place) => readOutlook(map, place, signal)));
      break;
  }
}

/**
 * The same ground selected again: the readings on screen stay, and each family
 * that is unread, not whole or past its own freshness window is read once more.
 */
function readAgain(map: maplibregl.Map, mine: Session, subject: BriefSubject): void {
  const now = Date.now();
  for (const family of FAMILIES) {
    const reading = snapshot.readings[family];
    const current = reading.state === 'read' && reading.complete && now - mine.answeredAt[family] < KEEP_MS[family];
    if (!current) readFamily(map, mine, subject, family);
  }
}

/**
 * Follow what is selected: a new selection drops the earlier one's reads and
 * starts its own; the same ground selected again keeps what it has and reads
 * again only what is not current. `enabled` is false wherever the button and
 * the box are not shown (a phone, an embed, a collapsed panel), and nothing is
 * read there.
 */
export function refreshPlaceReadings(map: maplibregl.Map, enabled: boolean): void {
  const subject = enabled ? currentBriefSubject() : null;
  if (sameGround(subject, snapshot.subject)) {
    if (subject !== null && session !== null) {
      // The same ground under a new selection (the briefing re-states its place;
      // a State region's briefing selects the State): keep the readings.
      if (subject.key !== snapshot.subject?.key) publish({ subject, readings: snapshot.readings });
      readAgain(map, session, subject);
    }
    return;
  }
  session?.controller.abort();
  session = null;
  if (subject === null) {
    publish({ subject: null, readings: PENDING_READINGS });
    return;
  }
  const mine: Session = {
    controller: new AbortController(),
    footing: null,
    reading: new Set(),
    answeredAt: { drought: 0, fires: 0, alerts: 0, outlook: 0 },
    refreshAt: { fires: Infinity, alerts: Infinity },
    refreshTimers: {}
  };
  session = mine;
  const { signal } = mine.controller;
  document.addEventListener('visibilitychange', () => {
    for (const family of REFRESH_FAMILIES) scheduleRefresh(map, mine, subject, family);
    if (!document.hidden && !signal.aborted) publish(snapshot);
  }, { signal });
  signal.addEventListener('abort', () => {
    for (const family of REFRESH_FAMILIES) window.clearTimeout(mine.refreshTimers[family]);
  }, { once: true });
  publish({ subject, readings: PENDING_READINGS });
  for (const family of FAMILIES) readFamily(map, mine, subject, family);
}
