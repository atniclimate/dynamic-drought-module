import { test, expect, type Page, type Route } from './offline-test';

import { URLS } from '../src/config/urls';
import { gotoApp, layerPill, waitForLayerSettled } from './helpers';
import { BOUNDARY_HOSTS, boundaryStubLog, isBoundaryRequestUrl } from './tribal-fixtures';
import { NIFC_STUB, isNifcRequestUrl, nifcStubLog } from './wildfire-fixtures';

/**
 * DDM-P1-T08 acceptance, part one: no boot this suite drives through
 * `gotoApp` issues a request to the Census AIANNH or BIA AIAN-LAR services.
 *
 * SCOPE, stated plainly. This file proves the shells `gotoApp` drives, by
 * observation. It does NOT observe the handful of boots that navigate
 * themselves (a Pages subpath mount, an iframe host page, the island-aborted
 * pre-mount window, a framed studio document, three embed boots that assert
 * zero island requests): those answer from their own
 * `routeAllTribalFixtures` handlers, so their requests never enter the
 * suite-wide stub's log and cannot be checked here.
 * `tests/boundary-boot-inventory.test.mjs` covers them statically, by
 * requiring each to be recorded AND to install a stub of its own. The two
 * files together are the coverage claim; neither is it alone.
 *
 * The proof is a comparison, not a hope. `page.on('request')` records every
 * request the page issued to either host, and `boundaryStubLog` records every
 * request the suite-wide stub in `gotoApp` actually answered
 * (tests/tribal-fixtures.ts). A URL in the first list and not the second is a
 * request the glob patterns missed, which would have left the browser and
 * reached a sovereign-geography service; the assertion names it. A boot that
 * asked for nothing at all is also a failure, because a stub that is never
 * exercised proves nothing.
 *
 * The shells are the distinct `gotoApp` boot paths: the bare Brief door, a
 * hazard-cluster boot, the console, the wildfire cluster inside an embed
 * (which routes to the console door and so does mount the catalog), the brief
 * embed (which never mounts the catalog island, so it has no status pills to
 * read), and the phone viewport. Where the catalog exists, the two boundary
 * pills must reach `live`, which can only happen from the fixture body: a
 * request that escaped to a live agency would be answered by that agency, and
 * a request that was neither stubbed nor answered would settle
 * `unavailable`.
 *
 * Nothing here asserts against live geometry, and nothing here can retain it:
 * the synthetic bodies are hand-authored rectangles with obviously synthetic
 * names (hard rule 1; see the NON-REDISTRIBUTION GUARD in
 * `src/layers/aiannh.ts`).
 */

/** Start recording every request this page makes to either boundary host. */
function watchBoundaryRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (isBoundaryRequestUrl(url)) seen.push(url);
  });
  return seen;
}

/**
 * Every boundary request this page made was answered by the suite-wide stub,
 * and the boot really did make some.
 *
 * The comparison POLLS. `page.on('request')` fires when the request is
 * issued, before the route handler runs and appends to the log, so a
 * debounced viewport refresh that is in flight at assertion time would sit in
 * `seen` and not yet in the log, and a straight comparison would report it as
 * an escape with a very alarming message. Polling lets the log catch up; a
 * request that genuinely left the browser never appears in it at all, so the
 * poll times out and still names the URL.
 */
async function expectNothingEscaped(page: Page, seen: readonly string[]): Promise<void> {
  expect(
    seen.length,
    'this shell asked neither boundary service, so the stub proved nothing'
  ).toBeGreaterThan(0);
  await expect
    .poll(
      () => {
        const answered = new Set(boundaryStubLog(page));
        return seen.filter((url) => !answered.has(url));
      },
      {
        message:
          'these requests were not answered by the suite-wide stub and reached a live sovereign-geography service',
        timeout: 15_000
      }
    )
    .toEqual([]);
  const answered = boundaryStubLog(page);
  for (const host of BOUNDARY_HOSTS) {
    expect(
      answered.some((url) => url.includes(host)),
      `the stub answered nothing for ${host}`
    ).toBe(true);
  }
}

/** Wait until the stub has answered at least one request per host. */
async function waitForBothServices(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        BOUNDARY_HOSTS.every((host) =>
          boundaryStubLog(page).some((url) => url.includes(host))
        ),
      { message: 'the boot never reached both boundary services', timeout: 30_000 }
    )
    .toBe(true);
}

/** The shells that mount the catalog, so their boundary pills are readable. */
const CATALOG_SHELLS = [
  { name: 'the bare Brief door', query: '' },
  { name: 'the wildfire cluster', query: '?cluster=wildfire' },
  { name: 'the console', query: '?view=console' },
  // An embed carrying cluster= routes to the console door (the two-doors
  // rule), so unlike the brief embed below it does mount the catalog.
  { name: 'the wildfire cluster in an embed', query: '?embed=true&cluster=wildfire' }
] as const;

