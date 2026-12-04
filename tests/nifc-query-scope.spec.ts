import { expect, test, type Page, type Route } from './offline-test';
import type { Polygon } from 'geojson';

import { REGIONS } from '../src/config/regions';
import {
  NIFC_AREA_QUERY_RECORD_CAP,
  NIFC_GEOMETRY_PRECISION,
  NIFC_MAX_ALLOWABLE_OFFSET_DEG,
  NIFC_OUT_FIELDS,
  buildNifcAreaPerimeterClaim
} from '../src/config/wildfire-presentation';
import { buildMinimapWildfireQueryBody } from '../src/state/minimap-wildfire';
import { leafletBoundsToMapLibre } from '../src/util/bbox';
import { gotoApp, layerCheckbox, layerPill, regionSelect, waitForLayerSettled } from './helpers';
import { BCWS_OUT_FIELDS } from '../src/util/bcws-perimeter-read';
import { NIFC_STUB, PNW_POLYGON, fulfillBcws, isBcwsRequestUrl, matchingNifcPostFeatures, stubWildfireFeeds } from './wildfire-fixtures';

/**
 * FE-16 (2026-08-28): the NIFC WFIGS perimeters query must stay inside the
 * layer's 15 s budget. The shipped query (`outFields=*`, full-precision
 * geometry) measured 42.75 MB in 41.6 s for 243 perimeters, so the Fire
 * view's primary evidence read `unavailable` on every boot. This spec pins
 * the query shape that measured 1.83 MB in 4.5 s: a schema-exact field list
 * and server-side display generalization. It also pins the qualification
 * that makes the generalized edge an honest representation: the legend and
 * the map key both say the outline is generalized and by how much.
 */
