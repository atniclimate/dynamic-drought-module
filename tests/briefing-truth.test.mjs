import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * S30D P3-TRUTH: the Impact Briefing never states more than its reads
 * established. Three defects, each driven here through the REAL source
 * fetchers in `src/impact/sources.ts` and the REAL cell builder in
 * `src/impact/matrix.ts`, with only `fetch` stubbed (no network decides a
 * result) and, for the loaded-perimeters path, the layer module's one reader
 * replaced (see the load hook below).
 *
 *   1. A partly failed outlook read (one CPC extended-range window, or some
 *      SPC Day 1-8 days) is "live (partial)", never "live": the surviving
 *      claims stay and the cell status is `partial`.
 *   2. A loaded fire perimeter "intersects" a place only when its GEOMETRY
 *      meets the place's query rectangle, not merely its bounding box.
 *   3. A fire-only NWS active-alerts answer is a read for the Heat row too:
 *      the Heat cell carries the existing heat absence sentence and is never
 *      "unavailable".
 *
 * Red on base (a94eee5): cases 1 read `ready`, cases 2 state one perimeter
 * intersecting, case 3 reads `unavailable`.
 */

// The product modules import each other without extensions (`../util/escape`),
// which the bundler resolves and Node's type stripping does not. This hook
// appends `.ts` to a relative, extensionless specifier whose parent is a
// `.ts` module and whose `.ts` target exists (tests/popup-frame.test.mjs, the
// same hook).
//
// The load hook replaces ONE module: `src/layers/nifc-fires.ts`, which the
// briefing reaches only through a dynamic import behind the registry-status
// guard, and which Node cannot strip (a constructor parameter property) nor
// run (MapLibre, the DOM). Its replacement exports the one reader the
// briefing calls, `loadedNifcCollection`, answering whatever collection a
// case has put on `globalThis.__p3truthLoadedNifc`.
//
// Repair round 1: while `globalThis.__p3truthFailOverlap` is set, the
// briefing's dynamic import of `../util/polygon-overlap` resolves to a fresh,
// uniquely queried URL (so no module cache answers it) whose load throws: a
// chunk that failed to load.
//
// Repair round 2: `globalThis.__p3truthLazy` maps a specifier the briefing
// imports lazily ('../util/polygon-overlap', './cpc-extended') to a mode:
// 'fail' (the chunk fails to load), 'hold' (its load stays pending until the
// case releases it, through `globalThis.__p3truthHeld`), or 'defect' (the
// overlap module loads and its function throws a TypeError, a code defect).
// Each import resolves to a fresh URL, so no module cache answers it.
const NIFC_LAYER_MODULE = '/src/layers/nifc-fires.ts';
// The BC layer, replaced the same way: its two readers answer from globals.
const BCWS_LAYER_MODULE = '/src/layers/bcws-fires.ts';
let failedOverlapLoads = 0;
let lazyLoads = 0;
globalThis.__p3truthHeld = [];
const HELD_MODULE =
  'await new Promise((release) => globalThis.__p3truthHeld.push(release));' +
  ' export const geometriesOverlap = () => true;' +
  ' export const loadedNifcCollection = () => globalThis.__p3truthLoadedNifc ?? null;' +
  ' export const readCpcOutlookClaims = async () => ({ claims: [], ok: true });';
const DEFECT_MODULE =
  'export function geometriesOverlap() { throw new TypeError("P3-TRUTH stub: an overlap implementation defect"); }';
registerHooks({
  resolve(specifier, context, nextResolve) {
    const lazy = globalThis.__p3truthLazy?.[specifier];
    if (lazy !== undefined && typeof context.parentURL === 'string') {
      lazyLoads += 1;
      return { url: `p3truth:${lazy}/${lazyLoads}`, shortCircuit: true };
    }
    if (
      globalThis.__p3truthFailOverlap === true &&
      specifier === '../util/polygon-overlap' &&
      typeof context.parentURL === 'string'
    ) {
      failedOverlapLoads += 1;
      return {
        url: new URL(`../util/polygon-overlap.ts?p3truth-fail=${failedOverlapLoads}`, context.parentURL).href,
        shortCircuit: true
      };
    }
    if (
      specifier.startsWith('.') &&
      !/\.[a-z]+$/i.test(specifier) &&
      typeof context.parentURL === 'string' &&
      context.parentURL.endsWith('.ts')
    ) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return nextResolve(`${specifier}.ts`, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.includes('p3truth-fail=') || url.startsWith('p3truth:fail/')) {
      throw new Error('P3-TRUTH stub: the polygon-overlap chunk failed to load');
    }
    if (url.startsWith('p3truth:hold/')) {
      return { format: 'module', shortCircuit: true, source: HELD_MODULE };
    }
    if (url.startsWith('p3truth:defect/')) {
      return { format: 'module', shortCircuit: true, source: DEFECT_MODULE };
    }
    if (url.endsWith(NIFC_LAYER_MODULE)) {
      return {
        format: 'module',
        shortCircuit: true,
        source:
          'export function loadedNifcCollection() { return globalThis.__p3truthLoadedNifc ?? null; }'
      };
    }
    if (url.endsWith(BCWS_LAYER_MODULE)) {
      return {
        format: 'module',
        shortCircuit: true,
        source:
          'export function loadedBcwsCollection() { return globalThis.__p3truthLoadedBcws ?? null; }' +
          ' export function fireAreas() { return globalThis.__p3truthFireAreas ?? { areaOf: new Map() }; }'
      };
    }
    return nextLoad(url, context);
  }
});

const sources = await import('../src/impact/sources.ts');
const { fetchAwdbDailySeries, toStationValue } = await import('../src/util/awdb.ts');
const matrix = await import('../src/impact/matrix.ts');
const { registry } = await import('../src/state/registry.ts');
const { clearNwsResponseCache } = await import('../src/impact/nws-point.ts');
const { buildNifcAreaPerimeterClaim } = await import('../src/config/wildfire-presentation.ts');

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/** Run `body` with `fetch` answered by `answer(url)`; restore afterwards.
 * `openFetchScopes` lets a case wait for a read it released to finish, so a
 * late restore never lands inside the next case. */
let openFetchScopes = 0;
async function withFetch(answer, body) {
  const original = globalThis.fetch;
  openFetchScopes += 1;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return answer(url, init);
  };
  try {
    return await body();
  } finally {
    globalThis.fetch = original;
    openFetchScopes -= 1;
  }
}

/** A minimal selection context: the fetchers read `lngLat` and the bboxes. */
function place(lng, lat, bbox) {
  return {
    kind: 'state',
    title: 'P3-TRUTH test place',
    properties: null,
    lngLat: { lng, lat },
    ...(bbox ? { bbox } : {}),
    regionKey: null,
    containing: {}
  };
}

/** One cell, settled from exactly the lane results given. */
function settledCell(horizon, hazard, laneResults) {
  const cell = matrix.createHorizonCells(horizon)[hazard];
  matrix.fillCell(cell, new Map(laneResults));
  return cell;
}

function feature(properties, geometry = null) {
  return { type: 'Feature', properties, geometry };
}

function collection(features) {
  return { type: 'FeatureCollection', features };
}

const signal = () => new AbortController().signal;

test('AWDB missing readings stay unavailable; numeric zero remains an observation', async () => {
  for (const value of [null, '', '  ', false, true, [], {}, 'invalid', 0, '0', 12.5]) {
    const valid = typeof value === 'number' || value === '0';
    await withFetch(() => jsonResponse([{ data: [null, { stationElement: null }, {
      stationElement: { elementCode: 'WTEQ', storedUnitCode: 'in' },
      values: [null, { date: '2026-10-08', value }]
    }] }]), async () => {
      const [series] = await fetchAwdbDailySeries('test:SNTL', ['WTEQ'], 7, signal());
      assert.deepEqual(series.readings, valid ? [{ date: '2026-10-08', value: Number(value) }] : []);
      const station = toStationValue('test', series);
      assert.equal(station.value, valid ? Number(value) : null);
      if (!valid) assert.equal(station.freshness, 'unavailable');
    });
  }
});

test('SCAN soil moisture asks for every depth and each row names its own', async () => {
  let requested = '';
  await withFetch((url) => {
    requested = String(url);
    return jsonResponse([{ data: [-2, -20].map((heightDepth) => ({
      stationElement: { elementCode: 'SMS', heightDepth, storedUnitCode: 'pct' },
      values: [{ date: '2026-10-11', value: 12.1 }]
    })) }]);
  }, async () => {
    const { elementsForAwdbStationTriplet } = await import('../src/util/awdb.ts');
    const series = await fetchAwdbDailySeries('2198:WA:SCAN', elementsForAwdbStationTriplet('2198:WA:SCAN'), 7, signal());
    assert.match(decodeURIComponent(requested), /elements=SMS:\*/);
    assert.deepEqual(series.map((s) => toStationValue('test', s).label), ['Soil moisture at 2 in', 'Soil moisture at 20 in']);
  });
});

test('malformed feature responses are unavailable, while a valid empty collection establishes absence', async (t) => {
  t.mock.method(console, 'warn', () => {});
  for (const payload of [null, {}, { features: null }, { features: {} }, collection([])]) {
    await withFetch(() => jsonResponse(payload), async () => {
      const result = await sources.fetchUsdmClaims(place(-120, 47), signal());
      const valid = Array.isArray(payload?.features);
      assert.equal(result.ok, valid);
      assert.equal(result.claims.length, valid ? 1 : 0);
      if (valid) assert.match(result.claims[0].text, /No D0-D4 category polygon/);
    });
  }
});

test('a USDM point with no polygon says the popup sentence and never rules drought out', async () => {
  await withFetch(() => jsonResponse(collection([])), async () => {
    const [claim] = (await sources.fetchUsdmClaims(place(-120, 47), signal())).claims;
    assert.equal(
      claim.text,
      'No D0-D4 category polygon here (U.S. Drought Monitor). This client has no analyzed-area mask, so this does not confirm no drought.'
    );
    assert.doesNotMatch(claim.text, /better than D0/);
    assert.equal(claim.product, 'usdm');
  });
});

test('a selected place reads USDM at a point inside it; a click keeps the clicked point', async () => {
  const inside = { ...place(-120, 47), pointInsidePlace: true };
  await withFetch(() => jsonResponse(collection([])), async () => {
    const [claim] = (await sources.fetchUsdmClaims(inside, signal())).claims;
    assert.equal(claim.text, 'No D0-D4 category polygon at a point inside the selected place (U.S. Drought Monitor). This client has no analyzed-area mask, so this does not confirm no drought.');
    assert.equal(claim.support.reporting, 'the USDM polygon at a point inside the selected place');
  });
  for (const [context, at] of [[inside, 'at a point inside the selected place'], [place(-120, 47), 'at the clicked point']]) {
    await withFetch(() => jsonResponse(collection([feature({ DM: 2 })])), async () => {
      const claims = (await sources.fetchUsdmClaims(context, signal())).claims;
      assert.equal(claims.length, 2);
      for (const claim of claims) assert.equal(claim.support.reporting, `the USDM polygon ${at}`);
      assert.equal(claims[1].lineage[0], `USDM category ${at}`);
    });
  }
});

// G1 wave 1b (lane AREA): a place that carries its own outline reads the USDM over
// that outline (the service intersects it with the issuer's polygons), names the
// worst category among them in the card's words, and never reads one interior point.
// A ring in the RFC 7946 winding: exterior counter-clockwise, hole clockwise.
const AREA_OUTLINE = {
  type: 'Polygon',
  coordinates: [
    [[-116, 44.4], [-104, 44.4], [-104, 49], [-116, 49], [-116, 44.4]],
    [[-111, 46], [-111, 47], [-110, 47], [-110, 46], [-111, 46]]
  ]
};
const areaPlace = (placeGeometry = AREA_OUTLINE) => ({ ...place(-110.5, 46.5), pointInsidePlace: true, placeGeometry });
const AREA_ABSENCE =
  'No D0-D4 category polygon in this area (U.S. Drought Monitor). This client has no analyzed-area mask, so this does not confirm no drought.';