test.describe('every suite boot answers the boundary queries from synthetic fixtures', () => {
  for (const shell of CATALOG_SHELLS) {
    test(`${shell.name}: nothing reaches the live services and both pills read live`, async ({
      page
    }) => {
      const seen = watchBoundaryRequests(page);
      await gotoApp(page, shell.query);

      for (const key of ['aiannh', 'bia-reservations'] as const) {
        await waitForLayerSettled(page, key);
        await expect(layerPill(page, key)).toHaveText('live');
      }
      await expectNothingEscaped(page, seen);
    });
  }

  test('the brief embed: nothing reaches the live services with no catalog island at all', async ({
    page
  }) => {
    const seen = watchBoundaryRequests(page);
    await gotoApp(page, '?embed=true');
    // A brief embed never mounts the island (headroom C1), so there are no
    // status pills; the boundary layers still activate through the shared
    // toggle command, which is what the request stream shows.
    await expect(page.locator('#app')).toHaveClass(/\bembed\b/);
    await expect(page.locator('input[data-layer-key]')).toHaveCount(0);
    await waitForBothServices(page);
    await expectNothingEscaped(page, seen);
  });
});

test.describe('the phone shell answers the boundary queries from synthetic fixtures', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the phone console: nothing reaches the live services and both pills read live', async ({
    page
  }) => {
    const seen = watchBoundaryRequests(page);
    await gotoApp(page, '?view=console');

    for (const key of ['aiannh', 'bia-reservations'] as const) {
      await waitForLayerSettled(page, key);
      await expect(layerPill(page, key)).toHaveText('live');
    }
    await expectNothingEscaped(page, seen);
  });
});

test.describe('the documented escape hatch stays explicit', () => {
  test('boundaries: empty serves the honest live-zero collection, still without a live request', async ({
    page
  }) => {
    const seen = watchBoundaryRequests(page);
    await gotoApp(page, '?view=console', { boundaries: 'empty' });

    for (const key of ['aiannh', 'bia-reservations'] as const) {
      await waitForLayerSettled(page, key);
    }
    await expect(layerPill(page, 'aiannh')).toHaveText(
      'no features returned for this view (Census-defined Tribal areas only)'
    );
    await expect(layerPill(page, 'bia-reservations')).toHaveText(
      'no features returned for this view (AIAN-LAR does not cover every Tribal Nation)'
    );
    await expectNothingEscaped(page, seen);
  });
});

/**
 * J12 (DDM-P10-T13): the NIFC WFIGS current-perimeters default.
 *
 * Since the national region became the default camera (60c3a66), a Wildfire
 * boot with no WFIGS route of its own asked the live service for every
 * current perimeter in the contiguous United States. `gotoApp` now answers
 * WFIGS from a fail-closed CONTEXT stub (`installDefaultNifcStub`,
 * tests/wildfire-fixtures.ts) unless the call passes `nifc: 'live'`.
 *
 * The proof is the same comparison as the boundary proof above, made per
 * REQUEST rather than per URL: every minimap count POST shares the one URL
 * `.../query`, so a set of URLs would let one answered POST cover an escaped
 * one. Each request the page issued (`METHOD url`) must be matched by its
 * own entry in `nifcStubLog`. It polls for the same reason: the `request`
 * event fires before the context handler appends to the log.
 */

/** Start recording every WFIGS request this page issues, as `METHOD url`. */
function watchNifcRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (isNifcRequestUrl(url)) seen.push(`${request.method()} ${url}`);
  });
  return seen;
}

/** The requests in `seen` that no entry of the default stub's log answered. */
function unansweredNifcRequests(page: Page, seen: readonly string[]): string[] {
  const answered = new Map<string, number>();
  for (const entry of nifcStubLog(page)) {
    const key = `${entry.method} ${entry.url}`;
    answered.set(key, (answered.get(key) ?? 0) + 1);
  }
  const escaped: string[] = [];
  for (const key of seen) {
    const left = answered.get(key) ?? 0;
    if (left > 0) {
      answered.set(key, left - 1);
    } else {
      escaped.push(key);
    }
  }
  return escaped;
}

/** The boot sent WFIGS requests, and the default stub answered every one of them. */
async function expectNoWfigsEscaped(page: Page, seen: readonly string[]): Promise<void> {
  await expect
    .poll(() => seen.length, {
      message: 'this boot sent no WFIGS request, so the default stub proved nothing',
      timeout: 15_000
    })
    .toBeGreaterThan(0);
  await expect
    .poll(() => unansweredNifcRequests(page, seen), {
      message:
        'these WFIGS requests were not answered by the suite-wide default stub and reached the live service',
      timeout: 15_000
    })
    .toEqual([]);
}