test.describe('NIFC WFIGS query scope', () => {
  test('a failed later NIFC page keeps the wildfire discovered on the first page', async ({ page }) => {
    const offsets: string[] = [];
    await page.route(
      (url) => url.pathname.includes('WFIGS_Interagency_Perimeters_Current') && url.searchParams.get('f') === 'geojson',
      async (route) => {
        const offset = new URLSearchParams(route.request().postData() ?? '').get('resultOffset');
        if (offset === null) return route.fallback();
        offsets.push(offset);
        if (offset !== '0') return route.fulfill({ status: 503 });
        return route.fulfill({ json: {
          type: 'FeatureCollection',
          exceededTransferLimit: true,
          features: [NIFC_STUB.features[1]]
        } });
      }
    );
    await gotoApp(page, '?region=washington_state&view=brief&layers=states');
    await expect.poll(() => offsets.indexOf('0')).toBeGreaterThanOrEqual(0);
    await expect.poll(() => offsets.indexOf('1', offsets.indexOf('0') + 1)).toBeGreaterThan(0);
    await expect(page.locator('#region-indicators .brief-row--fire')).toHaveText('Synthetic Butte');
    await expect(page.locator('#region-briefing-btn')).toHaveAttribute('data-brief-fill', 'pulse');
  });

  test('the perimeters query names its fields and asks the service to generalize', async ({
    page
  }) => {
    const queries: string[] = [];
    await stubWildfireFeeds(page);
    // The minimap's per-region wildfire counts hit the same service with
    // returnCountOnly; only the layer's GeoJSON query is under test here.
    await page.route(
      (url) =>
        url.href.includes('WFIGS_Interagency_Perimeters_Current') &&
        url.pathname.endsWith('/query') &&
        url.searchParams.get('f') === 'geojson',
      async (route) => {
        if (route.request().method() === 'GET' && new URL(route.request().url()).searchParams.get('returnGeometry') !== 'false') {
          queries.push(route.request().url());
        }
        await route.fallback();
      }
    );

    await gotoApp(page, '?cluster=wildfire&view=console');
    await waitForLayerSettled(page, 'nifc-fires');

    expect(queries.length, 'exactly one perimeters query per activation').toBe(1);
    const params = new URL(queries[0]!).searchParams;
    expect(params.get('where')).toBe('1=1');
    expect(params.get('f')).toBe('geojson');
    expect(params.get('outSR')).toBe('4326');
    expect(params.get('outFields')).toBe(NIFC_OUT_FIELDS.join(','));
    expect(params.get('outFields')).not.toContain('*');
    expect(params.get('geometryPrecision')).toBe(String(NIFC_GEOMETRY_PRECISION));
    expect(params.get('maxAllowableOffset')).toBe(String(NIFC_MAX_ALLOWABLE_OFFSET_DEG));
    // The runtime reads no attribute the query does not request, except the
    // legacy IncidentName fallbacks that older responses and fixtures carry.
    for (const field of [
      'attr_IncidentName',
      'attr_IncidentTypeCategory',
      'attr_UniqueFireIdentifier',
      'attr_IrwinID',
      'attr_IncidentSize',
      'attr_FireDiscoveryDateTime',
      'attr_POOState',
      // DDM-P1-T06: DDM-P14-T07's client-side predicate field, added once so
      // this pinned list changes only here.
      'attr_ActiveFireCandidate'
    ]) {
      expect(params.get('outFields')).toContain(field);
    }
    expect(params.get('outFields')).not.toContain('attr_DailyAcres');
  });

  test('the legend and the map key leave the generalization to Technical information', async ({ page }) => {
    await stubWildfireFeeds(page);
    await gotoApp(page, '?cluster=wildfire&view=console');
    await waitForLayerSettled(page, 'nifc-fires');

    const legend = page.locator('.legend-section[data-legend="nifc-fires"]');
    // The title proves the section rendered, so the absence check below is not vacuous.
    await expect(legend).toContainText('Mapped fire perimeters');
    await expect(legend).not.toContainText('0.0005 degree');

    await page.locator('#map-key-details-toggle').click();
    const key = page.locator('#map-key [data-nifc-perimeter-key]');
    await expect(key).toBeVisible();
    await expect(key.locator('.map-key-item')).toHaveCount(3);
    // Small print goes in Technical information, never the key
    // (tests/terrain-coverage.test.mjs holds the Technical information paragraph).
    await expect(key.locator('[data-nifc-generalization]')).toHaveCount(0);
    await expect(key).not.toContainText('0.0005 degree');
  });

  // ---------------------------------------------------------------------
  // Viewport scoping and re-query (DDM-P1-T06). The stub answers BY
  // ENVELOPE (reading the request's `geometry` param) so the Washington
  // default view and a jump to Florida are answered with distinct
  // fixtures, and a test can tell the two requests apart.
  // ---------------------------------------------------------------------
  test.describe('viewport scoping re-queries on a view change (DDM-P1-T06)', () => {
    /** A small axis-aligned polygon at an arbitrary coordinate (unlike wildfire-fixtures.ts's PNW_POLYGON, not PNW-specific). */
    function boxPolygon(west: number, south: number) {
      return {
        type: 'Polygon',
        coordinates: [
          [
            [west, south],
            [west + 0.5, south],
            [west + 0.5, south + 0.4],
            [west, south + 0.4],
            [west, south]
          ]
        ]
      };
    }

    const FLORIDA_STUB = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            attr_IncidentTypeCategory: 'WF',
            poly_IncidentName: 'Synthetic Everglades'
          },
          geometry: boxPolygon(-81.6, 27.6)
        }
      ]
    };

    const EMPTY_COLLECTION = { type: 'FeatureCollection', features: [] };

    function parseEnvelope(url: URL): [number, number, number, number] | null {
      const raw = url.searchParams.get('geometry');
      if (!raw) return null;
      const parts = raw.split(',').map(Number);
      return parts.length === 4 && parts.every((n) => Number.isFinite(n))
        ? (parts as [number, number, number, number])
        : null;
    }

    /** The Florida jump's envelope sits east of the Rockies; the Washington default's does not. */
    function isFarEastEnvelope(envelope: readonly [number, number, number, number] | null): boolean {
      return envelope !== null && envelope[0] > -100;
    }

    /**
     * Route the layer's GeoJSON query by its requested envelope, recording
     * every query URL seen. `delayFarEastMs` stretches only the Florida
     * response so the intervening `loading` state is long enough to poll
     * reliably (case (c) below); `holdFarEast` holds it open indefinitely
     * until the returned `releaseFarEast` is called (the race case below);
     * the Washington response is never delayed or held.
     */
    async function routeNifcByEnvelope(
      page: Page,
      respond: (envelope: [number, number, number, number] | null) => unknown,
      opts: { delayFarEastMs?: number; holdFarEast?: boolean } = {}
    ): Promise<{ queries: string[]; releaseFarEast: () => void }> {
      const queries: string[] = [];
      let releaseFarEast = (): void => undefined;
      const held: Promise<void> = opts.holdFarEast
        ? new Promise((resolve) => {
            releaseFarEast = resolve;
          })
        : Promise.resolve();
      await page.route(
        (url) =>
          url.href.includes('WFIGS_Interagency_Perimeters_Current') &&
          url.pathname.endsWith('/query') &&
          url.searchParams.get('f') === 'geojson',
        async (route) => {
          const url = new URL(route.request().url());
          const envelope = parseEnvelope(url);
          // A place pick also opens that place's briefing, which reads this service for its own fire tile (an
          // attribute-only query, returnGeometry=false; since DR-256 the briefing reads nationally). It is answered
          // at once and not counted: only the layer's perimeter queries are under test. The same holds for the
          // outline POST a place with its own outline adds (a State picked from search carries one): its form
          // body holds returnGeometry, so it is told apart by its method.
          if (route.request().method() === 'POST' || url.searchParams.get('returnGeometry') === 'false') {
            await route.fulfill({
              status: 200,
              contentType: 'application/geo+json',
              body: JSON.stringify(respond(envelope))
            });
            return;
          }
          queries.push(url.toString());
          if (isFarEastEnvelope(envelope)) {
            if (opts.holdFarEast) {
              await held;
            } else if (opts.delayFarEastMs) {
              await new Promise((resolve) => setTimeout(resolve, opts.delayFarEastMs));
            }
          }
          await route.fulfill({
            status: 200,
            contentType: 'application/geo+json',
            body: JSON.stringify(respond(envelope))
          });
        }
      );
      return { queries, releaseFarEast };
    }

    test('the request carries an envelope that contains the viewport, overscanned', async ({
      page
    }) => {
      await stubWildfireFeeds(page);
      const { queries } = await routeNifcByEnvelope(page, () => NIFC_STUB);

      await gotoApp(page, '?cluster=wildfire&view=console');
      await waitForLayerSettled(page, 'nifc-fires');

      expect(queries).toHaveLength(1);
      const params = new URL(queries[0]!).searchParams;
      expect(params.get('where')).toBe('1=1');
      expect(params.get('geometryType')).toBe('esriGeometryEnvelope');
      expect(params.get('inSR')).toBe('4326');
      expect(params.get('spatialRel')).toBe('esriSpatialRelIntersects');
      const raw = params.get('geometry');
      expect(raw).not.toBeNull();
      const envelope = raw!.split(',').map(Number);
      expect(envelope).toHaveLength(4);
      const [west, south, east, north] = envelope as [number, number, number, number];
      expect(west).toBeLessThan(east);
      expect(south).toBeLessThan(north);
      // The default view centers on [-121, 47] at zoom 7 (src/map/init.ts's
      // DEFAULT_CENTER/DEFAULT_ZOOM): a 0.05-degree margin around it is well
      // inside any reasonably sized viewport, so this proves containment
      // without needing the map container's exact rendered pixel size
      // (assert containment, not exact numbers).
      expect(west).toBeLessThan(-121 - 0.05);
      expect(east).toBeGreaterThan(-121 + 0.05);
      expect(south).toBeLessThan(47 - 0.05);
      expect(north).toBeGreaterThan(47 + 0.05);
    });

    test('a pan that stays inside the overscanned envelope issues no second request', async ({
      page
    }) => {
      await stubWildfireFeeds(page);
      const { queries } = await routeNifcByEnvelope(page, () => NIFC_STUB);

      await gotoApp(page, '?cluster=wildfire&view=console');
      await waitForLayerSettled(page, 'nifc-fires');
      expect(queries).toHaveLength(1);

      const mapBox = await page.locator('#map').boundingBox();
      expect(mapBox).not.toBeNull();
      const cx = mapBox!.x + mapBox!.width / 2;
      const cy = mapBox!.y + mapBox!.height / 2;
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx - 40, cy - 25, { steps: 5 });
      await page.mouse.up();
      // Past the 400 ms re-query debounce, with margin for the moveend and
      // any brief inertial settle.
      await page.waitForTimeout(900);

      expect(queries, 'a small pan inside the overscanned envelope reused the cache').toHaveLength(1);
      await expect(layerPill(page, 'nifc-fires')).not.toHaveClass(/no-data/);
    });

    test('a jump far outside the envelope re-queries, reporting loading then live, never no-data in between', async ({
      page
    }) => {
      await stubWildfireFeeds(page);
      const { queries } = await routeNifcByEnvelope(
        page,
        (envelope) => (isFarEastEnvelope(envelope) ? FLORIDA_STUB : NIFC_STUB),
        { delayFarEastMs: 500 }
      );

      await gotoApp(page, '?region=washington_state&cluster=wildfire&view=console');
      await waitForLayerSettled(page, 'nifc-fires');
      expect(queries).toHaveLength(1);

      // The shared, real "select a place" search (search-fit.spec.ts's same
      // flow): a genuine camera fit to Florida's bounds, thousands of
      // kilometers outside the Washington default's overscanned envelope,
      // not a test-only hook (the dev-only __ddmMap handle is absent from
      // the production build this suite runs against).
      await page.locator('#catalog-search [data-ddm-search]').fill('florida');
      await page
        .locator('#catalog-search [data-search-group="place"] [data-search-kind="place"]', {
          hasText: 'Florida'
        })
        .first()
        .click();

      // Sample the pill for a fixed window covering the camera fit's own
      // animation, the moveend debounce, and the Florida response's
      // deliberate delay (all sit before the second request lands): it must
      // read loading at some point and never the empty-view text, before it
      // settles live.
      const seenClasses = new Set<string>();
      const sampleUntil = Date.now() + 5_000;
      while (Date.now() < sampleUntil) {
        const cls = (await layerPill(page, 'nifc-fires').getAttribute('class')) ?? '';
        for (const token of cls.split(/\s+/)) seenClasses.add(token);
        await page.waitForTimeout(50);
      }

      expect(queries, 'the far jump issued exactly one more request').toHaveLength(2);
      expect(seenClasses.has('loading'), 'the pill visited loading during the re-query').toBe(true);
      expect(seenClasses.has('no-data'), 'the pill never fell back to no-data during the re-query').toBe(
        false
      );
      await waitForLayerSettled(page, 'nifc-fires');
      await expect(layerPill(page, 'nifc-fires')).toHaveClass(/ready/);
    });

    test('a covering response with zero features reads no-data honestly', async ({ page }) => {
      await stubWildfireFeeds(page);
      const { queries } = await routeNifcByEnvelope(page, () => EMPTY_COLLECTION);

      await gotoApp(page, '?cluster=wildfire&view=console');
      await waitForLayerSettled(page, 'nifc-fires');

      expect(queries).toHaveLength(1);
      await expect(layerPill(page, 'nifc-fires')).toHaveClass(/no-data/);
    });

    // The 'washington_state' region's declared bounds (src/config/regions.ts:58:
    // `[[45.5435, -124.7630], [49.0024, -116.9159]]`, the SAME box the
    // brief's scout used); its geographic center is where `map.fitBounds`
    // centers the camera on both the initial boot (`region=washington_state`)
    // and a later re-choice of it in the region dropdown, regardless of viewport size or padding. A fixture centered exactly
    // there sits under the map's center pixel after either fit, so a click
    // at that pixel identifies WHICH collection is currently on the map
    // without needing the map container's exact rendered size.
    const WA_REGION_CENTER: readonly [number, number] = [
      (-124.763 + -116.9159) / 2,
      (45.5435 + 49.0024) / 2
    ];

    function centeredBoxPolygon(
      [cx, cy]: readonly [number, number],
      halfWidth = 0.25,
      halfHeight = 0.2
    ) {
      return {
        type: 'Polygon',
        coordinates: [
          [
            [cx - halfWidth, cy - halfHeight],
            [cx + halfWidth, cy - halfHeight],
            [cx + halfWidth, cy + halfHeight],
            [cx - halfWidth, cy + halfHeight],
            [cx - halfWidth, cy - halfHeight]
          ]
        ]
      };
    }

    const WA_CENTERED_STUB = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            attr_IncidentTypeCategory: 'WF',
            poly_IncidentName: 'Synthetic Center Fire'
          },
          geometry: centeredBoxPolygon(WA_REGION_CENTER)
        }
      ]
    };

    /** Click the exact center of `#map` and read the opened popup's title. */
    async function popupTitleAtMapCenter(page: Page): Promise<string> {
      const mapBox = await page.locator('#map').boundingBox();
      if (!mapBox) throw new Error('map container has no box');
      const title = page
        .locator('[data-popup-frame][data-popup-product="nifc-fires"] .popup-title')
        .first();
      // found-105: a click that lands before the settled perimeter fill is
      // queryable falls through to the state fill and opens the state popup, and
      // a loaded runner can stretch that window. Retry the click until the NIFC
      // popup title shows, as
      // text-registration's `openPlaceResponse` does. Only the wait changed:
      // what the title reads is still asserted by the callers.
      await expect(async () => {
        await page.mouse.click(mapBox.x + mapBox.width / 2, mapBox.y + mapBox.height / 2);
        await expect(title).toBeVisible({ timeout: 1500 });
      }).toPass({ timeout: 20_000 });
      return ((await title.textContent()) ?? '').trim();
    }

    /**
     * The race the director's review found (2026-09-12): the OLD
     * `fetchAndApply` checked the cache BEFORE aborting the in-flight
     * controller and bumping `requestSeq`. A far jump starts B's fetch; a
     * pan back inside the still-cached A envelope, while B is still in
     * flight, was served from cache WITHOUT invalidating B's request
     * identity (aiannh.ts:427-436 does the abort and `++requestSeq` FIRST,
     * before its own cache lookup, for exactly this reason: "an older
     * network response must never land over a newer cached view"). B's
     * late response then passed the unchanged `token !== requestSeq` check
     * and painted Florida's data and status over the Washington view, and
     * replaced `cache`/`lastLoaded` with Florida's.
     *
     * The popup click at the map's center (not a status word or a count) is
     * the proof: it names WHICH collection is actually on the map at the
     * Washington camera position. If Florida's response had landed there
     * instead, the same click would open no popup at all (Florida's one
     * feature sits nowhere near Washington) or, worse, a stale Florida
     * feature note; either way it would not read "Synthetic Center Fire".
     */
    test('a pan back inside the still-cached envelope during an in-flight far jump keeps that view, not the far jump’s', async ({
      page
    }) => {
      await stubWildfireFeeds(page);
      const { queries, releaseFarEast } = await routeNifcByEnvelope(
        page,
        (envelope) => (isFarEastEnvelope(envelope) ? FLORIDA_STUB : WA_CENTERED_STUB),
        { holdFarEast: true }
      );

      await gotoApp(page, '?region=washington_state&cluster=wildfire&view=console');
      await waitForLayerSettled(page, 'nifc-fires');
      expect(queries, 'the initial Washington-view request').toHaveLength(1);
      expect(await popupTitleAtMapCenter(page)).toBe('Synthetic Center Fire');

      // Jump far (Florida): starts B's fetch, held open by the route above.
      await page.locator('#catalog-search [data-ddm-search]').fill('florida');
      await page
        .locator('#catalog-search [data-search-group="place"] [data-search-kind="place"]', {
          hasText: 'Florida'
        })
        .first()
        .click();

      // Wait until B's request genuinely lands (it stays unanswered).
      await expect
        .poll(() => queries.length, { message: 'the far jump never issued its request' })
        .toBe(2);

      // Pan back inside A's envelope BEFORE B resolves: the real region
      // dropdown, re-choosing Washington State (it stayed on Washington
      // State through the search selection above), which re-fits the camera
      // to the Washington region -- inside A's cached envelope, not a
      // test-only camera hook. Reset no longer serves: it goes to the
      // default view, outside A's envelope.
      await regionSelect(page).selectOption('region:washington_state');

      // The re-choice's re-query must resolve from A's cache with no third
      // request: give its fitBounds settle and the 400 ms debounce room,
      // then check before touching B at all.
      await page.waitForTimeout(1_500);
      expect(queries, 'the pan back inside the cache issued no third request').toHaveLength(2);
      await expect(layerPill(page, 'nifc-fires')).toHaveClass(/ready/);
      expect(await popupTitleAtMapCenter(page)).toBe('Synthetic Center Fire');

      // Release B's held response now that A's view is showing again.
      releaseFarEast();
      // A fixed wait proves only that B's response, once it is allowed to
      // resolve, does not paint over A within this window; it cannot prove
      // no future event ever could, which is what the request-count and
      // the popup-identity assertions right after are for (they hold
      // regardless of how long this wait is).
      await page.waitForTimeout(1_000);

      expect(queries, 'releasing B answers the SAME already-recorded request, never a new one').toHaveLength(2);
      await expect(layerPill(page, 'nifc-fires')).toHaveClass(/ready/);
      expect(await popupTitleAtMapCenter(page)).toBe('Synthetic Center Fire');
    });
  });
});