/** Twice the signed area of a ring: positive is counter-clockwise. */
const ringTurn = (ring) => ring.reduce((sum, [x, y], i) => {
  const [nx, ny] = ring[(i + 1) % ring.length];
  return sum + x * ny - nx * y;
}, 0);

test('an area place reads the USDM over its outline: a category away from the interior point is the worst in this area', async () => {
  const requests = [];
  await withFetch((url, init) => {
    requests.push({ url, init });
    // The interior point (a hole here) has no polygon; the outline meets D1 and D3.
    return jsonResponse(
      init?.method === 'POST'
        ? collection([feature({ DM: 1, MapDate: Date.UTC(2026, 10, 10) }), feature({ DM: 3 })])
        : collection([])
    );
  }, async () => {
    const result = await sources.fetchUsdmClaims(areaPlace(), signal());
    assert.equal(requests.length, 1);
    const [{ url, init }] = requests;
    // `f` rides in the URL so spec stubs on `query?*` still match the area read.
    assert.ok(url.endsWith('/USDM_current/FeatureServer/0/query?f=geojson'), url);
    assert.equal(new URLSearchParams(String(init.body)).get('f'), null);
    assert.equal(init.method, 'POST');
    const body = new URLSearchParams(String(init.body));
    assert.equal(body.get('geometryType'), 'esriGeometryPolygon');
    assert.equal(body.get('spatialRel'), 'esriSpatialRelIntersects');
    assert.equal(body.get('returnGeometry'), 'false');
    assert.equal(body.get('outFields'), 'DM,MapDate,ValidStart,ValidEnd');
    const { rings, spatialReference } = JSON.parse(body.get('geometry'));
    assert.deepEqual(spatialReference, { wkid: 4326 });
    assert.equal(rings.length, 2);
    assert.ok(ringTurn(rings[0]) < 0, 'the ArcGIS exterior ring is clockwise');
    assert.ok(ringTurn(rings[1]) > 0, 'the ArcGIS hole is counter-clockwise');

    assert.equal(result.ok, true);
    assert.equal(result.partial, undefined);
    const [claim, wildfire] = result.claims;
    assert.equal(claim.reading.dm, 3);
    assert.equal(claim.reading.scope, 'area');
    assert.ok(claim.text.startsWith('D3 Extreme Drought is the worst in this area as of the U.S. Drought Monitor map dated Nov 10, 2026.'), claim.text);
    assert.equal(claim.support.reporting, 'the USDM polygons in this area');
    assert.equal(claim.dates.valid, '2026-11-10');
    assert.equal(wildfire.lineage[0], 'USDM category, the worst in this area');
  });
});

test('an area place whose outline meets no USDM polygon states the card area absence, never more', async () => {
  await withFetch(() => jsonResponse(collection([])), async () => {
    const result = await sources.fetchUsdmClaims(areaPlace(), signal());
    assert.equal(result.ok, true);
    assert.equal(result.claims.length, 1);
    assert.equal(result.claims[0].text, AREA_ABSENCE);
    assert.equal(result.claims[0].reading.dm, null);
    assert.equal(result.claims[0].reading.scope, 'area');
  });
});

test('a failed area read is unavailable, never an absence: HTTP error, blank body, corrupt body, error envelope', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const answers = [
    () => jsonResponse({ error: 'down' }, 500),
    () => new Response('', { status: 200 }),
    () => new Response('{"type":"FeatureCollection","feat', { status: 200 }),
    () => jsonResponse({ status: 'error', messages: ['Could not access any server machines.'] }),
    () => jsonResponse(collection([feature({ DM: 7 })]))
  ];
  for (const answer of answers) {
    await withFetch(answer, async () => {
      const result = await sources.fetchUsdmClaims(areaPlace(), signal());
      assert.equal(result.ok, false);
      assert.deepEqual(result.claims, []);
      assert.match(result.note, /^The U\.S\. Drought Monitor /);
    });
  }
  assert.ok(warn.mock.calls.every((call) => String(call.arguments[0]).startsWith('[impact] USDM area query')));
});

test('an area read the service cut at its transfer limit names no class and no absence: live (partial)', async () => {
  const cut = { ...collection([feature({ DM: 1 })]), properties: { exceededTransferLimit: true } };
  await withFetch(() => jsonResponse(cut), async () => {
    const result = await sources.fetchUsdmClaims(areaPlace(), signal());
    assert.deepEqual(result, { claims: [], ok: true, partial: true });
    const cell = settledCell('current', 'drought', [['usdm', result]]);
    assert.notEqual(cell.status, 'ready');
    assert.deepEqual(cell.claims, []);
    assert.doesNotMatch(cell.note ?? '', /No |does not confirm/);
  });
});

test('an outline the service cannot take keeps the point read, stated as a point', async () => {
  const unwrapped = { type: 'Polygon', coordinates: [[[179, 51], [181, 51], [181, 52], [179, 52], [179, 51]]] };
  const wrapped = { type: 'Polygon', coordinates: [[[179, 51], [-179, 51], [-179, 52], [179, 52], [179, 51]]] };
  for (const outline of [unwrapped, wrapped, { type: 'Point', coordinates: [-110, 46] }, null]) {
    const requests = [];
    await withFetch((url, init) => {
      requests.push(init?.method ?? 'GET');
      return jsonResponse(collection([]));
    }, async () => {
      const [claim] = (await sources.fetchUsdmClaims(areaPlace(outline), signal())).claims;
      assert.deepEqual(requests, ['GET']);
      assert.match(claim.text, /^No D0-D4 category polygon at a point inside the selected place/);
      assert.equal(claim.reading.scope, undefined);
    });
  }
});

// A full-resolution outline (an unsimplified ecoregion runs to megabytes) is not posted
// as it is: points that round to the same place are sent once, and an outline still too
// long for a bounded request is simplified until it fits.
const circle = (count, step) => {
  const ring = Array.from({ length: count }, (_, i) => {
    const a = (2 * Math.PI * i) / count;
    return [-110 + step * count * Math.cos(a), 46 + step * count * Math.sin(a)];
  });
  return { type: 'Polygon', coordinates: [[...ring, ring[0]]] };
};

test('an area outline sends each rounded vertex once', async () => {
  // 4,000 vertices on a ring about 0.004 degrees round: far fewer distinct 4-decimal points.
  const dense = circle(4000, 0.000001);
  let posted = null;
  await withFetch((url, init) => {
    posted = new URLSearchParams(String(init.body));
    return jsonResponse(collection([feature({ DM: 2 })]));
  }, async () => {
    const [claim] = (await sources.fetchUsdmClaims(areaPlace(dense), signal())).claims;
    assert.equal(claim.reading.scope, 'area');
  });
  const [ring] = JSON.parse(posted.get('geometry')).rings;
  assert.ok(ring.length < 400, `posted ${ring.length} vertices`);
  assert.ok(ring.every((p, i) => i === 0 || p[0] !== ring[i - 1][0] || p[1] !== ring[i - 1][1]));
  assert.deepEqual(ring[0], ring[ring.length - 1], 'the ring stays closed');
});

// G1 wave 1c (lane OUTLINE): an outline over the cap (the Navajo Nation's) is simplified
// until it fits and still read as an area; only an outline that cannot fit keeps the point.
const POSTED_CAP = 200_000;

test('an outline too long for a bounded request is simplified under the cap and still read as an area', async () => {
  // 40,000 distinct rounded vertices: about a megabyte of outline.
  const huge = circle(40000, 0.0001);
  const requests = [];
  let posted = null;
  await withFetch((url, init) => {
    requests.push(init?.method ?? 'GET');
    posted = new URLSearchParams(String(init.body));
    return jsonResponse(collection([feature({ DM: 4, MapDate: Date.UTC(2026, 10, 10) })]));
  }, async () => {
    const [claim] = (await sources.fetchUsdmClaims(areaPlace(huge), signal())).claims;
    assert.deepEqual(requests, ['POST']);
    assert.equal(claim.reading.scope, 'area');
    assert.equal(claim.reading.dm, 4);
  });
  const geometry = posted.get('geometry');
  assert.ok(geometry.length <= POSTED_CAP, `posted ${geometry.length} characters`);
  const [ring] = JSON.parse(geometry).rings;
  assert.ok(ring.length >= 4 && ring.length < 40000, `posted ${ring.length} vertices`);
  assert.deepEqual(ring[0], ring[ring.length - 1], 'the ring stays closed');
  assert.ok(ringTurn(ring) < 0, 'the ArcGIS exterior ring stays clockwise');
  // Every posted vertex is one of the place's own rounded vertices, on the circle to within the rounding.
  assert.ok(ring.every(([x, y]) => Math.abs(Math.hypot(x + 110, y - 46) - 4) < 0.001));
});

test('simplifying a large outline never drops a tiny ring below four points', () => {
  // The large ring forces simplification; the islet beside it is far smaller than any tolerance tried.
  const [large] = circle(40000, 0.0001).coordinates;
  const islet = Array.from({ length: 200 }, (_, i) => {
    const a = (2 * Math.PI * i) / 200;
    return [-100 + 0.003 * Math.cos(a), 40 + 0.003 * Math.sin(a)];
  });
  const outline = sources.esriPlacePolygon({ type: 'MultiPolygon', coordinates: [[large], [[...islet, islet[0]]]] });
  assert.ok(outline !== null && outline.length <= POSTED_CAP);
  const { rings } = JSON.parse(outline);
  assert.equal(rings.length, 2, 'the islet is still sent');
  assert.ok(rings[1].length >= 4, `the islet keeps ${rings[1].length} points`);
  assert.deepEqual(rings[1][0], rings[1][rings[1].length - 1], 'the islet stays closed');
  assert.ok(ringTurn(rings[1]) < 0, 'the islet is an exterior, clockwise');
});

test('an outline that still does not fit at the coarsest tolerance keeps the point read, stated as a point', async () => {
  // 4,096 separate small squares: four points each is the floor, and that alone is over the cap.
  const squares = Array.from({ length: 4096 }, (_, i) => {
    const x = -120 + (i % 64) * 0.2;
    const y = 30 + Math.floor(i / 64) * 0.2;
    return [[[x, y], [x + 0.1, y], [x + 0.1, y + 0.1], [x, y + 0.1], [x, y]]];
  });
  const requests = [];
  await withFetch((url, init) => {
    requests.push(init?.method ?? 'GET');
    return jsonResponse(collection([]));
  }, async () => {
    const [claim] = (await sources.fetchUsdmClaims(areaPlace({ type: 'MultiPolygon', coordinates: squares }), signal())).claims;
    assert.deepEqual(requests, ['GET']);
    assert.match(claim.text, /^No D0-D4 category polygon at a point inside the selected place/);
    assert.equal(claim.reading.scope, undefined);
  });
});

test('the phone at-hand line of a large area place carries the area reading and its scope words', async () => {
  const { selectBriefNarrativeLine } = await import('../src/impact/brief-narrative-selector.ts');
  await withFetch(() => jsonResponse(collection([feature({ DM: 3, MapDate: Date.UTC(2026, 10, 10) })])), async () => {
    const result = await sources.fetchUsdmClaims(areaPlace(circle(40000, 0.0001)), signal());
    const cell = settledCell('current', 'drought', [['usdm', result]]);
    const line = selectBriefNarrativeLine(
      { pointHeat: { observation: { status: 'no-data' }, grid: { status: 'no-data', metrics: [] } },
        horizons: { current: { claims: cell.claims, cells: { drought: cell } } } },
      'drought'
    );
    assert.match(line, /^D3 Extreme Drought is the worst in this area as of /);
    assert.doesNotMatch(line, /This location is in/);
  });
});

