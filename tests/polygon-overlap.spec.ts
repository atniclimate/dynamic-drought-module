import { test, expect } from './offline-test';
import type { Geometry } from 'geojson';

import { geometriesOverlap, overlapVertexCount } from '../src/util/polygon-overlap';

/**
 * Pure-logic coverage for the spatial predicate that stops the place-conditions
 * card from attributing another place's warning to the clicked place (Codex
 * adversarial review 2026-09-10, finding 3; `src/util/polygon-overlap.ts`).
 *
 * The card retrieves NWS alert and NIFC perimeter candidates with the clicked
 * boundary's screen-space bounding BOX, deliberately, because both layers
 * outrank every boundary kind in the click precedence and a bare point query
 * makes their rows unreachable from a boundary popup. The box is therefore the
 * right retrieval shape and the wrong attribution shape, and this is the test
 * that has to tell those apart. No page and no map: synthetic geometries in
 * Node, so the concavity, hole, MultiPolygon-gap and crossing cases are pinned
 * deterministically.
 */

const square = (x0: number, y0: number, x1: number, y1: number): number[][] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
  [x0, y0]
];

const polygon = (...rings: number[][][]): Geometry => ({ type: 'Polygon', coordinates: rings });

test.describe('geometriesOverlap', () => {
  test('the review\'s own failure case: inside the bounding box, outside the polygon', () => {
    // The nonsovereign triangle and the Red Flag square from finding 3. The
    // square sits wholly below the hypotenuse (which runs lat = lng + 156, so
    // it is at lat 40 where the square's west edge is) and therefore outside
    // the triangle, while sitting squarely inside the triangle's bounding
    // rectangle of lng -124..-114 by lat 32..42. A rectangle query finds it;
    // the place does not contain it.
    const boundary = polygon([
      [-124, 42],
      [-114, 42],
      [-124, 32],
      [-124, 42]
    ]);
    const warningOutside = polygon(square(-116, 33, -115, 34));
    expect(geometriesOverlap(boundary, warningOutside)).toBe(false);

    // A warning that genuinely covers part of the triangle still reads as
    // overlapping, so the fix narrows the claim without silencing the row.
    const warningInside = polygon(square(-123, 40, -122, 41));
    expect(geometriesOverlap(boundary, warningInside)).toBe(true);
  });

  test('a warning inside a hole does not overlap the place around it', () => {
    const donut = polygon(square(0, 0, 10, 10), square(4, 4, 6, 6));
    expect(geometriesOverlap(donut, polygon(square(4.5, 4.5, 5.5, 5.5)))).toBe(false);
    // Straddling the hole's edge puts part of the warning on solid ground.
    expect(geometriesOverlap(donut, polygon(square(5, 5, 7, 7)))).toBe(true);
  });

  test('a warning in the gap between two components of a MultiPolygon does not overlap', () => {
    const twoIslands: Geometry = {
      type: 'MultiPolygon',
      coordinates: [[square(0, 0, 4, 10)], [square(6, 0, 10, 10)]]
    };
    expect(geometriesOverlap(twoIslands, polygon(square(4.5, 4, 5.5, 6)))).toBe(false);
    expect(geometriesOverlap(twoIslands, polygon(square(3, 4, 5, 6)))).toBe(true);
  });

  test('crossing areas overlap even when no vertex of either lies inside the other', () => {
    // The plus sign: two rectangles overlapping at the centre with all eight
    // corners outside the other shape. Vertex containment alone answers false
    // here, which is why the edge test exists.
    const vertical = polygon(square(4, 0, 6, 10));
    const horizontal = polygon(square(0, 4, 10, 6));
    expect(geometriesOverlap(vertical, horizontal)).toBe(true);
    expect(geometriesOverlap(horizontal, vertical)).toBe(true);
  });

  test('containment reads the same in both directions', () => {
    const big = polygon(square(0, 0, 10, 10));
    const small = polygon(square(4, 4, 6, 6));
    expect(geometriesOverlap(big, small)).toBe(true);
    expect(geometriesOverlap(small, big)).toBe(true);
  });

  test('an Aleutian outline overlaps alerts on either side of the antimeridian', () => {
    const outline = polygon(square(179, 50, -179, 52));
    const contained = polygon(square(179.5, 50.5, 179.75, 51.5));
    // The alert crosses the outline in a plus sign with no contained vertices.
    const crossing = polygon(square(-179.75, 49, -179.5, 53));
    const greenwich = polygon(square(-0.5, 49, 0.5, 53));
    for (const [alert, overlaps] of [[contained, true], [crossing, true], [greenwich, false]] as const) {
      expect(geometriesOverlap(outline, alert)).toBe(overlaps);
      expect(geometriesOverlap(alert, outline)).toBe(overlaps);
    }
  });

  test('the fire query can budget dateline rings and holes while declining ambiguous geometry', () => {
    const dateline = square(179, 50, -179, 54);
    const hole = square(-179.25, 51, 179.25, 53);
    const winding = [[0, 0], [120, 10], [-120, 10], [0, 0]];
    expect(overlapVertexCount({ type: 'Polygon', coordinates: [dateline, hole] })).toBe(10);
    expect(overlapVertexCount({ type: 'MultiPolygon', coordinates: [[dateline], [winding]] })).toBe(0);
    expect(overlapVertexCount({ type: 'Polygon', coordinates: [dateline.slice(1)] })).toBe(0);
  });

  test('a dateline component keeps its hole aligned with its exterior', () => {
    const outline: Geometry = {
      type: 'MultiPolygon',
      coordinates: [
        [square(179, 50, -179, 54), square(-179.25, 51, 179.25, 53)],
        [square(174, 52, 175, 53)]
      ]
    };
    const insideHole = polygon(square(-179.75, 51.25, -179.5, 52.75));
    const crossingHole = polygon(square(-179.5, 51.25, -179.125, 52.75));
    for (const [alert, overlaps] of [[insideHole, false], [crossingHole, true]] as const) {
      expect(geometriesOverlap(outline, alert)).toBe(overlaps);
      expect(geometriesOverlap(alert, outline)).toBe(overlaps);
    }
  });

  test('split outlines touch at the same meridian even when it has opposite signs', () => {
    const west = polygon(square(179, 50, 180, 52));
    const east = polygon(square(-180, 50, -179, 52));
    expect(geometriesOverlap(west, east)).toBe(true);
    expect(geometriesOverlap(east, west)).toBe(true);
  });

  test('an open authored triangle still overlaps an alert inside it', () => {
    const outline = polygon([[0, 0], [10, 0], [0, 10]]);
    expect(geometriesOverlap(outline, polygon(square(1, 1, 2, 2)))).toBe(true);
  });

  test('touching edges count as overlapping', () => {
    // Two boundaries digitised from the same source share an edge exactly.
    const west = polygon(square(0, 0, 5, 10));
    const east = polygon(square(5, 0, 10, 10));
    expect(geometriesOverlap(west, east)).toBe(true);
  });

  test('separated areas do not overlap', () => {
    expect(geometriesOverlap(polygon(square(0, 0, 1, 1)), polygon(square(5, 5, 6, 6)))).toBe(false);
  });

  test('a non-areal or missing geometry never asserts overlap', () => {
    const area = polygon(square(0, 0, 10, 10));
    const point: Geometry = { type: 'Point', coordinates: [5, 5] };
    const line: Geometry = { type: 'LineString', coordinates: [[0, 0], [10, 10]] };
    expect(geometriesOverlap(area, point)).toBe(false);
    expect(geometriesOverlap(area, line)).toBe(false);
    expect(geometriesOverlap(area, null)).toBe(false);
    expect(geometriesOverlap(null, area)).toBe(false);
    expect(geometriesOverlap(undefined, undefined)).toBe(false);
  });

  test('a degenerate ring is ignored rather than throwing', () => {
    const degenerate: Geometry = { type: 'Polygon', coordinates: [[[0, 0]]] };
    expect(geometriesOverlap(degenerate, polygon(square(0, 0, 10, 10)))).toBe(false);
  });

  test('a ring winding once around the globe cannot establish overlap', () => {
    const winding = polygon([[0, 0], [120, 10], [-120, 10], [0, 0]]);
    const alert = polygon(square(1, 1, 2, 2));
    expect(geometriesOverlap(alert, winding)).toBe(false);
    expect(geometriesOverlap(winding, alert)).toBe(false);
  });
});