// ---------------------------------------------------------------------------
// DDM-P14-T07: the briefing and the minimap serve their fire counts from the
// perimeters layer's already-loaded collection when it covers the place or
// framing in question, issuing no second WFIGS request; the network (or
// count-only POST) read stays exactly as before when it does not.
// ---------------------------------------------------------------------------

/** The MINIMAP's declared count filter's predicate, restated here rather
 * than imported, so this spec's expectation is computed independently of
 * `MINIMAP_ACTIVE_WILDFIRE_FILTER.matches` in
 * src/config/wildfire-presentation.ts. NOT the briefing's rule (case (a)
 * below uses `briefingIncidentTypes` instead): the director's review of
 * this task's first draft found the two consumers do not share one filter. */
function matchesMinimapActiveFilter(properties: Record<string, unknown>): boolean {
  const code = String(properties['attr_IncidentTypeCategory'] ?? '').trim().toUpperCase();
  return Number(properties['attr_ActiveFireCandidate']) === 1 && (code === 'WF' || code === 'CX');
}

/** Walk a GeoJSON Polygon/MultiPolygon's coordinates into a
 * `[west, south, east, north]` bbox. */
function coordinatesBbox(geometry: { coordinates: unknown }): [number, number, number, number] {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  const visit = (node: unknown): void => {
    if (!Array.isArray(node)) return;
    if (typeof node[0] === 'number' && typeof node[1] === 'number') {
      const [lng, lat] = node as [number, number];
      if (lng < west) west = lng;
      if (lng > east) east = lng;
      if (lat < south) south = lat;
      if (lat > north) north = lat;
      return;
    }
    for (const child of node) visit(child);
  };
  visit(geometry.coordinates);
  return [west, south, east, north];
}