test('an area read abandoned during the body read stops there with nothing pending', async () => {
  const controller = new AbortController();
  let cancelled = false;
  await withFetch(() => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('{"type":"FeatureCollection",'));
      setTimeout(() => controller.abort(), 0);
    },
    cancel() {
      cancelled = true;
    }
  })), async () => {
    const result = await sources.fetchUsdmClaims(areaPlace(), controller.signal);
    assert.deepEqual(result, { claims: [], ok: false });
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(cancelled, true, 'the body stream must be cancelled, leaving no pending read');
});

test('an area answer that lands after the briefing was superseded states nothing', async () => {
  const controller = new AbortController();
  await withFetch(() => {
    controller.abort();
    return jsonResponse(collection([feature({ DM: 4 })]));
  }, async () => {
    const result = await sources.fetchUsdmClaims(areaPlace(), controller.signal);
    assert.deepEqual(result, { claims: [], ok: false });
  });
});

// Audit round 5 (R5-10): with the North American Drought Monitor drawn (Drought
// mode's own surface, which the place card reads), the weekly USDM category
// claim says the map shows a different product, so two categories never disagree silently.
test('with NADM drawn, the USDM category claim names the map product; without it, nothing is added', async () => {
  const note = /North American Drought Monitor, a tri-national monthly consensus/;
  for (const features of [[feature({ DM: 2 })], []]) {
    await withFetch(() => jsonResponse(collection(features)), async () => {
      const off = (await sources.fetchUsdmClaims(place(-120, 47), signal())).claims;
      assert.doesNotMatch(off[0].text, note);
      registry.activate('nadm-drought');
      try {
        const on = (await sources.fetchUsdmClaims(place(-120, 47), signal())).claims;
        assert.equal(on.length, off.length);
        assert.match(on[0].text, note);
        assert.ok(on[0].text.startsWith(off[0].text));
      } finally {
        registry.deactivate('nadm-drought');
      }
    });
  }
});

test('USDM missing or invalid categories cannot become D0 or an absence claim', async (t) => {
  t.mock.method(console, 'warn', () => {});
  for (const dm of [null, '', '  ', false, true, [], {}, -1, 5, 1.5, 0, '0', 4]) {
    await withFetch(() => jsonResponse(collection([feature({ DM: dm })])), async () => {
      const result = await sources.fetchUsdmClaims(place(-120, 47), signal());
      const valid = dm === 0 || dm === '0' || dm === 4;
      assert.equal(result.ok, valid, `DM=${JSON.stringify(dm)}`);
      if (!valid) assert.deepEqual(result.claims, []);
    });
  }
});

test('DSCI missing readings do not invent easing; numeric zero remains valid', async () => {
  const context = {
    ...place(-120, 47),
    properties: { STUSPS: 'WA', NAME: 'Washington' },
    containing: { state: { code: 'WA', name: 'Washington', basis: 'feature-property' } }
  };
  for (const dsci of [null, '', '  ', false, true, [], {}, 'invalid', 0, '0', 25]) {
    sources.clearDsciResponseCache();
    await withFetch(() => jsonResponse([
      { mapDate: '2026-07-14', dsci: 200 },
      { mapDate: '2026-10-06', dsci }
    ]), async () => {
      const result = await sources.fetchDsciTrendClaims(context, signal());
      const valid = typeof dsci === 'number' || dsci === '0';
      assert.equal(result.ok, valid, `DSCI=${JSON.stringify(dsci)}`);
      if (!valid) assert.deepEqual(result.claims, []);
      else assert.ok(result.claims.length > 0);
    });
  }
});

test('DSCI sends a single-digit state FIPS code zero-padded', async () => {
  const context = {
    ...place(-150, 64),
    properties: { STUSPS: 'AK', NAME: 'Alaska' },
    containing: { state: { code: 'AK', name: 'Alaska', basis: 'feature-property' } }
  };
  const seen = [];
  await withFetch((url) => {
    seen.push(decodeURIComponent(url));
    return jsonResponse([]);
  }, () => sources.fetchDsciTrendClaims(context, signal()));
  assert.equal(seen.length, 1);
  assert.match(seen[0], /[?&]aoi=02(&|$)/);
  // The chart is titled "over the past year", so the request asks for one year.
  const q = new URL(seen[0].slice(seen[0].indexOf('https://usdm'))).searchParams;
  const utcDay = (mdy) => {
    const [m, d, y] = mdy.split('/').map(Number);
    return Date.UTC(y, m - 1, d) / 86_400_000;
  };
  const days = utcDay(q.get('enddate')) - utcDay(q.get('startdate'));
  assert.ok(days >= 365 && days <= 366, `${q.get('startdate')} to ${q.get('enddate')}: ${days} days`);
});

test('DSCI reuses a clean series for the next briefing, and never keeps a bad one', async () => {
  sources.clearDsciResponseCache();
  const context = {
    ...place(-120, 47),
    properties: { STUSPS: 'WA', NAME: 'Washington' },
    containing: { state: { code: 'WA', name: 'Washington', basis: 'feature-property' } }
  };
  let calls = 0;
  const answer = (rows) => () => {
    calls += 1;
    return jsonResponse(rows);
  };
  await withFetch(answer([]), () => sources.fetchDsciTrendClaims(context, signal()));
  const good = [{ mapDate: '2026-07-14', dsci: 200 }, { mapDate: '2026-10-06', dsci: 150 }];
  const first = await withFetch(answer(good), () => sources.fetchDsciTrendClaims(context, signal()));
  assert.equal(calls, 2, 'an empty series was not cached');
  const second = await withFetch(answer(good), () => sources.fetchDsciTrendClaims(context, signal()));
  assert.equal(calls, 2, 'the clean series was reused');
  assert.equal(first.ok, true);
  assert.deepEqual(second.claims, first.claims);
  sources.clearDsciResponseCache();
});

/** Yield to the event loop `ticks` times through `setImmediate`, which no
 * case mocks (the deadline cases mock only `setTimeout`). */
async function yieldTicks(ticks) {
  for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Whether `promise` settles within `ticks` event-loop turns, and its value. */
async function settlesWithin(promise, ticks = 500) {
  let outcome = { settled: false };
  promise.then((value) => {
    outcome = { settled: true, value };
  });
  for (let i = 0; i < ticks && !outcome.settled; i += 1) await yieldTicks(1);
  return outcome;
}

/** Wait (bounded) until `count` held lazy loads are pending; true if so. */
async function untilHeld(count) {
  for (let i = 0; i < 500 && globalThis.__p3truthHeld.length < count; i += 1) await yieldTicks(1);
  return globalThis.__p3truthHeld.length >= count;
}

/** Release every held lazy load, clear the lazy modes, and wait (bounded)
 * for any read still in flight to finish. */
async function releaseLazy() {
  for (const release of globalThis.__p3truthHeld.splice(0)) release();
  delete globalThis.__p3truthLazy;
  for (let i = 0; i < 500 && openFetchScopes > 0; i += 1) await yieldTicks(1);
}

/** Run `body` with `console.warn` captured; returns [result, warnings]. */
async function withWarnings(body) {
  const original = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    return [await body(), warnings];
  } finally {
    console.warn = original;
  }
}

// ---------------------------------------------------------------------------
// 1. Partial outlook reads
// ---------------------------------------------------------------------------

const CPC_WINDOW_DATES = {
  fcst_date: Date.UTC(2026, 8, 1),
  start_date: Date.UTC(2026, 8, 7),
  end_date: Date.UTC(2026, 8, 11)
};

/** CPC extended-range answer: `windows` maps a window's MapServer path to
 * `{ 0: temperature feature | status, 1: precipitation feature | status }`. */
function cpcAnswer(windows) {
  return (url) => {
    for (const [path, layers] of Object.entries(windows)) {
      if (!url.includes(`/${path}/MapServer/`)) continue;
      const layer = /\/MapServer\/(\d+)\/query/.exec(url)?.[1];
      const reply = layers[layer];
      if (reply === CPC_ANSWERED_ERROR) {
        // An HTTP 200 ArcGIS error envelope: the service ANSWERED, with an error.
        return jsonResponse({ error: { code: 500, message: 'Could not access any server machines.' } });
      }
      if (typeof reply === 'number') return jsonResponse({ message: 'stubbed failure' }, reply);
      return jsonResponse(collection(reply ? [feature(reply)] : []));
    }
    return jsonResponse({ message: 'unexpected host' }, 599);
  };
}

const CPC_ANSWERED_ERROR = 'answered-error';
const CPC_ABOVE_TEMP = { cat: 'Above', prob: 50, ...CPC_WINDOW_DATES };
const CPC_BELOW_PRECIP = { cat: 'Below', prob: 40, ...CPC_WINDOW_DATES };
const CPC_WINDOW_NOTE = 'One CPC outlook window did not respond.';

test('a CPC read whose 8-14 day window failed is live (partial): the 6-10 day claim stays and the window note reaches the cell', async () => {
  const result = await withFetch(
    cpcAnswer({
      cpc_6_10_day_outlk: { 0: CPC_ABOVE_TEMP, 1: CPC_BELOW_PRECIP },
      cpc_8_14_day_outlk: { 0: 503, 1: 503 }
    }),
    () => sources.fetchCpcOutlookClaims(place(-120.5, 47.4), signal())
  );
  assert.equal(result.ok, true, 'the surviving window is an answer, not a failure');
  assert.equal(result.claims.length, 1);
  assert.match(
    result.claims[0].text,
    /^CPC 6-10 day outlook: above-normal temperature \(50% odds\), below-normal precipitation \(40% odds\)\./
  );

  const cell = settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
  assert.equal(cell.status, 'partial', 'one window failed, so the cell is live (partial), never live');
  assert.deepEqual(cell.claims, result.claims, 'the surviving window is kept, never discarded');
  assert.equal(cell.note, CPC_WINDOW_NOTE);
});

test('a CPC read whose precipitation layers failed in both windows is live (partial) and does not claim a window failed', async () => {
  const result = await withFetch(
    cpcAnswer({
      cpc_6_10_day_outlk: { 0: CPC_ABOVE_TEMP, 1: 503 },
      cpc_8_14_day_outlk: { 0: CPC_ABOVE_TEMP, 1: 503 }
    }),
    () => sources.fetchCpcOutlookClaims(place(-120.6, 47.4), signal())
  );
  assert.equal(result.ok, true);
  assert.equal(result.claims.length, 2, 'both windows answered for temperature');

  const cell = settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
  assert.equal(cell.status, 'partial', 'a variable the read did not establish keeps the cell partial');
  assert.deepEqual(cell.claims, result.claims);
  // Exact (repair round 1): no window is silent, and no sentence for a failed
  // variable exists yet (proposed to the owner), so the cell carries no note.
  assert.equal(cell.note, undefined, 'both windows answered, so no window is reported as silent');
});

test('a CPC read with one layer request failed in one window is live (partial) and carries no window note', async () => {
  const result = await withFetch(
    cpcAnswer({
      cpc_6_10_day_outlk: { 0: 503, 1: CPC_BELOW_PRECIP },
      cpc_8_14_day_outlk: { 0: CPC_ABOVE_TEMP, 1: CPC_BELOW_PRECIP }
    }),
    () => sources.fetchCpcOutlookClaims(place(-120.62, 47.4), signal())
  );
  assert.equal(result.ok, true);
  assert.equal(result.claims.length, 2);
  const cell = settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
  assert.equal(cell.status, 'partial', 'one failed request leaves the read incomplete');
  assert.equal(cell.note, undefined);
});