test.describe('every suite boot answers the NIFC WFIGS service from a deterministic fixture', () => {
  test('the default fixture answers scoped WFIGS feature POSTs', async ({ page }) => {
    await gotoApp(page, '?layers=places');
    const queryUrl = `${URLS.nifcFires}/query?f=geojson`;
    const pageFields = { returnGeometry: 'true', resultOffset: '0', resultRecordCount: '1' };
    const post = (form: Record<string, string>) => page.evaluate(async ({ url, fields }) => {
      const response = await fetch(url, { method: 'POST', body: new URLSearchParams(fields) });
      return { status: response.status, json: await response.json() };
    }, { url: queryUrl, fields: form });
    const envelope = { geometryType: 'esriGeometryEnvelope', geometry: '-122,44,-119,47' };
    const butte = NIFC_STUB.features[1]!;

    const first = await post({ ...envelope, ...pageFields });
    expect(first).toMatchObject({ status: 200, json: { features: [NIFC_STUB.features[0]], exceededTransferLimit: true } });
    const last = await post({ ...envelope, ...pageFields, resultOffset: '1' });
    expect(last).toMatchObject({ status: 200, json: { features: [butte], exceededTransferLimit: false } });

    const point = await post({ ...pageFields, geometryType: 'esriGeometryPoint', geometry: '-119.6,46.3' });
    expect(point).toMatchObject({ status: 200, json: { features: [butte], exceededTransferLimit: false } });
    const outline = { geometryType: 'esriGeometryPolygon', geometry: JSON.stringify({ rings: [[
      [-120, 46], [-120, 47], [-119, 47], [-119, 46], [-120, 46]
    ]] }) };
    const scoped = await post({ ...outline, ...pageFields });
    expect(scoped).toMatchObject({ status: 200, json: { features: [butte], exceededTransferLimit: false } });
    const attributes = await post({ ...outline, returnGeometry: 'false', resultRecordCount: '50' });
    expect(attributes).toMatchObject({ status: 200, json: { features: [{ ...butte, geometry: null }] } });

    const count = await post({ ...envelope, returnCountOnly: 'true' });
    expect(count).toEqual({ status: 200, json: { count: 0 } });
    const unknown = await post({ ...envelope, geometryType: 'unknown', ...pageFields });
    expect(unknown).toMatchObject({ status: 400, json: { error: { message: 'Unknown test WFIGS request' } } });
  });

  test('a bare national Wildfire boot issues no live WFIGS request', async ({ page }) => {
    const seen = watchNifcRequests(page);
    // No page route for WFIGS and no region pin: the national default camera.
    await gotoApp(page, '?cluster=wildfire');

    // The perimeter layer parsed the fixture body (two synthetic polygons),
    // which only a `features` answer of the right shape can produce.
    await waitForLayerSettled(page, 'nifc-fires');
    await expect(layerPill(page, 'nifc-fires')).toHaveText('live');
    await expectNoWfigsEscaped(page, seen);
    expect(
      nifcStubLog(page).some((entry) => entry.method === 'GET' && entry.answer === 'features'),
      'the default stub never answered the perimeter layer GET'
    ).toBe(true);
    expect(
      nifcStubLog(page).filter((entry) => entry.answer === 'rejected'),
      'the default stub rejected a WFIGS request the app issues'
    ).toEqual([]);
  });

  test('a Brief-door Wildfire commit answers the layer and any minimap counts from the fixture', async ({
    page
  }) => {
    const seen = watchNifcRequests(page);
    // The desktop Brief door keeps the minimap outside the console view, so
    // committing Wildfire can send the minimap's per-framing count POSTs as
    // well as the layer GET. How many POSTs go out depends on whether the
    // layer settled first (its loaded collection answers a covered framing
    // with no request), so this asserts no count, only that none escaped.
    await gotoApp(page);
    const wildfire = page.locator('.shell-cluster-btn[data-cluster="wildfire"]');
    await wildfire.click();
    await expect(wildfire).toHaveAttribute('aria-pressed', 'true');
    await expectNoWfigsEscaped(page, seen);
    expect(
      nifcStubLog(page).filter((entry) => entry.answer === 'rejected'),
      'the default stub rejected a WFIGS request the app issues'
    ).toEqual([]);
  });

  test('nifc: live passes WFIGS through to a route the spec registered, and the default never does', async ({
    page
  }) => {
    // A CONTEXT route registered BEFORE any `gotoApp` call, the stand-in for
    // the live agency. While the default is active it never answers (a
    // context route registered later is checked first); once the boot opts
    // out, the default's pass-through hands every request to it, so this
    // test never puts a WFIGS request on the wire either way.
    let sentinelAnswers = 0;
    await page.context().route(
      (url) => isNifcRequestUrl(url.href),
      (route: Route) => {
        sentinelAnswers += 1;
        return route.fulfill({
          status: 200,
          contentType: 'application/geo+json',
          body: JSON.stringify(NIFC_STUB)
        });
      }
    );

    await gotoApp(page, '?cluster=wildfire');
    await expect
      .poll(() => nifcStubLog(page).length, {
        message: 'the default stub answered no WFIGS request on the routine boot'
      })
      .toBeGreaterThan(0);
    expect(sentinelAnswers, 'the spec route answered while the default was active').toBe(0);

    await gotoApp(page, '?cluster=wildfire', { nifc: 'live' });
    await expect
      .poll(() => sentinelAnswers, {
        message: 'the opted-out boot never reached the route the spec registered'
      })
      .toBeGreaterThan(0);
  });
});
