/**
 * Point-in-polygon test for GeoJSON Polygon and MultiPolygon geometries.
 *
 * Used by the location-identity stack (`src/state/location-identity.ts`) to
 * resolve which bundled state contains a clicked point when the state layer is
 * not the click target (a click while only a thematic surface is shown). Pure
 * and dependency-free (no MapLibre), so the geometry math is unit-testable in
 * Node without a browser.
 *
 * Even-odd (ray-casting) rule. A ray is cast east from the test point; each
 * ring edge it crosses toggles inside/outside. A point must be inside the
 * exterior ring and outside its holes. For a MultiPolygon the point is inside
 * if it is inside any component polygon.
 *
 * Coordinates are WGS 84 `[lng, lat]`. Each polygon is read in a continuous
 * longitude frame, so edges that cross the antimeridian take the shorter path.
 */

import type { Geometry, Position } from 'geojson';

import { normalizeLongitude, type LngLatBbox } from './antimeridian';
import { bboxCenter } from './bbox';

function longitudeNear(lng: number, reference: number): number {
  const delta = lng - reference;
  return Math.abs(delta) <= 180 ? lng : reference + normalizeLongitude(delta);
}

function continuousRing(ring: Position[]) {
  let west = Infinity;
  let east = -Infinity;
  let previous: number | undefined;
  let unwrapped: Position[] | undefined;
  for (const [index, position] of ring.entries()) {
    const lng = position[0];
    if (lng === undefined) {
      unwrapped?.push(position);
      continue;
    }
    const continuous = previous === undefined ? lng : longitudeNear(lng, previous);
    if (continuous !== lng) unwrapped ??= ring.slice(0, index);
    unwrapped?.push(continuous === lng ? position : [continuous, ...position.slice(1)]);
    west = Math.min(west, continuous);
    east = Math.max(east, continuous);
    previous = continuous;
  }
  return { ring: unwrapped ?? ring, reference: (west + east) / 2 };
}

export function continuousPolygon(rings: Position[][]) {
  const outer = continuousRing(rings[0] ?? []);
  const aligned = [outer.ring];
  for (const source of rings.slice(1)) {
    const hole = continuousRing(source);
    const shift = longitudeNear(hole.reference, outer.reference) - hole.reference;
    aligned.push(shift ? hole.ring.map(([lng, ...coordinates]) => [lng! + shift, ...coordinates]) : hole.ring);
  }
  return { rings: aligned, reference: outer.reference };
}

/** Ray-cast test for a single ring. */
function pointInRing(lng: number, lat: number, ring: readonly Position[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const pi = ring[i];
    const pj = ring[j];
    if (!pi || !pj) continue;
    const xi = pi[0];
    const yi = pi[1];
    const xj = pj[0];
    const yj = pj[1];
    if (xi === undefined || yi === undefined || xj === undefined || yj === undefined) continue;
    const straddles = yi > lat !== yj > lat;
    if (straddles && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** Containment in the exterior with holes excluded. */
function pointInPolygon(lng: number, lat: number, polygon: ReturnType<typeof continuousPolygon>): boolean {
  return pointInContinuousPolygon(longitudeNear(lng, polygon.reference), lat, polygon.rings);
}

/** Containment when the point and the polygon rings already share a longitude frame. */
export function pointInContinuousPolygon(lng: number, lat: number, rings: readonly Position[][]): boolean {
  const [outer, ...holes] = rings;
  return !!outer && pointInRing(lng, lat, outer)
    && !holes.some((hole) => pointInRing(lng, lat, hole));
}

/**
 * Whether `[lng, lat]` lies inside a Polygon or MultiPolygon geometry. Any
 * other geometry type (Point, LineString, GeometryCollection, null) returns
 * false: those are not areal boundaries and cannot contain a point.
 */
export function pointInPolygonGeometry(
  lng: number,
  lat: number,
  geometry: Geometry | null | undefined
): boolean {
  if (!geometry) return false;
  if (geometry.type === 'Polygon') {
    return pointInPolygon(lng, lat, continuousPolygon(geometry.coordinates));
  }
  if (geometry.type === 'MultiPolygon') {
    return geometry.coordinates.some((polygon) => pointInPolygon(lng, lat, continuousPolygon(polygon)));
  }
  return false;
}

const SCAN_LINES = 9;

/**
 * A point inside the geometry to read point sources at when there is no click:
 * the box centre when it is inside, otherwise the middle of the widest inside
 * stretch along horizontal lines across each part. Return null when no
 * interior point can be established.
 */
export function representativePoint(
  geometry: Geometry | null | undefined,
  bbox: LngLatBbox
): { lng: number; lat: number } | null {
  const centre = bboxCenter(bbox);
  const polygons = geometry?.type === 'Polygon' ? [geometry.coordinates]
    : geometry?.type === 'MultiPolygon' ? geometry.coordinates : [];
  const continuous = polygons.map(continuousPolygon);
  if (continuous.some((polygon) => pointInPolygon(centre.lng, centre.lat, polygon))) return centre;
  let best: { lng: number; lat: number } | null = null;
  let widest = 0;
  for (const polygon of continuous) {
    const { rings } = polygon;
    // Lines across each part's own latitude span, so small scattered parts are not missed.
    const outer = rings[0] ?? [];
    const south = outer.reduce((min, p) => Math.min(min, p[1] ?? min), Infinity);
    const north = outer.reduce((max, p) => Math.max(max, p[1] ?? max), -Infinity);
    for (let line = 1; line <= SCAN_LINES; line += 1) {
      const lat = south + ((north - south) * line) / (SCAN_LINES + 1);
      // Even-odd crossings of this polygon's rings; consecutive pairs bound inside stretches.
      const xs: number[] = [];
      for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [xi, yi] = ring[i] ?? [];
          const [xj, yj] = ring[j] ?? [];
          if (xi === undefined || yi === undefined || xj === undefined || yj === undefined) continue;
          if (yi > lat !== yj > lat) xs.push(xi + ((xj - xi) * (lat - yi)) / (yj - yi));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const west = xs[k] ?? 0;
        const east = xs[k + 1] ?? 0;
        const width = east - west;
        // Intersections of coincident edges can differ by a few floating-point ticks.
        const roundoff = Number.EPSILON * Math.max(1, Math.abs(west), Math.abs(east));
        if (width > Math.max(widest, roundoff)) {
          const lng = normalizeLongitude((west + east) / 2);
          if (!pointInPolygon(lng, lat, polygon)) continue;
          widest = width;
          best = { lng, lat };
        }
      }
    }
  }
  return best;
}