for (const [name, payload] of [
  ['a malformed payload', {}],
  ['null feature properties', collection([feature(null)])],
  ['unreadable feature properties', collection([feature('unreadable')])]
]) {
  test(`a CPC layer with ${name} leaves the read incomplete and the cell partial`, async () => {
    const readable = cpcAnswer({
      cpc_6_10_day_outlk: { 0: CPC_ABOVE_TEMP, 1: CPC_BELOW_PRECIP },
      cpc_8_14_day_outlk: { 0: CPC_ABOVE_TEMP, 1: CPC_BELOW_PRECIP }
    });
    const result = await withFetch(
      (url) => url.includes('/cpc_6_10_day_outlk/MapServer/0/query') ? jsonResponse(payload) : readable(url),
      () => sources.fetchCpcOutlookClaims(place(-120.625, 47.4), signal())
    );
    const cell = settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
    assert.deepEqual([result.ok, result.partial, cell.status], [true, true, 'partial']);
    assert.equal(result.claims.length, 2, 'the three readable variables keep both windows');
    assert.doesNotMatch(result.claims[0].text, /temperature/);
    assert.equal(result.note, undefined, 'an unreadable answer is not a silent window');
    assert.equal(cell.note, undefined);
  });
}

test('a CPC window whose two layers answered with no feature is complete: not partial and no did-not-respond note', async () => {
  const result = await withFetch(
    cpcAnswer({
      cpc_6_10_day_outlk: { 0: CPC_ABOVE_TEMP, 1: CPC_BELOW_PRECIP },
      cpc_8_14_day_outlk: { 0: null, 1: null }
    }),
    () => sources.fetchCpcOutlookClaims(place(-120.63, 47.4), signal())
  );
  assert.equal(result.ok, true);
  assert.equal(result.partial, undefined, 'an answered-empty layer is an answer, not a failure');
  assert.equal(result.claims.length, 1, 'the empty window states nothing');
  const cell = settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
  assert.equal(cell.status, 'ready');
  assert.equal(cell.note, undefined, 'the window answered, so it is never reported as silent');
});

test('a CPC read whose every layer answered with no feature is a complete read with nothing to state, never "did not respond"', async () => {
  const result = await withFetch(
    cpcAnswer({ cpc_6_10_day_outlk: {}, cpc_8_14_day_outlk: {} }),
    () => sources.fetchCpcOutlookClaims(place(-120.64, 47.4), signal())
  );
  assert.equal(result.ok, true, 'all four requests answered');
  assert.deepEqual(result.claims, []);
  assert.equal(result.note, undefined);
  const cell = settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
  // The cell's own existing absence sentence, never a failure note.
  assert.equal(cell.status, 'unavailable');
  assert.equal(cell.note, matrix.CELL_ABSENCE.nearTerm.drought);
});

test('a CPC layer that answered with a category the code cannot read leaves the read live (partial) with no note', async () => {
  const result = await withFetch(
    cpcAnswer({
      // A non-text category, and a text code that is none of the four CPC uses.
      cpc_6_10_day_outlk: { 0: { ...CPC_ABOVE_TEMP, cat: 42 }, 1: CPC_BELOW_PRECIP },
      cpc_8_14_day_outlk: { 0: { ...CPC_ABOVE_TEMP, cat: 'XYZ' }, 1: CPC_BELOW_PRECIP }
    }),
    () => sources.fetchCpcOutlookClaims(place(-120.65, 47.4), signal())
  );
  assert.equal(result.ok, true);
  assert.equal(result.claims.length, 2, 'each window still states its readable precipitation lean');
  for (const claim of result.claims) {
    assert.doesNotMatch(claim.text, /temperature/, 'an unreadable category is never stated');
    assert.equal(claim.chartSvg, undefined, 'no temperature bar for a temperature the claim does not state');
  }
  const cell = settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
  assert.equal(cell.status, 'partial', 'the read did not establish the temperature lean');
  assert.equal(cell.note, undefined, 'it answered, so "did not respond" would be false');
});

test('a CPC window whose two requests got HTTP 200 error envelopes is live (partial) without the did-not-respond note: it answered', async () => {
  const result = await withFetch(
    cpcAnswer({
      cpc_6_10_day_outlk: { 0: CPC_ABOVE_TEMP, 1: CPC_BELOW_PRECIP },
      cpc_8_14_day_outlk: { 0: CPC_ANSWERED_ERROR, 1: CPC_ANSWERED_ERROR }
    }),
    () => sources.fetchCpcOutlookClaims(place(-120.66, 47.4), signal())
  );
  const cell = settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
  assert.equal(cell.status, 'partial', 'the 8-14 day window established nothing');
  assert.equal(cell.claims.length, 1);
  assert.equal(cell.note, undefined, 'an answered error is never reported as a window that did not respond');

  // One answered error and one silent failure in the same window: the window
  // did answer in part, so the note is still false for it.
  const mixed = await withFetch(
    cpcAnswer({
      cpc_6_10_day_outlk: { 0: CPC_ABOVE_TEMP, 1: CPC_BELOW_PRECIP },
      cpc_8_14_day_outlk: { 0: CPC_ANSWERED_ERROR, 1: 503 }
    }),
    () => sources.fetchCpcOutlookClaims(place(-120.67, 47.4), signal())
  );
  const mixedCell = settledCell('nearTerm', 'drought', [['cpcExtended', mixed]]);
  assert.equal(mixedCell.status, 'partial');
  assert.equal(mixedCell.note, undefined);
});

test('a CPC window whose answer this code fails on is live (partial), logged, and never reported as a window that did not respond', async () => {
  const [result, warnings] = await withWarnings(() =>
    withFetch(
      cpcAnswer({
        cpc_6_10_day_outlk: { 0: CPC_ABOVE_TEMP, 1: CPC_BELOW_PRECIP },
        // An issuance instant no Date can format: both requests answered,
        // then the sentence builder throws on the answer.
        cpc_8_14_day_outlk: { 0: { ...CPC_ABOVE_TEMP, fcst_date: 1e20 }, 1: { ...CPC_BELOW_PRECIP, fcst_date: 1e20 } }
      }),
      () => sources.fetchCpcOutlookClaims(place(-120.76, 47.4), signal())
    )
  );
  const cell = settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
  assert.equal(cell.status, 'partial');
  assert.equal(cell.claims.length, 1);
  assert.equal(cell.note, undefined, 'the window answered; "did not respond" would be false');
  assert.ok(warnings.length > 0, 'a developer sees the failure');
});

test('a CPC read whose every request got an error envelope keeps the existing answered-with-an-error note', async () => {
  const result = await withFetch(
    cpcAnswer({
      cpc_6_10_day_outlk: { 0: CPC_ANSWERED_ERROR, 1: CPC_ANSWERED_ERROR },
      cpc_8_14_day_outlk: { 0: CPC_ANSWERED_ERROR, 1: CPC_ANSWERED_ERROR }
    }),
    () => sources.fetchCpcOutlookClaims(place(-120.68, 47.4), signal())
  );
  const cell = settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
  assert.equal(cell.status, 'unavailable');
  assert.equal(
    cell.note,
    'The CPC extended-range outlooks is unavailable: it answered with an error rather than data.'
  );
});

// The review's notation: F a failed request, E an answered-empty layer, U a
// category the code cannot read; temperature then precipitation, 6-10 day
// window then 8-14 day window.
const CPC_FAILED = 503;
const CPC_UNREADABLE_TEMP = { ...CPC_ABOVE_TEMP, cat: 'XYZ' };
const CPC_UNREADABLE_PRECIP = { ...CPC_BELOW_PRECIP, cat: 'XYZ' };

test('of the no-claim CPC reads, only EEEE states the absence sentence; FEFE and UUUU state no sentence at all', async () => {
  const cellFor = async (windows, lng) => {
    const result = await withFetch(cpcAnswer(windows), () =>
      sources.fetchCpcOutlookClaims(place(lng, 47.4), signal())
    );
    assert.deepEqual(result.claims, []);
    return settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
  };
  const eeee = await cellFor({ cpc_6_10_day_outlk: {}, cpc_8_14_day_outlk: {} }, -120.69);
  const fefe = await cellFor(
    {
      cpc_6_10_day_outlk: { 0: CPC_FAILED, 1: null },
      cpc_8_14_day_outlk: { 0: CPC_FAILED, 1: null }
    },
    -120.71
  );
  const uuuu = await cellFor(
    {
      cpc_6_10_day_outlk: { 0: CPC_UNREADABLE_TEMP, 1: CPC_UNREADABLE_PRECIP },
      cpc_8_14_day_outlk: { 0: CPC_UNREADABLE_TEMP, 1: CPC_UNREADABLE_PRECIP }
    },
    -120.72
  );
  const absence = matrix.CELL_ABSENCE.nearTerm.drought;
  assert.deepEqual([eeee.status, eeee.note], ['unavailable', absence], 'EEEE: four answered-empty layers are established emptiness');
  // FEFE and UUUU did not establish emptiness, and both answered (so "did not
  // respond" is false). The empty note keeps the renderer's own fallback
  // ("No source answered ...", src/ui/impact-panel-runtime.ts) off the cell
  // too; the proposed sentences are in the P3-TRUTH report for the owner.
  assert.deepEqual([fefe.status, fefe.note], ['unavailable', ''], 'FEFE: failed temperature, empty precipitation');
  assert.deepEqual([uuuu.status, uuuu.note], ['unavailable', ''], 'UUUU: schema drift in every layer');
});

test('a CPC read with both windows complete stays live', async () => {
  const result = await withFetch(
    cpcAnswer({
      cpc_6_10_day_outlk: { 0: CPC_ABOVE_TEMP, 1: CPC_BELOW_PRECIP },
      cpc_8_14_day_outlk: { 0: CPC_ABOVE_TEMP, 1: CPC_BELOW_PRECIP }
    }),
    () => sources.fetchCpcOutlookClaims(place(-120.7, 47.4), signal())
  );
  const cell = settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
  assert.equal(cell.status, 'ready');
  assert.equal(cell.claims.length, 2);
  assert.equal(cell.note, undefined);
});

// The CPC extended-range read sits behind a dynamic import (repair round 2,
// bytes): its loader must never reject, never outlive the briefing's abort,
// and never wait past the existing per-request deadline (TIMEOUT_MS, 10 s).
const CPC_ALL_READABLE = cpcAnswer({
  cpc_6_10_day_outlk: { 0: CPC_ABOVE_TEMP, 1: CPC_BELOW_PRECIP },
  cpc_8_14_day_outlk: { 0: CPC_ABOVE_TEMP, 1: CPC_BELOW_PRECIP }
});

test('a CPC outlook chunk that fails to load settles the cell unavailable with no sentence, and is logged', async () => {
  globalThis.__p3truthLazy = { './cpc-extended': 'fail' };
  const requests = [];
  try {
    const [result, warnings] = await withWarnings(() =>
      withFetch(
        (url) => {
          requests.push(url);
          return CPC_ALL_READABLE(url);
        },
        () => sources.fetchCpcOutlookClaims(place(-120.73, 47.4), signal())
      )
    );
    assert.deepEqual(requests, [], 'no CPC request is made without the outlook code');
    const cell = settledCell('nearTerm', 'drought', [['cpcExtended', result]]);
    assert.deepEqual([cell.status, cell.note], ['unavailable', '']);
    assert.ok(warnings.length > 0, 'a developer sees the failed load');
  } finally {
    await releaseLazy();
  }
});

test('a held CPC outlook chunk settles on the briefing abort, with no request and no claim', async () => {
  globalThis.__p3truthLazy = { './cpc-extended': 'hold' };
  const requests = [];
  const controller = new AbortController();
  try {
    const pending = withFetch(
      (url) => {
        requests.push(url);
        return CPC_ALL_READABLE(url);
      },
      () => sources.fetchCpcOutlookClaims(place(-120.74, 47.4), controller.signal)
    );
    const held = await untilHeld(1);
    assert.deepEqual(requests, [], 'no CPC request is made before the outlook code loads');
    assert.ok(held, 'setup: the outlook chunk load is held');
    controller.abort();
    const outcome = await settlesWithin(pending);
    assert.equal(outcome.settled, true, 'the read settles on abort');
    assert.deepEqual(outcome.value, { claims: [], ok: false });
  } finally {
    await releaseLazy();
  }
});