function bboxesOverlap(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number]
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

/** Even-odd point-in-polygon over every ring of a Polygon's coordinates (a
 * hole flips the answer back to outside). Written here, independent of the
 * product's `src/util/point-in-polygon.ts`. */
function pointInRings(lng: number, lat: number, rings: ReadonlyArray<ReadonlyArray<readonly number[]>>): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      const [xi, yi] = ring[i] as [number, number];
      const [xj, yj] = ring[j] as [number, number];
      if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/**
 * Whether a fixture Polygon meets the place rectangle, decided without the
 * product's overlap code (repair round 1: the helper must not ask the code it
 * checks). True when a vertex of the polygon lies in the rectangle, or the
 * rectangle's centre lies on the polygon's ground. That is exact for this
 * file's fixtures (axis-aligned squares wholly inside or outside a state
 * rectangle, and a ring whose hole holds the rectangle); it is NOT a general
 * overlap test (two shapes crossing like a plus sign would read false), so
 * the case below also pins the expected set as literals.
 */
function fixtureMeetsRectangle(
  geometry: { readonly coordinates: unknown },
  bbox: readonly [number, number, number, number]
): boolean {
  const rings = geometry.coordinates as ReadonlyArray<ReadonlyArray<readonly number[]>>;
  const [west, south, east, north] = bbox;
  const vertexInside = rings.some((ring) =>
    ring.some(([lng, lat]) => lng! >= west && lng! <= east && lat! >= south && lat! <= north)
  );
  return vertexInside || pointInRings((west + east) / 2, (south + north) / 2, rings);
}

/**
 * The BRIEFING's own counting rule (director's fix, C3 report): every
 * mapped incident whose geometry intersects the place bbox, wildfire,
 * Prescribed fire, or unclassified alike (no active-only filter),
 * deduplicated by `attr_UniqueFireIdentifier`, restated here rather than
 * imported so this spec's expectation is computed independently of
 * `src/impact/sources.ts`'s `nifcClaimFromLoadedCollection`. Mirrors that
 * function's own dedupe rule: a feature with no usable identifier is never
 * deduped against another (kept individually), matching
 * `mergeByStableIdentifier` in `src/util/bbox.ts`.
 *
 * S30D P3-TRUTH: "intersects" means the GEOMETRY meets the rectangle (what
 * the network path's `esriSpatialRelIntersects` envelope query answers), so
 * after the cheap bounding-box rejection the expectation also asks an
 * independent fixture-geometry check (`fixtureMeetsRectangle` above, not the
 * product's overlap code). Before this, the helper restated the
 * bounding-box predicate the product used, so it could not catch a
 * perimeter whose box met the place while its ground did not.
 */
function briefingIncidentTypes(
  features: ReadonlyArray<{
    readonly properties: Record<string, unknown>;
    readonly geometry: { readonly coordinates: unknown };
  }>,
  bbox: readonly [number, number, number, number]
): unknown[] {
  const seen = new Set<string | number>();
  const types: unknown[] = [];
  for (const feature of features) {
    if (!bboxesOverlap(coordinatesBbox(feature.geometry), bbox)) continue;
    if (!fixtureMeetsRectangle(feature.geometry, bbox)) continue;
    const id = feature.properties['attr_UniqueFireIdentifier'];
    if (typeof id === 'string' || typeof id === 'number') {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    types.push(feature.properties['attr_IncidentTypeCategory']);
  }
  return types;
}

/** Washington's declared camera bounds (src/config/regions.ts), in MapLibre
 * `[west, south, east, north]` order: within a few hundredths of a degree of
 * the real state-boundary walk `openStateBriefing` performs (verified
 * against public/data/us-states.geojson), comfortable margin for both
 * NIFC_STUB features below (one sits entirely south of it, the other well
 * inside it). */
const WASHINGTON_BRIEFING_BBOX = leafletBoundsToMapLibre(REGIONS.washington_state.bounds);

/** Every live briefing lane besides NIFC and the four hosts `gotoApp`
 * already stubs unconditionally (SPC Day 1-8, CPC seasonal temperature, the
 * recent satellite, and the boundary/minimap-analysis fixtures): USDM, NWS
 * active alerts, and the Worker resource proxy (waterSupply and friends).
 * Matches `tests/briefing-matrix.spec.ts`'s own `stubBaselineBriefingHosts`,
 * restated rather than imported (that helper is private to that file). */
async function stubOtherBriefingLanes(page: Page): Promise<void> {
  // The weekly map's briefing reads get gotoApp's default empty collection (tests/usdm-fixtures.ts).
  await page.route('https://api.weather.gov/alerts/active?*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ features: [] })
    })
  );
  await page.route('**/proxy?*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
  );
}

/** The briefing's current-fire cell (DDM-P14-T05's `product` field, and
 * DDM-P14-T07's subject): lane 'nifc' places at hazard 'fire', horizon
 * 'current' only (src/impact/matrix.ts). */
function currentFireCell(page: Page): ReturnType<Page['locator']> {
  return page.locator('.impact-hazard[data-horizon="current"][data-hazard="fire"]');
}

async function answerNifcPost<T extends { geometry: Polygon }>(
  route: Route,
  form: URLSearchParams,
  features: readonly T[]
): Promise<void> {
  if (form.get('returnCountOnly') === 'true') return route.fulfill({ json: { count: 0 } });
  const matches = matchingNifcPostFeatures(form, features);
  if (!matches) return route.fallback();
  const records = form.get('returnGeometry') === 'true' ? matches : matches.map((feature) => ({ ...feature, geometry: null }));
  await route.fulfill({ json: { type: 'FeatureCollection', features: records } });
}