test('a held CPC outlook chunk settles the cell unavailable with no sentence at the 10-second deadline, not before', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.__p3truthLazy = { './cpc-extended': 'hold' };
  const requests = [];
  try {
    const pending = withFetch(
      (url) => {
        requests.push(url);
        return CPC_ALL_READABLE(url);
      },
      () => sources.fetchCpcOutlookClaims(place(-120.75, 47.4), signal())
    );
    const held = await untilHeld(1);
    assert.deepEqual(requests, [], 'no CPC request is made before the outlook code loads');
    assert.ok(held, 'setup: the outlook chunk load is held');
    t.mock.timers.tick(9_999);
    assert.equal((await settlesWithin(pending, 50)).settled, false, 'still waiting before the deadline');
    t.mock.timers.tick(1);
    const outcome = await settlesWithin(pending);
    assert.equal(outcome.settled, true, 'the read settles at the deadline');
    const cell = settledCell('nearTerm', 'drought', [['cpcExtended', outcome.value]]);
    assert.deepEqual([cell.status, cell.note], ['unavailable', '']);
  } finally {
    await releaseLazy();
  }
});

/** SPC Day 1-8 answer: each layer can supply properties, an HTTP status, or a raw reply function. */
function spcAnswer(layers) {
  return (url) => {
    if (!url.includes('/SPC_firewx/MapServer/')) {
      return jsonResponse({ message: 'unexpected host' }, 599);
    }
    const layer = /\/MapServer\/(\d+)\/query/.exec(url)?.[1];
    const reply = layers[layer];
    if (typeof reply === 'number') return jsonResponse({ message: 'stubbed failure' }, reply);
    if (typeof reply === 'function') return jsonResponse(reply());
    return jsonResponse(collection(reply ? [feature(reply)] : []));
  };
}

test('an SPC read whose Day 3 query failed is live (partial): every day that answered keeps its claim and Day 3 is never folded into "no area"', async () => {
  const result = await withFetch(
    spcAnswer({
      1: { dn: 8, valid: '202609091700', expire: '209909101200' },
      8: 503
    }),
    () => sources.fetchSpcFireOutlookClaims(place(-120.5, 47.5), signal())
  );
  assert.equal(result.ok, true, 'seven of eight days answered');
  const texts = result.claims.map((claim) => claim.text);
  assert.ok(
    texts.some((text) => text.startsWith('SPC Day 1 Fire Weather Outlook: Critical risk from wind and relative humidity at this point')),
    texts.join(' | ')
  );
  assert.ok(
    texts.includes(
      'SPC Day 2 Fire Weather Outlook: no Elevated, Critical, or Extremely Critical area is drawn over this point for this day.'
    ),
    texts.join(' | ')
  );
  assert.ok(
    texts.includes('SPC Day 3-8 Fire Weather Outlook: no area is drawn over this point for Days 4, 5, 6, 7, and 8.'),
    texts.join(' | ')
  );

  const cell = settledCell('nearTerm', 'fire', [['spcFireOutlook', result]]);
  assert.equal(cell.status, 'partial', 'a failed day makes the cell live (partial), never live');
  assert.deepEqual(cell.claims, result.claims, 'the days that answered are kept, never discarded');
});

test('an SPC read whose Day 1 answered with an unrecognized dn is live (partial): the day is dropped, never invented, never folded into "no area"', async () => {
  const result = await withFetch(
    spcAnswer({ 1: { dn: 0, valid: '202609091700', expire: '209909101200' } }),
    () => sources.fetchSpcFireOutlookClaims(place(-120.55, 47.5), signal())
  );
  assert.equal(result.ok, true);
  const texts = result.claims.map((claim) => claim.text);
  assert.ok(texts.every((text) => !text.startsWith('SPC Day 1 ')), texts.join(' | '));
  const cell = settledCell('nearTerm', 'fire', [['spcFireOutlook', result]]);
  assert.equal(cell.status, 'partial', 'the read did not establish Day 1');
  assert.deepEqual(cell.claims, result.claims);
});

test('an SPC read whose Day 4 answered with an unrecognized label is live (partial)', async () => {
  const result = await withFetch(
    spcAnswer({ 11: { dn: 5, label: '0.05', valid: '202609111200', expire: '209909121200', issue: '202609082156' } }),
    () => sources.fetchSpcFireOutlookClaims(place(-120.56, 47.5), signal())
  );
  const texts = result.claims.map((claim) => claim.text);
  assert.ok(
    texts.includes('SPC Day 3-8 Fire Weather Outlook: no area is drawn over this point for Days 3, 5, 6, 7, and 8.'),
    texts.join(' | ')
  );
  const cell = settledCell('nearTerm', 'fire', [['spcFireOutlook', result]]);
  assert.equal(cell.status, 'partial', 'the read did not establish Day 4');
});

test('an SPC issuance past its own expire time states no category: the day is dropped and the read is live (partial)', async () => {
  // Audit round 6 (R6-11): the service still serving an old Day 1 and Day 3.
  const result = await withFetch(
    spcAnswer({
      1: { dn: 8, valid: '202609091700', expire: '202609101200' },
      8: { dn: 40, label: '0.40', valid: '202609101200', expire: '202609111200', issue: '202609082156' }
    }),
    () => sources.fetchSpcFireOutlookClaims(place(-120.62, 47.5), signal())
  );
  assert.equal(result.ok, true);
  const texts = result.claims.map((claim) => claim.text);
  assert.ok(texts.every((text) => !text.startsWith('SPC Day 1 ') && !text.startsWith('SPC Day 3 ')), texts.join(' | '));
  assert.ok(
    texts.includes('SPC Day 3-8 Fire Weather Outlook: no area is drawn over this point for Days 4, 5, 6, 7, and 8.'),
    'an expired day is never folded into "no area"'
  );
  const cell = settledCell('nearTerm', 'fire', [['spcFireOutlook', result]]);
  assert.equal(cell.status, 'partial');
});

test('an SPC read with every day answering stays live', async () => {
  const result = await withFetch(
    spcAnswer({ 1: { dn: 8, valid: '202609091700', expire: '209909101200' } }),
    () => sources.fetchSpcFireOutlookClaims(place(-120.6, 47.5), signal())
  );
  const cell = settledCell('nearTerm', 'fire', [['spcFireOutlook', result]]);
  assert.equal(cell.status, 'ready');
  assert.equal(cell.note, undefined);
});

test('SPC ranks overlapping contours at the time the briefing can publish them', async (t) => {
  let now = Date.parse('2026-09-10T11:59:00Z');
  t.mock.method(Date, 'now', () => now);
  let releaseDayTwo;
  const dayTwo = new Promise((resolve) => { releaseDayTwo = resolve; });
  const answer = spcAnswer({
    1: () => collection([
      feature({ dn: 10, expire: '202609101200' }),
      feature({ dn: 8, expire: '202609101300' })
    ])
  });
  const pending = withFetch(
    (url) => url.includes('/SPC_firewx/MapServer/4/query') ? dayTwo : answer(url),
    () => sources.fetchSpcFireOutlookClaims(place(-120.6, 47.5), signal())
  );
  await new Promise((resolve) => setImmediate(resolve));
  now += 60_000;
  releaseDayTwo(jsonResponse(collection([])));
  const result = await pending;
  const dayOne = result.claims.find(({ text }) => text.startsWith('SPC Day 1 '));
  assert.equal(dayOne?.reading?.category, 8);
  assert.equal(result.partial, true);
});

test('SPC only reports absence for complete collections with no features', async () => {
  const incomplete = {
    1: () => collection([null]),
    4: () => collection([{ type: 'Feature', geometry: null }]),
    8: () => ({ ...collection([]), exceededTransferLimit: true }),
    11: () => ({ ...collection([]), properties: { exceededTransferLimit: true } }),
    14: () => ({ ...collection([]), exceededTransferLimit: 'false' }),
    17: () => ({ features: [] })
  };
  const read = (layers) => withFetch(
    spcAnswer(layers),
    () => sources.fetchSpcFireOutlookClaims(place(-120.6, 47.5), signal())
  );
  const result = await read(incomplete);
  assert.equal(result.partial, true);
  assert.deepEqual(result.claims.map((claim) => claim.reading.days), [[7, 8]]);

  const unavailable = await read({ ...incomplete, 20: incomplete[8], 23: incomplete[8] });
  assert.equal(unavailable.ok, false);
  assert.deepEqual(unavailable.claims, []);
});

test('SPC retains the strongest current rows from overlapping and incomplete replies', async () => {
  const result = await withFetch(
    spcAnswer({
      1: () => collection([
        null,
        feature({ dn: 5 }),
        feature({ dn: 10, expire: '200001010000' }),
        feature({ dn: 10, expire: '209913011200' }),
        feature({ dn: 8, valid: '209602291200', expire: '209909101200' })
      ]),
      8: () => ({
        ...collection([feature({ label: '0.40' }), feature({ label: '0.70' })]),
        properties: { exceededTransferLimit: true }
      })
    }),
    () => sources.fetchSpcFireOutlookClaims(place(-120.6, 47.5), signal())
  );
  assert.equal(result.partial, true);
  assert.equal(result.claims[0].reading.category, 8);
  assert.equal(result.claims[0].reading.window.from, Date.UTC(2096, 1, 29, 12));
  assert.equal(result.claims[2].reading.probability, '0.70');
});

// ---------------------------------------------------------------------------
// 2. A loaded perimeter intersects only when its geometry does
// ---------------------------------------------------------------------------

/** A ring polygon: the outer square [-122, 46] to [-118, 49] with a hole
 * [-121, 46.8] to [-119, 48.2]. */
const DONUT = {
  type: 'Polygon',
  coordinates: [
    [[-122, 46], [-118, 46], [-118, 49], [-122, 49], [-122, 46]],
    [[-121, 46.8], [-121, 48.2], [-119, 48.2], [-119, 46.8], [-121, 46.8]]
  ]
};

/** A thin band from the south-west corner to the north-east corner of its
 * box [-122, 46] to [-118, 49]; the north-west and south-east corners of the
 * box are empty ground. */
const DIAGONAL = {
  type: 'Polygon',
  coordinates: [
    [[-122, 46], [-121.6, 46], [-118, 48.6], [-118, 49], [-118.4, 49], [-122, 46.4], [-122, 46]]
  ]
};

function wildfire(id, geometry) {
  return feature(
    { attr_UniqueFireIdentifier: id, attr_IncidentName: id, attr_IncidentTypeCategory: 'WF' },
    geometry
  );
}

/** The briefing's NIFC read for `bbox`, answered from a loaded collection
 * holding `features`; any network request fails the case. */
async function nifcFromLoaded(features, bbox) {
  registry.setStatus('nifc-fires', 'ready');
  globalThis.__p3truthLoadedNifc = {
    collection: collection(features),
    envelope: null,
    fetchedAt: Date.now()
  };
  const requests = [];
  try {
    const [cx, cy] = [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2];
    const result = await withFetch(
      (url) => {
        requests.push(url);
        return jsonResponse({ message: 'no network expected' }, 599);
      },
      () => sources.fetchNifcClaims(place(cx, cy, bbox), signal())
    );
    assert.deepEqual(requests, [], 'the loaded collection answers; no WFIGS request');
    assert.equal(result.ok, true);
    assert.equal(result.claims.length, 1);
    return result.claims[0].text;
  } finally {
    delete globalThis.__p3truthLoadedNifc;
    registry.setStatus('nifc-fires', 'loading');
  }
}

const NO_PERIMETER = buildNifcAreaPerimeterClaim([]);
const ONE_WILDFIRE = buildNifcAreaPerimeterClaim(['WF']);

test('a place inside a perimeter hole is not stated to intersect it', async () => {
  const text = await nifcFromLoaded([wildfire('HOLE-1', DONUT)], [-120.5, 47.2, -119.5, 47.8]);
  assert.equal(text, NO_PERIMETER);
});

test('a place in the empty corner of a diagonal perimeter box is not stated to intersect it', async () => {
  const text = await nifcFromLoaded([wildfire('DIAG-1', DIAGONAL)], [-121.9, 48.5, -121.5, 48.9]);
  assert.equal(text, NO_PERIMETER);
});

test('a place truly inside a perimeter, or crossed by it, is still stated to intersect it', async () => {
  assert.equal(
    await nifcFromLoaded([wildfire('HOLE-1', DONUT)], [-121.8, 46.2, -121.4, 46.6]),
    ONE_WILDFIRE,
    'inside the ring itself'
  );
  assert.equal(
    await nifcFromLoaded([wildfire('DIAG-1', DIAGONAL)], [-120.4, 47.0, -119.6, 47.6]),
    ONE_WILDFIRE,
    'crossed by the diagonal band'
  );
  assert.equal(
    await nifcFromLoaded([wildfire('HOLE-1', DONUT)], [-123, 45, -117, 50]),
    ONE_WILDFIRE,
    'a place whose rectangle holds the whole perimeter'
  );
});

test('a perimeter that only touches the place rectangle along an edge is stated to intersect it (the service intersects rule)', async () => {
  // ArcGIS `esriSpatialRelIntersects` is true when the two geometries share
  // any point, boundary included, so the network read counts an edge touch;
  // the loaded-collection read must agree.
  const square = {
    type: 'Polygon',
    coordinates: [[[-120, 47], [-119, 47], [-119, 48], [-120, 48], [-120, 47]]]
  };
  assert.equal(
    await nifcFromLoaded([wildfire('EDGE-1', square)], [-121, 47.2, -120, 47.8]),
    ONE_WILDFIRE
  );
});

test('a polygon-overlap chunk that fails to load never leaves the NIFC read unsettled: it answers through the network read', async () => {
  registry.setStatus('nifc-fires', 'ready');
  globalThis.__p3truthLoadedNifc = {
    collection: collection([wildfire('HOLE-1', DONUT)]),
    envelope: null,
    fetchedAt: Date.now()
  };
  globalThis.__p3truthFailOverlap = true;
  const requests = [];
  try {
    const bbox = [-121.8, 46.2, -121.4, 46.6];
    const result = await withFetch(
      (url) => {
        requests.push(url);
        return jsonResponse(
          collection([
            feature({ attr_UniqueFireIdentifier: 'NET-1', attr_IncidentName: 'NET-1', attr_IncidentTypeCategory: 'WF' })
          ])
        );
      },
      () => sources.fetchNifcClaims(place(-121.6, 46.4, bbox), signal())
    );
    assert.ok(failedOverlapLoads > 0, 'setup: the overlap chunk load was attempted and failed');
    assert.ok(
      requests.some((url) => url.includes('WFIGS_Interagency_Perimeters_Current')),
      'the failed overlap load falls through to the network read'
    );
    assert.equal(result.ok, true);
    assert.equal(result.claims[0].text, ONE_WILDFIRE);
  } finally {
    delete globalThis.__p3truthFailOverlap;
    delete globalThis.__p3truthLoadedNifc;
    registry.setStatus('nifc-fires', 'loading');
  }
});

/** Put `features` on the loaded perimeters layer at `status`. */
function loadPerimeters(features, status = 'ready') {
  registry.setStatus('nifc-fires', status);
  globalThis.__p3truthLoadedNifc = {
    collection: collection(features),
    envelope: null,
    fetchedAt: Date.now(),
    truncated: status === 'degraded'
  };
}

function clearPerimeters() {
  delete globalThis.__p3truthLoadedNifc;
  registry.setStatus('nifc-fires', 'loading');
}

const isWfigs = (url) => url.includes('WFIGS_Interagency_Perimeters_Current');
const NET_WILDFIRE = collection([
  feature({ attr_UniqueFireIdentifier: 'NET-1', attr_IncidentName: 'NET-1', attr_IncidentTypeCategory: 'WF' })
]);

test('a DEGRADED (transfer-limited) loaded collection is never reused for a count or an absence: the network read answers', async () => {
  // The layer marks a transfer-limited response degraded
  // (src/layers/nifc-fires.ts, `lastAppliedStatus`), and the real parser
  // reports that response as truncated; its getter carries no completeness.
  const { parseArcGisPolygonFeatureCollection } = await import('../src/config/wildfire-presentation.ts');
  const parsed = parseArcGisPolygonFeatureCollection(
    { ...collection([wildfire('FAR-1', DONUT)]), exceededTransferLimit: true },
    'NIFC WFIGS'
  );
  assert.equal(parsed.truncated, true, 'setup: the response is truncated');
  loadPerimeters(parsed.collection.features, 'degraded');
  const requests = [];
  try {
    const bbox = [-117.5, 40.2, -117.1, 40.6];
    const result = await withFetch(
      (url) => {
        requests.push(url);
        return jsonResponse(NET_WILDFIRE);
      },
      () => sources.fetchNifcClaims(place(-117.3, 40.4, bbox), signal())
    );
    assert.ok(requests.some(isWfigs), 'a truncated collection declines; the service is asked');
    assert.equal(result.claims[0].text, ONE_WILDFIRE, 'never "No current mapped NIFC fire perimeters intersect ..."');
  } finally {
    clearPerimeters();
  }
});

test('a loaded collection past the layer\'s 5-minute check window is never read as current: the network read answers', async () => {
  // Audit round 6 (R6-10): a refresh that fails over covered ground puts the
  // layer back to `ready` with its old set; the briefing must not state it.
  loadPerimeters([wildfire('HOLE-1', DONUT)], 'ready');
  globalThis.__p3truthLoadedNifc = { ...globalThis.__p3truthLoadedNifc, fetchedAt: Date.now() - 10 * 60_000 };
  const requests = [];
  try {
    const result = await withFetch(
      (url) => {
        requests.push(url);
        return jsonResponse({ message: 'stubbed outage' }, 503);
      },
      () => sources.fetchNifcClaims(place(-121.6, 46.4, [-121.8, 46.2, -121.4, 46.6]), signal())
    );
    assert.ok(requests.some(isWfigs), 'an old collection declines; the service is asked');
    assert.equal(result.ok, false, 'the outage reads unavailable, never the old count');
    assert.deepEqual(result.claims, []);
  } finally {
    clearPerimeters();
  }
});

test('a refresh that publishes a truncated collection after the ready check is never reused: the network read answers', async () => {
  // Codex block 1 review, P1: the status reads `ready` at the guard, and by
  // the time the layer module's import resolves a refresh has replaced the
  // collection with a transfer-limited one. The snapshot carries `truncated`.
  loadPerimeters([wildfire('FAR-1', DONUT)], 'ready');
  globalThis.__p3truthLoadedNifc = { ...globalThis.__p3truthLoadedNifc, truncated: true };
  const requests = [];
  try {
    const bbox = [-117.5, 40.2, -117.1, 40.6];
    const result = await withFetch(
      (url) => {
        requests.push(url);
        return jsonResponse(NET_WILDFIRE);
      },
      () => sources.fetchNifcClaims(place(-117.3, 40.4, bbox), signal())
    );
    assert.ok(requests.some(isWfigs), 'a truncated snapshot declines even under a ready status; the service is asked');
    assert.equal(result.claims[0].text, ONE_WILDFIRE, 'never "No current mapped NIFC fire perimeters intersect ..."');
  } finally {
    clearPerimeters();
  }
});

test('the loaded read and the network read test the same rounded rectangle: an edge the service rounds onto counts on both', async () => {
  // The service query rounds the rectangle to 4 decimals, so its east edge
  // -120.00004 becomes -120 and meets this perimeter's west edge.
  const square = {
    type: 'Polygon',
    coordinates: [[[-120, 47], [-119, 47], [-119, 48], [-120, 48], [-120, 47]]]
  };
  const bbox = [-121, 47.2, -120.00004, 47.8];
  assert.equal(await nifcFromLoaded([wildfire('EDGE-2', square)], bbox), ONE_WILDFIRE, 'the loaded read');

  let queried = null;
  const network = await withFetch(
    (url) => {
      queried = new URL(url).searchParams.get('geometry').split(',').map(Number);
      return jsonResponse(NET_WILDFIRE);
    },
    () => sources.fetchNifcClaims(place(-120.5, 47.5, bbox), signal())
  );
  assert.deepEqual(queried, [-121, 47.2, -120, 47.8], 'the network read asks for the rounded rectangle');
  assert.equal(network.claims[0].text, ONE_WILDFIRE);
});

test('an unwrapped rectangle across the antimeridian declines the loaded read, which tests one rectangle only', async () => {
  const bbox = [179, 45, 181, 46];
  loadPerimeters([wildfire('DATELINE-1', { type: 'Polygon', coordinates: [[[-179.8, 45.2], [-179.2, 45.2], [-179.2, 45.8], [-179.8, 45.8], [-179.8, 45.2]]] })]);
  const requests = [];
  try {
    const result = await withFetch(
      (url) => {
        requests.push(url);
        return jsonResponse(NET_WILDFIRE);
      },
      () => sources.fetchNifcClaims({ ...place(180, 45.5, bbox), serviceBbox: bbox }, signal())
    );
    assert.equal(requests.filter(isWfigs).length, 2, 'the service read splits it in two');
    assert.equal(result.claims[0].text, ONE_WILDFIRE);
  } finally {
    clearPerimeters();
  }
});

// The fast path's two lazy loads, each held in turn.
const NIFC_LAZY_LOADS = ['../layers/nifc-fires', '../util/polygon-overlap'];

test('a held layer or overlap chunk settles the NIFC read on the briefing abort, with no request and no late claim', async () => {
  for (const specifier of NIFC_LAZY_LOADS) {
    loadPerimeters([wildfire('HOLE-1', DONUT)]);
    globalThis.__p3truthLazy = { [specifier]: 'hold' };
    const requests = [];
    const controller = new AbortController();
    try {
      const [outcome, warnings] = await withWarnings(async () => {
        const pending = withFetch(
          (url) => {
            requests.push(url);
            return jsonResponse(NET_WILDFIRE);
          },
          () => sources.fetchNifcClaims(place(-121.6, 46.4, [-121.8, 46.2, -121.4, 46.6]), controller.signal)
        );
        assert.ok(await untilHeld(1), `setup: the ${specifier} load is held`);
        controller.abort();
        return settlesWithin(pending);
      });
      assert.equal(outcome.settled, true, `${specifier}: the read settles on abort`);
      assert.deepEqual(outcome.value, { claims: [], ok: false });
      assert.deepEqual(requests, [], 'an aborted read starts no network read');
      assert.deepEqual(warnings, [], 'a cancellation is not a defect');
    } finally {
      await releaseLazy();
      clearPerimeters();
    }
  }
});

test('a held layer or overlap chunk gives way to the network read at the 10-second deadline, not before', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const specifier of NIFC_LAZY_LOADS) {
    loadPerimeters([wildfire('HOLE-1', DONUT)]);
    globalThis.__p3truthLazy = { [specifier]: 'hold' };
    const requests = [];
    try {
      const pending = withFetch(
        (url) => {
          requests.push(url);
          return jsonResponse(NET_WILDFIRE);
        },
        () => sources.fetchNifcClaims(place(-121.6, 46.4, [-121.8, 46.2, -121.4, 46.6]), signal())
      );
      assert.ok(await untilHeld(1), `setup: the ${specifier} load is held`);
      t.mock.timers.tick(9_999);
      await yieldTicks(50);
      assert.deepEqual(requests, [], `${specifier}: no network read before the deadline`);
      t.mock.timers.tick(1);
      const outcome = await settlesWithin(pending);
      assert.ok(requests.some(isWfigs), `${specifier}: the network read starts at the deadline`);
      assert.equal(outcome.settled, true);
      assert.equal(outcome.value.claims[0].text, ONE_WILDFIRE);
    } finally {
      await releaseLazy();
      clearPerimeters();
    }
  }
});