test.describe('DDM-P14-T07: NIFC briefing and minimap query scope', () => {
  test('(a) a named-area briefing reads its envelope and outline even with a ready layer', async ({
    page
  }) => {
    await stubWildfireFeeds(page);
    await stubOtherBriefingLanes(page);
    // Case-local: NIFC_STUB plus one Prescribed-fire, inactive-candidate
    // feature well inside Washington, so this case proves the briefing
    // counts the WIDER set (director's fix, C3 report) rather than only
    // the minimap's active-WF/CX-only rows. NIFC_STUB itself is untouched
    // (it is shared by other specs, including this file's own cases (c)
    // and (d) and tests/fire3d-mode.spec.ts).
    const CASE_A_STUB = {
      type: 'FeatureCollection',
      features: [
        ...NIFC_STUB.features,
        {
          type: 'Feature',
          properties: {
            attr_IncidentTypeCategory: 'RX',
            attr_ActiveFireCandidate: 0,
            poly_IncidentName: 'Synthetic Prescribed Unit'
          },
          geometry: PNW_POLYGON(-119.5, 46.3)
        },
        // S30D P3-TRUTH: a ring perimeter whose HOLE holds the whole of
        // Washington's briefing rectangle ([-124.76, 45.54] to [-116.92,
        // 49.00], with more than half a degree to spare on every side). Its
        // bounding box contains the place, its ground touches none of it, so
        // the briefing must not count it (the real overlap gives zero).
        {
          type: 'Feature',
          properties: {
            attr_UniqueFireIdentifier: 'P3TRUTH-RING',
            attr_IncidentTypeCategory: 'WF',
            attr_ActiveFireCandidate: 1,
            poly_IncidentName: 'Synthetic Ring Around Washington'
          },
          geometry: {
            type: 'Polygon' as const,
            coordinates: [
              [
                [-127, 43],
                [-114, 43],
                [-114, 51.5],
                [-127, 51.5],
                [-127, 43]
              ],
              [
                [-126, 44.5],
                [-126, 50.5],
                [-115.5, 50.5],
                [-115.5, 44.5],
                [-126, 44.5]
              ]
            ]
          }
        }
      ]
    };
    const viewportQueries: string[] = [];
    const briefingQueries: URLSearchParams[] = [];
    const outlineQueries: URLSearchParams[] = [];
    await page.route(
      (url) =>
        url.href.includes('WFIGS_Interagency_Perimeters_Current') && url.pathname.endsWith('/query'),
      async (route) => {
        const request = route.request();
        if (request.method() === 'POST') {
          const form = new URLSearchParams(request.postData() ?? '');
          if (form.get('returnGeometry') === 'false') outlineQueries.push(form);
          return answerNifcPost(route, form, CASE_A_STUB.features);
        }
        const params = new URL(request.url()).searchParams;
        if (params.get('returnGeometry') === 'false') {
          briefingQueries.push(params);
          const rectangle = params.get('geometry')!.split(',').map(Number) as [number, number, number, number];
          const matches = CASE_A_STUB.features.filter((feature) => fixtureMeetsRectangle(feature.geometry, rectangle));
          return route.fulfill({ json: { type: 'FeatureCollection', features: matches.map((feature) => ({ ...feature, geometry: null })) } });
        }
        viewportQueries.push(request.url());
        await route.fulfill({
          status: 200,
          contentType: 'application/geo+json',
          body: JSON.stringify(CASE_A_STUB)
        });
      }
    );

    await gotoApp(page, '?region=washington_state&view=brief&layers=nifc-fires,places');
    await waitForLayerSettled(page, 'nifc-fires');
    expect(viewportQueries, "the layer's own boot query").toHaveLength(1);
    expect(briefingQueries).toHaveLength(0);
    expect(outlineQueries).toHaveLength(0);

    // The default region is Washington (src/config/regions.ts's
    // DEFAULT_REGION); the region-briefing trigger opens its anchored state
    // briefing (the same panel a map click builds), live, well after the
    // layer above has already settled to `ready`.
    await page.locator('#region-briefing-btn').click();

    const expectedTypes = briefingIncidentTypes(CASE_A_STUB.features, WASHINGTON_BRIEFING_BBOX);
    expect(expectedTypes.length, 'setup: at least two stub features must fall inside Washington').toBeGreaterThan(1);
    // The wider rule's proof: a Prescribed-fire, inactive record is in the
    // expected set (it would not be under the minimap's active-only filter).
    expect(expectedTypes).toContain('RX');
    // S30D P3-TRUTH setup guard: the ring's bounding box DOES meet the
    // place's (so a box-only rule would count it), while the expectation,
    // computed from the real overlap, leaves it out.
    const ring = CASE_A_STUB.features.at(-1)!;
    expect(ring.properties.poly_IncidentName).toBe('Synthetic Ring Around Washington');
    expect(bboxesOverlap(coordinatesBbox(ring.geometry), WASHINGTON_BRIEFING_BBOX)).toBe(true);
    expect(expectedTypes).toHaveLength(
      CASE_A_STUB.features.filter((feature) =>
        bboxesOverlap(coordinatesBbox(feature.geometry), WASHINGTON_BRIEFING_BBOX)
      ).length - 1
    );
    // The expected set as literals (repair round 1), so the expectation does
    // not rest on any geometry code at all: Synthetic Butte (WF) and the
    // Prescribed unit (RX) lie inside Washington; Synthetic Ridge lies south
    // of it; the ring's hole holds it.
    expect(expectedTypes).toEqual(['WF', 'RX']);
    // A state briefing carries the state's own outline (M-113): the wildfire inside Washington meets it, the
    // Prescribed unit is not a wildfire, and the ring's hole holds the whole state. So one wildfire is on the place.
    const expectedText = buildNifcAreaPerimeterClaim(expectedTypes, { onPlace: 1 });

    const claim = currentFireCell(page).locator('.impact-claim').first();
    await expect(claim).toContainText(expectedText);

    expect(viewportQueries).toHaveLength(1);
    expect(briefingQueries).toHaveLength(1);
    expect(briefingQueries[0]?.get('geometryType')).toBe('esriGeometryEnvelope');
    expect(outlineQueries).toHaveLength(1);
    expect(outlineQueries[0]?.get('geometryType')).toBe('esriGeometryPolygon');
  });

  test('(b) a covered minimap framing reads the collection: no count-only POST for it, its count matches the declared filter', async ({
    page
  }) => {
    await stubWildfireFeeds(page);
    const hawaiiGeometry = buildMinimapWildfireQueryBody('hawaii').get('geometry');
    const HAWAII_STUB = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            attr_IncidentTypeCategory: 'WF',
            attr_ActiveFireCandidate: 1,
            poly_IncidentName: 'Synthetic Oahu Ridge'
          },
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [-157.95, 21.3],
                [-157.85, 21.3],
                [-157.85, 21.4],
                [-157.95, 21.4],
                [-157.95, 21.3]
              ]
            ]
          }
        }
      ]
    };

    const geojsonQueries: string[] = [];
    const countGeometries: string[] = [];
    let holdRefresh = false;
    let releaseRefresh = (): void => undefined;
    const refreshHeld = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    await page.route(
      (url) =>
        url.href.includes('WFIGS_Interagency_Perimeters_Current') && url.pathname.endsWith('/query'),
      async (route) => {
        const request = route.request();
        if (request.method() === 'POST') {
          const body = new URLSearchParams(request.postData() ?? '');
          if (body.get('returnCountOnly') !== 'true') return route.fallback();
          countGeometries.push(body.get('geometry') ?? '');
          if (holdRefresh) await refreshHeld;
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ count: 0 })
          });
        }
        geojsonQueries.push(request.url());
        await route.fulfill({
          status: 200,
          contentType: 'application/geo+json',
          body: JSON.stringify(HAWAII_STUB)
        });
      }
    );

    // A framing small enough (the Hawaiian Islands) for a real camera's
    // overscanned query envelope to cover it whole, unlike the other eight
    // multi-state FRAMING_KEYS (design clause 3's coverage is real but rare
    // at ordinary viewport sizes): `region=hawaii` fits the SAME bounds
    // src/config/framings.ts records for the 'hawaii' framing
    // (tests/s1-substrate.spec.ts pins the two equal). `cluster=wildfire`
    // (not `layers=`) is required for the minimap's own wildfire metric and
    // its retained fetch to run at all: src/ui/island/minimap.tsx gates
    // `showWildfireMetric`/`retainMinimapWildfire` on
    // `metricContext === 'wildfire'`, and `layers=` outranks `cluster=` to
    // 'drought' (src/state/url.ts's `parseShellParams`).
    await gotoApp(page, '?view=brief&cluster=wildfire&region=hawaii');
    await waitForLayerSettled(page, 'nifc-fires');
    const minimap = page.locator('.shell-minimap-map .shell-minimap-canvas');
    await expect(minimap).toHaveAttribute('data-wildfire-status', 'live-partial');
    expect(geojsonQueries, "the layer's own boot query, fit to the Hawaii camera").toHaveLength(1);

    // The minimap's first mount races the layer's own boot activation (both
    // start at page load; the minimap's retained fetch does not wait on
    // ANY layer status), so its initial nine queries can land before the
    // layer settles to `ready` and are not this case's subject. A live
    // view toggle to Console and back to Brief unmounts then remounts
    // `retainMinimapWildfire` (src/ui/island/minimap.tsx: its effect skips
    // `viewMode === 'console'`), which is "a minimap refresh" (the
    // acceptance sentence's phrase) driven well after `waitForLayerSettled`
    // above, with the layer unambiguously `ready`: a view switch changes no
    // layer. found-136: this was a cluster toggle (Drought, then Wildfire),
    // and that re-queues the layer itself (Wildfire off, then on again, so
    // its status is `loading` while the collection is read once more). Whether
    // the minimap's remount saw `ready` or `loading` was therefore a race; on
    // `loading` the Hawaii framing correctly took its count-only POST, which
    // this case stubs as `{ count: 0 }`, and read below-threshold.
    await page.locator('.view-switch [data-view="console"]').click();
    await expect(page.locator('.view-switch [data-view="console"]')).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    countGeometries.length = 0;
    holdRefresh = true;
    try {
      await page.locator('.view-switch [data-view="brief"]').click();
      await expect(layerPill(page, 'nifc-fires')).toHaveClass(/\bready\b/);
      // found-156: stale attributes survive until the view effect reruns.
      // A newly held count read and loading snapshot prove this refresh ran;
      // the initial mount's requests all finished before the Console click.
      await expect.poll(() => countGeometries.length).toBeGreaterThan(0);
      await expect(minimap).toHaveAttribute('data-wildfire-status', 'loading');
    } finally {
      holdRefresh = false;
      releaseRefresh();
    }
    await expect(minimap).toHaveAttribute('data-wildfire-status', 'live-partial');

    const expectedCount = HAWAII_STUB.features.filter((feature) =>
      matchesMinimapActiveFilter(feature.properties)
    ).length;
    expect(expectedCount, 'setup: the Hawaii stub must carry a countable feature').toBeGreaterThan(0);

    const hawaiiFraming = page.locator('.shell-minimap-map [data-framing="hawaii"]');
    await expect(hawaiiFraming).toHaveAttribute('data-wildfire-condition', 'mapped-wildfire');
    await expect(hawaiiFraming).toHaveAttribute('data-nifc-perimeter-count', String(expectedCount));

    expect(
      countGeometries.includes(hawaiiGeometry ?? '__unreachable__'),
      'the covered Hawaii framing never sent its own count-only POST on the refresh'
    ).toBe(false);
  });

  test('(c) with the layer off, the briefing aborts its envelope and outline reads when the panel closes', async ({
    page
  }) => {
    await stubOtherBriefingLanes(page);
    const geojsonQueries: string[] = [];
    const outlineQueries: URLSearchParams[] = [];
    let releaseHeld = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    await page.route(
      (url) =>
        url.href.includes('WFIGS_Interagency_Perimeters_Current') && url.pathname.endsWith('/query'),
      async (route) => {
        // The bounded box read is the GET. A place with its own outline also posts that outline once (M-113):
        // held and answered like the box read, counted apart.
        const request = route.request();
        if (request.method() === 'POST') {
          const form = new URLSearchParams(request.postData() ?? '');
          if (form.get('returnGeometry') !== 'false') return route.fallback();
          outlineQueries.push(form);
        } else if (new URL(request.url()).searchParams.get('returnGeometry') === 'false') {
          geojsonQueries.push(request.url());
        } else return route.fallback();
        await held;
        await route.fulfill({
          status: 200,
          contentType: 'application/geo+json',
          body: JSON.stringify({ type: 'FeatureCollection', features: [] })
        });
      }
    );
    const failures: string[] = [];
    page.on('requestfailed', (request) => {
      if (!request.url().includes('WFIGS_Interagency_Perimeters_Current')) return;
      const params = request.method() === 'POST'
        ? new URLSearchParams(request.postData() ?? '') : new URL(request.url()).searchParams;
      if (params.get('returnGeometry') === 'false') failures.push(request.url());
    });

    // `layers=places` only: the perimeters layer is never activated, so
    // `registry.getStatus('nifc-fires')` reads `undefined` and the
    // briefing's collection-read guard never fires (design clause 2's
    // "layer off" arm).
    await gotoApp(page, '?region=washington_state&view=brief&layers=places');
    await page.locator('#region-briefing-btn').click();

    await expect.poll(() => geojsonQueries.length).toBe(1);
    await expect.poll(() => outlineQueries.length).toBe(1);
    expect(outlineQueries[0]?.get('geometryType')).toBe('esriGeometryPolygon');
    const params = new URL(geojsonQueries[0]!).searchParams;
    expect(params.get('resultRecordCount')).toBe(String(NIFC_AREA_QUERY_RECORD_CAP));
    expect(params.get('f')).toBe('geojson');
    const [west, south, east, north] = (params.get('geometry') ?? '').split(',').map(Number);
    expect(west).toBeLessThan(east);
    expect(south).toBeLessThan(north);
    // Contained by Washington's declared bounds with slack for the
    // service's own coordinate rounding (round4 in src/impact/sources.ts).
    expect(west).toBeGreaterThanOrEqual(WASHINGTON_BRIEFING_BBOX[0] - 0.01);
    expect(east).toBeLessThanOrEqual(WASHINGTON_BRIEFING_BBOX[2] + 0.01);

    await page.locator('.impact-panel-close').click();
    await expect.poll(() => failures.length).toBe(2);

    releaseHeld();
  });

  test('(d) a place OUTSIDE the loaded envelope, layer ON, still issues its own bounded read (never the collection as zero)', async ({
    page
  }) => {
    await stubWildfireFeeds(page);
    await stubOtherBriefingLanes(page);
    // The selected region extends beyond the zoomed-in viewport and has
    // the twelve-cell horizon matrix this case reads.
    const VIEWPORT_STUB = {
      type: 'FeatureCollection',
      features: [NIFC_STUB.features[0]!]
    };
    const OREGON_BRIEFING_STUB = {
      type: 'FeatureCollection',
      features: [
        ...VIEWPORT_STUB.features,
        {
          type: 'Feature',
          properties: {
            attr_UniqueFireIdentifier: 'OR-1',
            attr_IncidentName: 'Synthetic Deschutes',
            attr_IncidentTypeCategory: 'WF'
          },
          geometry: PNW_POLYGON(-121.9, 43.6)
        }
      ]
    };
    const viewportQueries: string[] = [];
    const briefingQueries: string[] = [];
    const outlineQueries: URLSearchParams[] = [];
    await page.route(
      (url) =>
        url.href.includes('WFIGS_Interagency_Perimeters_Current') && url.pathname.endsWith('/query'),
      async (route) => {
        const request = route.request();
        if (request.method() === 'POST') {
          const form = new URLSearchParams(request.postData() ?? '');
          if (form.get('returnGeometry') === 'false') outlineQueries.push(form);
          return answerNifcPost(route, form, OREGON_BRIEFING_STUB.features);
        }
        const requestUrl = new URL(request.url());
        if (requestUrl.searchParams.get('resultRecordCount') !== null) {
          // The briefing's own bounded read.
          briefingQueries.push(request.url());
          await route.fulfill({
            status: 200,
            contentType: 'application/geo+json',
            body: JSON.stringify(OREGON_BRIEFING_STUB)
          });
          return;
        }
        // A populated viewport collection, separate from the briefing answer.
        viewportQueries.push(request.url());
        await route.fulfill({
          status: 200,
          contentType: 'application/geo+json',
          body: JSON.stringify(VIEWPORT_STUB)
        });
      }
    );

    // Enable the viewport layer only after zooming inside Central Oregon.
    // Its desktop door briefs the entire region without moving the camera.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await gotoApp(page, '?region=central_oregon&view=console&layers=places');
    await page.locator('#map canvas.maplibregl-canvas').focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press('Equal');
    await layerCheckbox(page, 'nifc-fires').check();
    await expect(layerPill(page, 'nifc-fires')).toHaveClass(/\bready\b/);
    expect(viewportQueries, 'one populated viewport read before opening the briefing').toHaveLength(1);
    expect(VIEWPORT_STUB.features).toHaveLength(1);
    const viewportEnvelope = (new URL(viewportQueries[0]!).searchParams.get('geometry') ?? '').split(',').map(Number);
    expect(viewportEnvelope).toHaveLength(4);
    expect(viewportEnvelope.every(Number.isFinite)).toBe(true);
    const [west, south, east, north] = viewportEnvelope as [number, number, number, number];
    expect(west).toBeLessThan(east);
    expect(south).toBeLessThan(north);
    expect(bboxesOverlap(coordinatesBbox(VIEWPORT_STUB.features[0]!.geometry), [west, south, east, north])).toBe(true);
    expect(bboxesOverlap(coordinatesBbox(OREGON_BRIEFING_STUB.features[1]!.geometry), [west, south, east, north])).toBe(false);
    await page.locator('#region-briefing-btn').click();
    await expect(page.locator('#impact-panel-title')).toHaveText('Central Oregon');

    const expectedText = buildNifcAreaPerimeterClaim(
      OREGON_BRIEFING_STUB.features.map((feature) => feature.properties.attr_IncidentTypeCategory),
      { onPlace: 2 }
    );
    const claim = currentFireCell(page).locator('.impact-claim').first();
    await expect(claim).toContainText(expectedText);

    expect(
      briefingQueries,
      'a place outside the loaded envelope issues its own bounded read, never a false zero from the collection'
    ).toHaveLength(1);
    expect(outlineQueries).toHaveLength(1);
    expect(outlineQueries[0]?.get('geometryType')).toBe('esriGeometryPolygon');
    const briefingParams = new URL(briefingQueries[0]!).searchParams;
    expect(briefingParams.get('resultRecordCount')).toBe(String(NIFC_AREA_QUERY_RECORD_CAP));
    const selectionEnvelope = (briefingParams.get('geometry') ?? '').split(',').map(Number);
    expect(selectionEnvelope).toHaveLength(4);
    expect(selectionEnvelope.every(Number.isFinite)).toBe(true);
    const [selectionWest, selectionSouth, selectionEast, selectionNorth] = selectionEnvelope as [number, number, number, number];
    expect(selectionWest).toBeLessThan(selectionEast);
    expect(selectionSouth).toBeLessThan(selectionNorth);
    expect(
      selectionWest < west || selectionSouth < south || selectionEast > east || selectionNorth > north,
      'the selected region extends beyond the ready viewport collection'
    ).toBe(true);
    expect(viewportQueries, 'the region door did not replace the loaded viewport collection').toHaveLength(1);
    await expect(layerPill(page, 'nifc-fires')).toHaveClass(/\bready\b/);
  });
});