test('an overlap implementation defect falls back to the network read and is logged for a developer', async () => {
  loadPerimeters([wildfire('HOLE-1', DONUT)]);
  globalThis.__p3truthLazy = { '../util/polygon-overlap': 'defect' };
  try {
    const [result, warnings] = await withWarnings(() =>
      withFetch(
        () => jsonResponse(collection([])),
        () => sources.fetchNifcClaims(place(-121.6, 46.4, [-121.8, 46.2, -121.4, 46.6]), signal())
      )
    );
    assert.equal(result.claims[0].text, NO_PERIMETER, 'the network answer stands');
    assert.ok(
      warnings.some((args) => args.some((arg) => arg instanceof TypeError)),
      'the TypeError reaches console.warn'
    );
  } finally {
    await releaseLazy();
    clearPerimeters();
  }
});

// ---------------------------------------------------------------------------
// 3. A fire-only NWS answer is a Heat read too
// ---------------------------------------------------------------------------

function nwsAlertsAnswer(events) {
  return (url) => {
    // The production read goes through the Worker proxy (`nwsRequestUrl`,
    // `src/impact/nws-point.ts`), which carries the upstream URL encoded.
    if (!decodeURIComponent(url).includes('https://api.weather.gov/alerts/active?')) {
      return jsonResponse({ message: 'unexpected host' }, 599);
    }
    return jsonResponse(
      collection(events.map((event) => ({ type: 'Feature', properties: { event } })))
    );
  };
}

// Any NWS heat product (a Heat Advisory too) counts, so the absence says "heat alert".
const HEAT_ABSENCE = 'NWS reports no active heat alert at the selected point.';

test('a fire-only NWS answer gives the Heat cell its absence claim, never unavailable', async () => {
  clearNwsResponseCache();
  const result = await withFetch(nwsAlertsAnswer(['Red Flag Warning']), () =>
    sources.fetchNwsAlertClaims(place(-120.41, 47.41), signal())
  );
  assert.equal(result.ok, true);

  const heat = settledCell('current', 'heat', [['nwsAlerts', result]]);
  assert.equal(heat.status, 'ready', 'the alerts service answered for heat');
  assert.equal(heat.claims.length, 1);
  assert.equal(heat.claims[0].text, HEAT_ABSENCE);
  assert.deepEqual(heat.claims[0].hazards, ['heat']);
  assert.equal(heat.note, undefined);

  const fire = settledCell('current', 'fire', [['nwsAlerts', result]]);
  assert.ok(
    fire.claims.some((claim) => claim.text.startsWith('A fire-weather alert is in effect here: Red Flag Warning.')),
    fire.claims.map((claim) => claim.text).join(' | ')
  );
  assert.ok(
    fire.claims.every((claim) => claim.text !== HEAT_ABSENCE),
    'the heat absence sentence speaks for the Heat row only'
  );
});

test('at a headquarters town the heat-alert absence names the town, never the selected point', async () => {
  clearNwsResponseCache();
  const context = { ...place(-111.3, 47.5), readAt: 'the headquarters town, Great Falls' };
  const result = await withFetch(nwsAlertsAnswer(['Red Flag Warning']), () => sources.fetchNwsAlertClaims(context, signal()));
  assert.equal(result.heatRead.text, 'NWS reports no active heat alert at the headquarters town, Great Falls.');
  const heat = settledCell('current', 'heat', [['nwsAlerts', result]]);
  assert.equal(heat.claims[0].text, 'NWS reports no active heat alert at the headquarters town, Great Falls.');
});

test('a heat-only NWS answer leaves the Fire row exactly as at base: no alerts claim of its own', async () => {
  clearNwsResponseCache();
  // vocab-allow: a verbatim NWS product name, quoted fixture data
  const result = await withFetch(nwsAlertsAnswer(['Heat Advisory']), () =>
    sources.fetchNwsAlertClaims(place(-120.43, 47.43), signal())
  );
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.claims.map((claim) => [claim.text, claim.hazards]),
    [
      [
        'An NWS heat alert is in effect here: Heat Advisory. Heat raises drinking-water demand and human-health stress.',
        ['heat']
      ]
    ]
  );
  const fire = settledCell('current', 'fire', [['nwsAlerts', result]]);
  assert.deepEqual(fire.claims, [], 'the alerts lane files nothing in the Fire row');
  assert.equal(fire.status, 'loading', 'the Fire row still waits on NIFC, as at base');
  const heat = settledCell('current', 'heat', [['nwsAlerts', result]]);
  assert.equal(heat.status, 'ready');
});

test('only a Red Flag Warning reads imminent; a Fire Weather Watch reads possible, in NWS words', async () => {
  for (const [events, meaning] of [
    [['Fire Weather Watch'], 'This means critical fire weather conditions are possible but not imminent or occurring'],
    [['Red Flag Warning', 'Fire Weather Watch'], 'This signals imminent fire-weather conditions']
  ]) {
    clearNwsResponseCache();
    const result = await withFetch(nwsAlertsAnswer(events), () =>
      sources.fetchNwsAlertClaims(place(-120.44, 47.44), signal())
    );
    const fireClaim = result.claims.find((claim) => claim.hazards?.includes('fire'));
    assert.ok(fireClaim?.text.includes(meaning), `${events.join(', ')}: ${fireClaim?.text}`);
  }
});

test('a NIFC page at the record cap names the cap as the briefing request, not the service maximum', () => {
  const floor = buildNifcAreaPerimeterClaim(Array(50).fill('WF'), { truncated: true });
  assert.match(floor, /The service returned the 50 records this briefing asks for, so this count is a lower bound\.$/);
  assert.doesNotMatch(floor, /maximum/);
});

test('an NWS answer with neither alert keeps the one shared all-clear in both rows', async () => {
  clearNwsResponseCache();
  const result = await withFetch(nwsAlertsAnswer([]), () =>
    sources.fetchNwsAlertClaims(place(-120.42, 47.42), signal())
  );
  const shared = 'No active red-flag fire-weather or heat alerts at this location right now (NWS).';
  for (const hazard of ['fire', 'heat']) {
    const cell = settledCell('current', hazard, [['nwsAlerts', result]]);
    assert.deepEqual(
      cell.claims.map((claim) => claim.text),
      [shared],
      `${hazard} row`
    );
  }
  // The Heat row's only current lane is this one; the Fire row also waits on
  // NIFC, which this case does not settle.
  assert.equal(settledCell('current', 'heat', [['nwsAlerts', result]]).status, 'ready');
});

// M-113: a place that carries its own outline also counts the wildfire perimeters that meet that outline.
const FIRE_BOX = [-122, 46, -118, 49];
// The empty north-west corner of DIAGONAL's box.
const NW_CORNER = { type: 'Polygon', coordinates: [[[-121.9, 48.5], [-121.5, 48.5], [-121.5, 48.9], [-121.9, 48.9], [-121.9, 48.5]]] };
const outlinedPlace = { ...place(-120, 47.5, FIRE_BOX), placeGeometry: NW_CORNER };

test('a place with an outline asks the service which wildfires meet it; a failed outline read leaves the box count alone', async () => {
  const three = collection(['A', 'B', 'C'].map((id) => wildfire(id, null)));
  const bodies = [];
  const read = (outlineAnswer) =>
    withFetch(
      (url, init) => {
        if (init?.method !== 'POST') return jsonResponse(three);
        bodies.push(init.body);
        return outlineAnswer();
      },
      () => sources.fetchNifcClaims(outlinedPlace, signal())
    );

  const met = (await read(() => jsonResponse(collection([wildfire('B', null), wildfire('B', null)])))).claims[0];
  assert.equal(bodies[0].get('geometryType'), 'esriGeometryPolygon');
  assert.equal(met.reading.wildfire, 3);
  assert.equal(met.reading.onPlace, 1, 'one fire with two perimeter records counts once');
  assert.equal(met.text, buildNifcAreaPerimeterClaim(['WF', 'WF', 'WF'], { onPlace: 1 }));
  // The owner's wording of 2026-11-16: the on-the-place count leads, the box count follows in plain words.
  assert.equal(
    met.text,
    "1 current mapped NIFC wildfire perimeter intersects this place's mapped boundary. 3 current mapped NIFC wildfire perimeters intersect the wider search area around it."
  );

  const failed = (await read(() => jsonResponse({ message: 'down' }, 503))).claims[0];
  assert.equal('onPlace' in failed.reading, false);
  assert.equal(failed.text, buildNifcAreaPerimeterClaim(['WF', 'WF', 'WF']));
  const limited = (await read(() => jsonResponse({ ...collection([wildfire('B', null)]), exceededTransferLimit: true }))).claims[0];
  assert.equal('onPlace' in limited.reading, false);
});

test('the wider NIFC query keeps incomplete positives as lower bounds and cannot issue an incomplete all-clear', async () => {
  const read = (body) => withFetch(() => jsonResponse(body), () =>
    sources.fetchNifcClaims(place(-120, 47.5, FIRE_BOX), signal()));
  for (const flags of [{ exceededTransferLimit: true }, { properties: { exceededTransferLimit: true } }]) {
    const positive = await read({ ...collection([wildfire('A', null)]), ...flags });
    assert.equal(positive.partial, true);
    assert.equal(positive.claims[0].reading.lowerBound, true);
    assert.match(positive.claims[0].text, /lower bound/);
    const empty = await read({ ...collection([]), ...flags });
    assert.equal(empty.partial, true);
    assert.deepEqual(empty.claims, []);
  }
  for (const malformed of [{ features: [] }, collection([feature({})]), { ...collection([]), exceededTransferLimit: 'yes' }]) {
    const result = await read(malformed);
    assert.equal(result.ok, false);
    assert.deepEqual(result.claims, []);
  }
  const outlineOnly = await withFetch((_url, init) => jsonResponse(init?.method === 'POST'
    ? collection([wildfire('A', null)]) : { ...collection([]), exceededTransferLimit: true }),
  () => sources.fetchNifcClaims(outlinedPlace, signal()));
  assert.equal(outlineOnly.partial, true);
  assert.equal(outlineOnly.claims[0].reading.onPlace, 1);
  assert.match(outlineOnly.claims[0].text, /1 current mapped NIFC wildfire perimeter intersects this place's mapped boundary/);
  assert.match(outlineOnly.claims[0].text, /did not return a complete count/);
});

test('a named outline obtains the on-place count from the service even with generalized perimeters loaded', async () => {
  registry.setStatus('nifc-fires', 'ready');
  globalThis.__p3truthLoadedNifc = { collection: collection([wildfire('DIAG-1', DIAGONAL)]), envelope: null, fetchedAt: Date.now() };
  try {
    const methods = [];
    const result = await withFetch(
      (_url, init) => {
        methods.push(init?.method ?? 'GET');
        return jsonResponse(collection(init?.method === 'POST' ? [] : [wildfire('DIAG-1', DIAGONAL)]));
      },
      () => sources.fetchNifcClaims(outlinedPlace, signal())
    );
    assert.deepEqual(methods.sort(), ['GET', 'POST']);
    assert.equal(result.claims[0].reading.wildfire, 1);
    assert.equal(result.claims[0].reading.onPlace, 0);
    assert.equal(
      result.claims[0].text,
      "No current mapped NIFC wildfire perimeter intersects this place's mapped boundary. 1 current mapped NIFC wildfire perimeter intersects the wider search area around it."
    );
    // Mixed kinds and an empty box, for a place with an outline.
    assert.equal(
      buildNifcAreaPerimeterClaim(['WF', 'WF', 'RX'], { onPlace: 1 }),
      "1 current mapped NIFC wildfire perimeter intersects this place's mapped boundary. 3 current mapped NIFC fire perimeters intersect the wider search area around it: 2 wildfire and 1 Prescribed fire."
    );
    assert.equal(
      buildNifcAreaPerimeterClaim(['RX'], { onPlace: 0 }),
      '1 current mapped NIFC Prescribed fire perimeter intersects the wider search area around this place.'
    );
    assert.equal(
      buildNifcAreaPerimeterClaim([], { onPlace: 0 }),
      "No current mapped NIFC fire perimeters intersect this place's mapped boundary or the wider search area around it."
    );
    // A selection with no outline keeps the box wording.
    assert.equal(
      buildNifcAreaPerimeterClaim(['WF']),
      '1 current mapped NIFC wildfire perimeter intersects the bounding box around this selection.'
    );
  } finally {
    delete globalThis.__p3truthLoadedNifc;
    registry.setStatus('nifc-fires', 'loading');
  }
});

test('NIFC preserves precise outline vertices, holes and seam-split islands', () => {
  const east = [[179, 40], [179.9, 40], [179.9, 41], [179, 41], [179, 40]];
  const hole = [[179.1, 40.1], [179.2, 40.1], [179.2, 40.2], [179.1, 40.1]];
  // All of this island's vertices would coincide at four decimal places.
  const west = [[-179, 40], [-178.99999, 40], [-179, 40.00001], [-179, 40]];
  const geometry = { type: 'MultiPolygon', coordinates: [[east, hole], [west]] };
  const { rings } = JSON.parse(sources.esriPlacePolygon(geometry, true));
  assert.deepEqual(rings, [[...east].reverse(), hole, [...west].reverse()]);
  assert.equal(sources.esriPlacePolygon({
    type: 'Polygon', coordinates: [[[179, 40], [-179, 40], [-179, 41], [179, 40]]]
  }, true), null);
});

test('NIFC omits the on-place count when only a simplified outline fits', async () => {
  const methods = [];
  const result = await withFetch((_url, init) => {
    methods.push(init?.method ?? 'GET');
    return jsonResponse(collection([wildfire('A', null)]));
  }, () => sources.fetchNifcClaims({ ...outlinedPlace, placeGeometry: circle(40000, 0.0001) }, signal()));
  assert.deepEqual(methods, ['GET']);
  assert.equal(result.claims[0].reading.wildfire, 1);
  assert.equal('onPlace' in result.claims[0].reading, false);
});

// ---------------------------------------------------------------------------
// The BC Wildfire Service lane (the acceptance of 2026-09-25): each agency's
// own figures, the place's fire areas once where they overlap, and a failed
// BC read never read as zero fires in British Columbia.
// ---------------------------------------------------------------------------

const { buildBcwsAreaPerimeterClaim, buildFireAreaClaim, OVERLAP_COUNT_LABEL } = await import('../src/config/wildfire-presentation.ts');
const { forgetBcwsStampRead } = await import('../src/util/bcws-perimeter-read.ts');

/** A box at the Border 2 fire, both sides of the 49th parallel. */
const BORDER_BOX = [-121.2, 48.9, -120.9, 49.2];
const BORDER_SQUARE = { type: 'Polygon', coordinates: [[[-121.1, 49.0], [-121.0, 49.0], [-121.0, 49.1], [-121.1, 49.1], [-121.1, 49.0]]] };
const bcRecord = (number, status, objectId = 1) =>
  feature({ OBJECTID: objectId, FIRE_NUMBER: number, FIRE_YEAR: 2026, FIRE_STATUS: status, FIRE_SIZE_HECTARES: 10 }, BORDER_SQUARE);
const STEADY_STAMPS = { schemaLastEditDate: 1793940086179, dataLastEditDate: 1793940092833 };
const NEXT_STAMPS = { schemaLastEditDate: 1793940989464, dataLastEditDate: 1793940995977 };
/** The BC service: the layer's edit stamps (a reload that finished and held still unless `stamps` says otherwise) and its perimeters. */
function bcService({ features = [], stamps = [STEADY_STAMPS, STEADY_STAMPS], status = 200 } = {}) {
  // A fresh fixture service: no BC stamp read carries over from the case before.
  forgetBcwsStampRead();
  const urls = [];
  let checks = 0;
  const answer = (url) => {
    urls.push(url);
    if (status !== 200) return jsonResponse({}, status);
    if (!new URL(url).pathname.endsWith('/query')) return jsonResponse({ editingInfo: stamps[Math.min(checks++, stamps.length - 1)] });
    return jsonResponse(collection(features));
  };
  return { urls, answer };
}

test('a selection that misses British Columbia states nothing for BC and asks nothing', async () => {
  const service = bcService();
  const result = await withFetch(service.answer, () => sources.fetchBcwsClaims(place(-117.3, 40.4, [-117.5, 40.2, -117.1, 40.6]), signal()));
  assert.deepEqual(result, { claims: [], ok: true });
  assert.deepEqual(service.urls, []);
});

test('the BC read sets out the issuer\'s own stage names over the selection box, each record once', async () => {
  const service = bcService({ features: [bcRecord('V10885', 'Under Control', 1), bcRecord('V10885', 'Under Control', 2), bcRecord('K1', 'Out', 3), bcRecord('K2', null, 4)] });
  const result = await withFetch(service.answer, () => sources.fetchBcwsClaims(place(-121.05, 49.05, BORDER_BOX), signal()));
  assert.equal(result.ok, true);
  assert.equal(result.partial, undefined);
  assert.deepEqual(result.claims.map((claim) => claim.text), [buildBcwsAreaPerimeterClaim(['Under Control', 'Out', null])]);
  assert.equal(result.claims[0].text, '3 current BC Wildfire Service perimeters intersect the bounding box around this selection: 1 Under Control, 1 Out and 1 with no stage of control stated.');
  assert.equal(result.claims[0].product, 'bcws-fires');
  const read = new URL(service.urls.find((url) => url.includes('f=geojson')));
  // The box is cut to British Columbia's: the service is never asked south of 48 N.
  assert.equal(read.searchParams.get('geometry'), '-121.2,48.9,-120.9,49.2');
  assert.equal(service.urls.length, 3, 'one read between two checks of the layer\'s edit stamps');
});

test('a failed or reload-straddling BC read is a note, never a zero for British Columbia', async () => {
  for (const service of [bcService({ status: 503 }), bcService({ stamps: [STEADY_STAMPS, NEXT_STAMPS] })]) {
    const result = await withFetch(service.answer, () => sources.fetchBcwsClaims(place(-121.05, 49.05, BORDER_BOX), signal()));
    assert.equal(result.ok, false);
    assert.deepEqual(result.claims, [], 'no "No current BC Wildfire Service perimeters" claim');
    assert.equal(typeof result.note, 'string');
    const cell = settledCell('current', 'fire', [['nifc', { ok: true, claims: [] }], ['nwsAlerts', { ok: true, claims: [] }], ['bcws', result]]);
    assert.notEqual(cell.status, 'ready', 'the fire cell never reads live over a failed BC read');
    assert.ok(cell.note.includes(result.note));
  }
});

test('the place counts each fire area once with the ratified label when both agencies\' loaded answers cover the box', async () => {
  const nifcBorder = feature({ attr_UniqueFireIdentifier: '2026-WANCP-000266', attr_IncidentName: 'Border 2', attr_IncidentTypeCategory: 'WF' }, BORDER_SQUARE);
  registry.setStatus('bcws-fires', 'ready');
  registry.setStatus('nifc-fires', 'ready');
  // Both loaded answers inside the 5-minute check window: an older one is not current (main's fast-path rule).
  globalThis.__p3truthLoadedBcws = { collection: collection([bcRecord('V10885', 'Under Control')]), coverage: [-130, 45, -115, 55], fetchedAt: Date.now(), complete: true };
  globalThis.__p3truthLoadedNifc = { collection: collection([nifcBorder]), envelope: null, fetchedAt: Date.now(), truncated: false };
  globalThis.__p3truthFireAreas = { areaOf: new Map([['nifc:2026-WANCP-000266', 'fa:x'], ['bcws:2026-V10885', 'fa:x']]) };
  try {
    const requests = [];
    const result = await withFetch((url) => { requests.push(url); return jsonResponse({}, 599); }, () =>
      sources.fetchBcwsClaims(place(-121.05, 49.05, BORDER_BOX), signal()));
    assert.deepEqual(requests, [], 'the loaded answers suffice');
    assert.deepEqual(result.claims.map((claim) => claim.text), [buildBcwsAreaPerimeterClaim(['Under Control']), buildFireAreaClaim(1)]);
    assert.ok(result.claims[1].text.includes(OVERLAP_COUNT_LABEL));
    assert.equal(result.claims[1].evidence, 'derived');
    // With no known fire area the two agencies stand apart and no combined count is stated.
    globalThis.__p3truthFireAreas = { areaOf: new Map() };
    const apart = await withFetch(() => jsonResponse({}, 599), () => sources.fetchBcwsClaims(place(-121.05, 49.05, BORDER_BOX), signal()));
    assert.equal(apart.claims.length, 1);
  } finally {
    delete globalThis.__p3truthLoadedBcws;
    delete globalThis.__p3truthLoadedNifc;
    delete globalThis.__p3truthFireAreas;
    registry.setStatus('bcws-fires', 'loading');
    registry.setStatus('nifc-fires', 'loading');
  }
});

test('a BC loaded answer older than its 5-minute check window declines, and the network read answers', async () => {
  registry.setStatus('bcws-fires', 'ready');
  // The layer keeps `ready` after a failed refresh and refetches only on a pan, so this set is not current.
  globalThis.__p3truthLoadedBcws = {
    collection: collection([bcRecord('K9', 'Out')]),
    coverage: [-130, 45, -115, 55],
    fetchedAt: Date.now() - 5 * 60_000 - 1,
    complete: true
  };
  try {
    const service = bcService({ features: [bcRecord('V10885', 'Under Control')] });
    const result = await withFetch(service.answer, () => sources.fetchBcwsClaims(place(-121.05, 49.05, BORDER_BOX), signal()));
    assert.ok(service.urls.some((url) => url.includes('f=geojson')), 'the network read runs');
    assert.deepEqual(result.claims.map((claim) => claim.text), [buildBcwsAreaPerimeterClaim(['Under Control'])]);
  } finally {
    delete globalThis.__p3truthLoadedBcws;
    registry.setStatus('bcws-fires', 'loading');
  }
});

test('the place\'s fire-area count takes NIFC wildfire perimeters only, as the strip and the minimap count', async () => {
  const nifcBorder = feature({ attr_UniqueFireIdentifier: '2026-WANCP-000266', attr_IncidentName: 'Border 2', attr_IncidentTypeCategory: 'WF' }, BORDER_SQUARE);
  const nifcBurn = feature({ attr_UniqueFireIdentifier: '2026-WAOWF-000901', attr_IncidentName: 'Pile Burn', attr_IncidentTypeCategory: 'RX' }, BORDER_SQUARE);
  registry.setStatus('bcws-fires', 'ready');
  registry.setStatus('nifc-fires', 'ready');
  globalThis.__p3truthLoadedBcws = { collection: collection([bcRecord('V10885', 'Under Control')]), coverage: [-130, 45, -115, 55], fetchedAt: Date.now(), complete: true };
  globalThis.__p3truthLoadedNifc = { collection: collection([nifcBorder, nifcBurn]), envelope: null, fetchedAt: Date.now(), truncated: false };
  globalThis.__p3truthFireAreas = { areaOf: new Map([['nifc:2026-WANCP-000266', 'fa:x'], ['bcws:2026-V10885', 'fa:x']]) };
  try {
    const result = await withFetch(() => jsonResponse({}, 599), () => sources.fetchBcwsClaims(place(-121.05, 49.05, BORDER_BOX), signal()));
    // The Prescribed fire never enters the fire-area count: one area, the overlapping Border 2 pair.
    assert.deepEqual(result.claims.map((claim) => claim.text), [buildBcwsAreaPerimeterClaim(['Under Control']), buildFireAreaClaim(1)]);
  } finally {
    delete globalThis.__p3truthLoadedBcws;
    delete globalThis.__p3truthLoadedNifc;
    delete globalThis.__p3truthFireAreas;
    registry.setStatus('bcws-fires', 'loading');
    registry.setStatus('nifc-fires', 'loading');
  }
});