// ---------------------------------------------------------------------------
// S30D D1 M26a (block 4; register owner-1k, DDM-P11-T04; grouping-contract.md
// 12.1 and interface-chrome-popups-text.md 3.4, "a singleton NIFC perimeter
// renders as kind event with one record block, which names today's unnamed
// Size"). Imported here, beside the case, so the block is an append.
// ---------------------------------------------------------------------------
import {
  NIFC_FIXTURE_NAME,
  NIFC_FIXTURE_UFI,
  NIFC_SIZE_ROWS,
  bootFireLabel,
  clickUntilFireLabelResponse
} from './frame-fixtures-fires-labels';

test.describe('D1 M26a: the NIFC perimeter popup through the frame', () => {
  /**
   * Red on 4c2afb4: the legacy popup prints "Size: 9,108 acres" (the
   * reported attr_IncidentSize, or poly_GISAcres when it is missing) under
   * one label that never says which field it shows, and has no record block.
   */
  test('a NIFC perimeter popup names its size fields in one record block', async ({ page }) => {
    await bootFireLabel(page, 'nifc');
    await clickUntilFireLabelResponse(page, 'nifc');
    const content = page.locator('.maplibregl-popup .maplibregl-popup-content');
    await expect(content.locator('.popup-title')).toHaveText(NIFC_FIXTURE_NAME);
    // No size anywhere under an unnamed "Size" label.
    await expect(content, 'an unnamed Size').not.toContainText(/\bSize:/);

    const frame = content.locator(':scope > [data-popup-frame]');
    await expect(frame).toHaveCount(1);
    await expect(frame).toHaveAttribute('data-popup-kind', 'event');
    const records = frame.locator(':scope > [data-popup-region="body"] > ol.popup-records > li[data-record-key]');
    await expect(records, 'one record block').toHaveCount(1);
    const record = records.first();
    await expect(record).toHaveAttribute('data-record-issuer', 'nifc');
    await expect(record).toHaveAttribute('data-record-key', `nifc:${NIFC_FIXTURE_UFI}`);
    await expect(record.locator('[data-record-slot="issuer"]')).toHaveText('NIFC WFIGS (United States)');
    await expect(record.locator('[data-record-identifier]')).toHaveText(NIFC_FIXTURE_UFI);
    // Every size field named, in its issuer unit first with its conversion; never summed.
    const sizes = record.locator('[data-record-slot="sizes"]');
    await expect(sizes.locator('dt')).toHaveText(NIFC_SIZE_ROWS.map(([label]) => label));
    await expect(sizes.locator('dd')).toHaveText(NIFC_SIZE_ROWS.map(([, text]) => text));
    // The sizes stand only in the record block.
    await expect(frame.getByText(/\bacres\b/)).toHaveCount(NIFC_SIZE_ROWS.length);
    // No status word is printed: the NIFC status wording waits on its
    // ddm-cite verdict (D1.md:429), and the legacy popup printed none.
    await expect(record.locator('[data-record-slot="status"]')).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// BC Wildfire Service beside NIFC (the acceptance of 2026-09-25). What only a
// browser can show: the BC perimeters drawn beside the US ones through the
// view-envelope query, and the one footprint whose popup lists each agency's
// own record. Every request is answered here (BC through `fulfillBcws`).
// ---------------------------------------------------------------------------

/** A square of half-width `half` degrees at the British Columbia region's centre. */
function bcCentreSquare(half: number): { type: 'Polygon'; coordinates: number[][][] } {
  const [[south, west], [north, east]] = REGIONS.british_columbia.bounds;
  const lng = (west + east) / 2;
  const lat = (south + north) / 2;
  return {
    type: 'Polygon',
    coordinates: [[[lng - half, lat - half], [lng + half, lat - half], [lng + half, lat + half], [lng - half, lat + half], [lng - half, lat - half]]]
  };
}

const BC_CENTRE_RECORD = {
  type: 'Feature',
  properties: {
    OBJECTID: 217,
    FIRE_NUMBER: 'V10885',
    FIRE_YEAR: 2026,
    VERSION_NUMBER: 2026092201,
    FIRE_SIZE_HECTARES: 6595.6,
    TRACK_DATE: 1790060400000,
    LOAD_DATE: 1790118047000,
    FIRE_STATUS: 'Under Control',
    FIRE_URL: 'https://wildfiresituation.nrs.gov.bc.ca/incidents?fireYear=2026&incidentNumber=V10885'
  },
  geometry: bcCentreSquare(0.3)
};

test.describe('BC Wildfire Service perimeters beside NIFC', () => {
  test('the Wildfire mode draws the BC perimeters beside the NIFC ones through the view-envelope query, with their own key section', async ({ page }) => {
    const queries: string[] = [];
    await stubWildfireFeeds(page);
    await page.route(
      (url) => isBcwsRequestUrl(url.href),
      async (route) => {
        if (new URL(route.request().url()).searchParams.get('f') === 'geojson') queries.push(route.request().url());
        await fulfillBcws(route, { type: 'FeatureCollection', features: [BC_CENTRE_RECORD] });
      }
    );
    await gotoApp(page, '?region=british_columbia&view=console&cluster=wildfire');
    await waitForLayerSettled(page, 'nifc-fires');
    await waitForLayerSettled(page, 'bcws-fires');
    await expect(layerPill(page, 'bcws-fires')).toHaveText(/live/);
    expect(queries.length, 'one BC perimeters read for the view').toBeGreaterThanOrEqual(1);
    const params = new URL(queries[0]!).searchParams;
    expect(params.get('outFields')).toBe(BCWS_OUT_FIELDS.join(','));
    expect(params.get('geometryType')).toBe('esriGeometryEnvelope');
    expect(params.get('spatialRel')).toBe('esriSpatialRelIntersects');
    const [west, south, east, north] = (params.get('geometry') ?? '').split(',').map(Number);
    // Cut to British Columbia's box, never past it.
    expect(west).toBeGreaterThanOrEqual(-139.5);
    expect(south).toBeGreaterThanOrEqual(48);
    expect(east).toBeLessThanOrEqual(-113.5);
    expect(north).toBeLessThanOrEqual(60);
    await expect(page.locator('[data-bcws-perimeter-key]')).toContainText('BC Wildfire Service current perimeters');
    await expect(page.locator('[data-bcws-perimeter-key]')).toContainText('Out of Control, Being Held or Under Control');
    await expect(page.locator('[data-nifc-perimeter-key]')).toHaveCount(1);
  });

  test('where a BC and a NIFC perimeter overlap, one footprint answers with each agency\'s own record and nothing merged', async ({ page }) => {
    const nifcRecord = {
      type: 'Feature',
      properties: {
        attr_IncidentName: 'Border 2',
        attr_IncidentTypeCategory: 'WF',
        attr_UniqueFireIdentifier: '2026-WANCP-000266',
        attr_IncidentSize: 9108,
        poly_GISAcres: 23856.63,
        attr_FireDiscoveryDateTime: 1784250840000,
        attr_ActiveFireCandidate: 1
      },
      geometry: bcCentreSquare(0.5)
    };
    await stubWildfireFeeds(page);
    await page.route(
      (url) => url.href.includes('WFIGS_Interagency_Perimeters_Current') && new URL(url.href).searchParams.get('f') === 'geojson',
      (route) => route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify({ type: 'FeatureCollection', features: [nifcRecord] }) })
    );
    await page.route(
      (url) => isBcwsRequestUrl(url.href),
      (route) => fulfillBcws(route, { type: 'FeatureCollection', features: [BC_CENTRE_RECORD] })
    );
    await gotoApp(page, '?region=british_columbia&view=console&layers=nifc-fires,bcws-fires');
    await waitForLayerSettled(page, 'nifc-fires');
    await waitForLayerSettled(page, 'bcws-fires');
    const canvas = page.locator('#map canvas.maplibregl-canvas');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('no map canvas');
    const frame = page.locator('.maplibregl-popup .maplibregl-popup-content > [data-popup-frame][data-popup-kind="group"]');
    // The grouping runs in its Worker after both reads; click the centre until the footprint answers.
    await expect(async () => {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await expect(frame).toHaveCount(1, { timeout: 1500 });
    }).toPass({ timeout: 30_000 });
    const records = frame.locator('li[data-record-key]');
    await expect(records).toHaveCount(2);
    const bc = frame.locator('li[data-record-key="bcws:2026-V10885"]');
    await expect(bc.locator('[data-record-identifier]')).toHaveText('Fire Number V10885, Fire Year 2026');
    await expect(bc.locator('[data-record-slot="sizes"] dd')).toHaveText('6,595.6 ha (about 16,298 acres)');
    await expect(bc.locator('[data-record-slot="status"]')).toHaveText('Under Control');
    await expect(bc.locator('[data-record-slot="source"] a')).toHaveAttribute('href', /^https:\/\/wildfiresituation\.nrs\.gov\.bc\.ca\//);
    const us = frame.locator('li[data-record-key="nifc:2026-WANCP-000266"]');
    await expect(us.locator('[data-record-slot="sizes"] dd').first()).toHaveText('9,108 acres (about 3,686 ha)');
    await expect(us.locator('[data-record-slot="status"]')).toHaveCount(0);
    await expect(frame).toContainText('Overlapping agency perimeters counted as one fire area.');
    await expect(frame).toContainText('DDM states no combined name, size or status.');
  });
});
