/**
 * Deterministic stubs for the wildfire cluster's live upstreams.
 *
 * The Fire view reads four services at activation: NIFC WFIGS perimeters,
 * NOAA HMS smoke, SPC fire weather, and (when the 3D power context is on)
 * the live EIA plant points. Any spec that drives the Fire view end to end
 * needs all four pinned, or the assertions become a report on today's fire
 * season rather than on the application.
 *
 * These payloads were factored out of `tests/fire3d-mode.spec.ts` so the
 * view-contract matrix (tests/view-contracts.spec.ts) drives the same
 * hermetic world rather than a second, silently drifting copy. The values
 * are load-bearing for both callers: `fire3d-mode.spec.ts` asserts the
 * plant reporting period, and the smoke density classes map to the three
 * stylized volume heights.
 */

import type { BrowserContext, Page, Route } from '@playwright/test';
import type { MultiPolygon, Polygon } from 'geojson';
import { pointInPolygonGeometry } from '../src/util/point-in-polygon';
import { geometriesOverlap } from '../src/util/polygon-overlap';

/** A small axis-aligned polygon seated in the PNW envelope. */
export const PNW_POLYGON = (west: number, south: number) => ({
  type: 'Polygon' as const,
  coordinates: [
    [
      [west, south],
      [west + 0.6, south],
      [west + 0.6, south + 0.45],
      [west, south + 0.45],
      [west, south]
    ]
  ]
});

export const NIFC_STUB = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: {
        attr_IncidentTypeCategory: 'WF',
        poly_IncidentName: 'Synthetic Ridge',
        // DDM-P14-T07: the minimap's declared count filter
        // (`MINIMAP_ACTIVE_WILDFIRE_FILTER`/`MINIMAP_WILDFIRE_WHERE`) is
        // `attr_ActiveFireCandidate = 1`; both stub features are active so
        // the briefing's and the minimap's collection-read fast paths have
        // something real to count (the briefing's own rule counts every
        // type regardless of this field; see nifc-query-scope.spec.ts's
        // case-local addition of an inactive Prescribed-fire feature for
        // that proof).
        attr_ActiveFireCandidate: 1
      },
      geometry: PNW_POLYGON(-121.4, 44.6)
    },
    {
      type: 'Feature',
      properties: {
        attr_IncidentTypeCategory: 'WF',
        poly_IncidentName: 'Synthetic Butte',
        attr_ActiveFireCandidate: 1
      },
      geometry: PNW_POLYGON(-119.9, 46.1)
    }
  ]
};

export const HMS_STUB = {
  type: 'FeatureCollection',
  features: (
    [
      ['Light', -122.4, 44.2],
      ['Medium', -120.9, 45.2],
      ['Heavy', -119.4, 46.4]
    ] as const
  ).map(([density, west, south]) => ({
    type: 'Feature',
    properties: {
      Density: density,
      Satellite: 'GOES-WEST',
      Start: '2026230 1200',
      End_: '2026230 1800'
    },
    geometry: PNW_POLYGON(west, south)
  }))
};

export const PLANTS_STUB_FC = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: {
        Plant_Name: 'Synthetic Falls',
        PrimSource: 'hydroelectric',
        Total_MW: 24,
        Utility_Na: 'Synthetic Power',
        Period: '202502'
      },
      geometry: { type: 'Point', coordinates: [-120.5, 45.0] }
    }
  ]
};

// ---------------------------------------------------------------------------
// The BC Wildfire Service current perimeters (src/layers/bcws-fires.ts)
// ---------------------------------------------------------------------------

/** The name every BC Wildfire Service URL the app builds carries (`URLS.bcwsFirePerimeters`). */
const BCWS_SERVICE_NAME = 'BCWS_FirePerimeters_PublicView';

/** True for a request to the BC Wildfire Service current-perimeters service. */
export function isBcwsRequestUrl(url: string): boolean {
  return url.includes(`/${BCWS_SERVICE_NAME}/`);
}

/** A steady table with no perimeter in it: the quiet default, so no existing case gains a BC fire. */
export const BCWS_QUIET = { type: 'FeatureCollection', features: [] } as const;

/**
 * Answer one BC request as the app issues them (src/util/bcws-perimeter-read.ts):
 * a GET of the layer description (`.../FeatureServer/0?f=json`, answered with
 * the edit stamps of a finished reload that holds still, so the reload bracket
 * agrees) or a GET `f=geojson` read, answered with `collection`. Anything else
 * is a 400 ArcGIS-style envelope, never live.
 */
export async function fulfillBcws(route: Route, collection: unknown = BCWS_QUIET): Promise<void> {
  const request = route.request();
  const url = new URL(request.url());
  const json = (status: number, body: unknown): Promise<void> =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const unknown = (): Promise<void> => json(400, { error: { code: 400, message: 'Unknown test BCWS request' } });
  if (request.method() !== 'GET') await unknown();
  else if (url.pathname.endsWith('/FeatureServer/0') && url.searchParams.get('f') === 'json') {
    await json(200, { editingInfo: { schemaLastEditDate: 1793940086179, dataLastEditDate: 1793940092833 } });
  } else if (url.pathname.endsWith('/query') && url.searchParams.get('f') === 'geojson') await json(200, collection);
  else await unknown();
}

/** How a `gotoApp` boot answers the BC Wildfire Service. */
export type BcwsStubMode = 'fixture' | 'live';

const bcwsStubStates = new WeakMap<BrowserContext, { mode: BcwsStubMode }>();

/**
 * Route the BC Wildfire Service on the browser CONTEXT, the suite-wide
 * default `gotoApp` installs on every boot (the NIFC default's pattern):
 * fail-closed, answering with the quiet table, so no boot reaches the
 * Province. A spec's own `page.route` wins (Playwright checks Page routes
 * first). `live` passes every request through.
 */
export async function installDefaultBcwsStub(page: Page, mode: BcwsStubMode): Promise<void> {
  const context = page.context();
  const existing = bcwsStubStates.get(context);
  if (existing) {
    existing.mode = mode;
    return;
  }
  const state = { mode };
  bcwsStubStates.set(context, state);
  await context.route(
    (url) => isBcwsRequestUrl(url.href),
    async (route) => {
      if (state.mode === 'live') {
        await route.fallback();
        return;
      }
      await fulfillBcws(route);
    }
  );
}

/** Route every live wildfire-cluster upstream to a fixed payload. */
export async function stubWildfireFeeds(page: Page): Promise<void> {
  const fulfillJson = (route: Route, body: unknown): Promise<void> =>
    route.fulfill({
      status: 200,
      contentType: 'application/geo+json',
      body: JSON.stringify(body)
    });
  await page.route(
    (url) => url.href.includes('WFIGS_Interagency_Perimeters_Current'),
    (route) => fulfillNifcFeatures(route, NIFC_STUB.features)
  );
  // The BC perimeters beside them: the quiet table, so these feeds' counts stay NIFC's.
  await page.route(
    (url) => isBcwsRequestUrl(url.href),
    (route) => fulfillBcws(route)
  );
  await page.route(
    (url) => url.href.includes('NOAA_Satellite_Smoke_Detection'),
    (route) => fulfillJson(route, HMS_STUB)
  );
  await page.route(
    (url) => url.href.includes('SPC_firewx'),
    (route) => fulfillJson(route, { type: 'FeatureCollection', features: [] })
  );
  // The 3D power context's live EIA plants read stays hermetic in tests.
  await page.route(
    (url) => url.href.includes('Power_Plants_in_the_US'),
    (route) => fulfillJson(route, PLANTS_STUB_FC)
  );
}

// ---------------------------------------------------------------------------
// The suite-wide WFIGS default (DDM-P10-T13, S30D D1 item J12)
// ---------------------------------------------------------------------------

/** How a `gotoApp` boot answers the NIFC WFIGS current-perimeters service. */
export type NifcStubMode = 'fixture' | 'live';

/** The name every WFIGS current-perimeters URL the app builds carries (`URLS.nifcFires`). */
const NIFC_SERVICE_NAME = 'WFIGS_Interagency_Perimeters_Current';

/**
 * True for a request to the WFIGS current-perimeters service, and for no
 * other service of the same ArcGIS organisation (the RAWS registry and the
 * perimeter history share its host, so a host match would be too wide).
 */
export function isNifcRequestUrl(url: string): boolean {
  return url.includes(`/${NIFC_SERVICE_NAME}/`);
}

/** What the default stub served for one WFIGS request. */
export type NifcStubAnswer = 'features' | 'count' | 'rejected';

/** One WFIGS request the default stub answered. */
export interface NifcStubEntry {
  readonly method: string;
  readonly url: string;
  readonly answer: NifcStubAnswer;
}

interface NifcStubState {
  mode: NifcStubMode;
  /** Every WFIGS request the default stub answered in this context, in order. */
  readonly fulfilled: NifcStubEntry[];
}

const nifcStubStates = new WeakMap<BrowserContext, NifcStubState>();

/** Decode the spatial filters emitted by the app's WFIGS POSTs. */
function nifcPostFilter(form: URLSearchParams): MultiPolygon | Polygon | [number, number] | null {
  const geometry = form.get('geometry');
  if (!geometry) return null;
  switch (form.get('geometryType')) {
    case 'esriGeometryPolygon': {
      try {
        const { rings } = JSON.parse(geometry) as { rings?: number[][][] };
        if (!Array.isArray(rings) || !rings.length) return null;
        const coordinates: MultiPolygon['coordinates'] = [];
        // The app writes clockwise shells followed by their counterclockwise holes.
        for (const ring of rings) {
          if (!Array.isArray(ring) || ring.length < 4 || !ring.every((point) =>
            Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)
          )) return null;
          let area = 0;
          for (const [index, [x, y]] of ring.entries()) {
            const [nextX, nextY] = ring[(index + 1) % ring.length]!;
            area += x! * nextY! - nextX! * y!;
          }
          if (area < 0 || coordinates.length === 0) coordinates.push([ring]);
          else coordinates.at(-1)!.push(ring);
        }
        return { type: 'MultiPolygon', coordinates };
      } catch {
        return null;
      }
    }
    case 'esriGeometryEnvelope': {
      const [west, south, east, north, extra] = geometry.split(',').map(Number);
      if (extra !== undefined || ![west, south, east, north].every(Number.isFinite)) return null;
      return {
        type: 'Polygon',
        coordinates: [[[west!, south!], [east!, south!], [east!, north!], [west!, north!], [west!, south!]]]
      };
    }
    case 'esriGeometryPoint': {
      const [lng, lat, extra] = geometry.split(',').map(Number);
      return extra === undefined && Number.isFinite(lng) && Number.isFinite(lat) ? [lng!, lat!] : null;
    }
    default:
      return null;
  }
}

export function matchingNifcPostFeatures<T extends { geometry: MultiPolygon | Polygon }>(
  form: URLSearchParams,
  features: readonly T[]
): T[] | null {
  const filter = nifcPostFilter(form);
  if (!filter) return null;
  return features.filter(({ geometry }) => Array.isArray(filter)
    ? pointInPolygonGeometry(...filter, geometry)
    : geometriesOverlap(geometry, filter));
}

/**
 * Serve the app's WFIGS feature and count queries and reject unknown forms.
 *
 * GETs supply the viewport and briefing extent fixture. POSTs supply the
 * minimap count, the briefing's outline matches, or paged place readings.
 */
function classifyNifcRequest(route: Route, features: readonly { geometry: MultiPolygon | Polygon }[]): { answer: NifcStubAnswer; body?: unknown } {
  const request = route.request();
  const url = new URL(request.url());
  if (!url.pathname.endsWith('/query')) return { answer: 'rejected' };
  const geojson = url.searchParams.get('f') === 'geojson';
  if (request.method() === 'GET' && geojson) {
    if (url.searchParams.get('returnGeometry') === 'false') {
      const matches = matchingNifcPostFeatures(url.searchParams, features);
      const cap = Number(url.searchParams.get('resultRecordCount'));
      if (!matches || !Number.isInteger(cap) || cap <= 0) return { answer: 'rejected' };
      return { answer: 'features', body: {
        type: 'FeatureCollection',
        features: matches.slice(0, cap).map((feature) => ({ ...feature, geometry: null })),
        exceededTransferLimit: matches.length > cap
      } };
    }
    return { answer: 'features', body: { type: 'FeatureCollection', features } };
  }
  if (request.method() === 'POST') {
    const form = new URLSearchParams(request.postData() ?? '');
    if (form.get('returnCountOnly') === 'true') return { answer: 'count' };
    if (!geojson) return { answer: 'rejected' };
    const offset = form.get('resultOffset');
    const pageSize = form.get('resultRecordCount');
    const hasPageSize = pageSize !== null && /^[1-9]\d*$/.test(pageSize);
    const paged = form.get('returnGeometry') === 'true' && offset !== null && /^\d+$/.test(offset) && hasPageSize;
    const outline = form.get('returnGeometry') === 'false' && form.get('geometryType') === 'esriGeometryPolygon' &&
      offset === null && hasPageSize;
    if (!paged && !outline) return { answer: 'rejected' };
    const matches = matchingNifcPostFeatures(form, features);
    if (!matches) return { answer: 'rejected' };
    const start = Number(offset ?? 0);
    const end = start + Number(pageSize);
    const page = matches.slice(start, end).map((feature) => outline ? { ...feature, geometry: null } : feature);
    return { answer: 'features', body: { type: 'FeatureCollection', features: page, exceededTransferLimit: end < matches.length } };
  }
  return { answer: 'rejected' };
}

/** Serve the same records to the map, the place readings and the briefing. */
export async function fulfillNifcFeatures(
  route: Route,
  features: readonly { geometry: MultiPolygon | Polygon }[],
  onAnswer?: (answer: NifcStubAnswer) => void
): Promise<void> {
  const { answer, body } = classifyNifcRequest(route, features);
  onAnswer?.(answer);
  await route.fulfill({
    status: answer === 'rejected' ? 400 : 200,
    contentType: answer === 'features' ? 'application/geo+json' : 'application/json',
    body: JSON.stringify(answer === 'features' ? body : answer === 'count' ? { count: 0 } :
      { error: { code: 400, message: 'Unknown test WFIGS request' } })
  });
}

/**
 * Route the NIFC WFIGS current-perimeters service on the browser CONTEXT,
 * the suite-wide default `gotoApp` installs on every boot (J12). Since the
 * national region became the default camera (60c3a66), a Wildfire boot with
 * no WFIGS route of its own asked the live service for every current
 * perimeter in the contiguous United States, and the boot-idle seam waited
 * on that payload.
 *
 * Why the CONTEXT, for the same reasons as the NADM default in
 * `tests/helpers.ts` and `installBoundaryStubs` in `tests/tribal-fixtures.ts`:
 * a context handler covers a Page this suite never routed by hand, and
 * Playwright checks Page routes before Context routes, so a spec that
 * registers its own `page.route` for WFIGS (`stubWildfireFeeds` above, a
 * held request, a failure status, a per-framing count) wins over this
 * backstop whatever order the two were registered in. One consequence to
 * know: a page route that calls `route.fallback()` for a WFIGS request used
 * to put that request on the wire when no earlier page route claimed it;
 * it now reaches this stub instead. (`route.continue()` still goes straight
 * to the network.)
 *
 * `fixture` is FAIL-CLOSED: every WFIGS request is answered here and never
 * reaches the network. `classifyNifcRequest` handles feature and count queries. An
 * unrecognised WFIGS request gets a 400 ArcGIS-style error envelope,
 * `Unknown test WFIGS request`, rather than a live answer. Every answered
 * request is appended to the log `nifcStubLog` reads.
 *
 * `live` is the explicit opt-out: the same context route stays installed
 * and passes every request through (`route.fallback()`), so it reaches a
 * context route the spec registered earlier or, unrouted, the live
 * service. `tests/mode-switch-cost.spec.ts` opts out, because its recorded
 * baseline measured the live WFIGS reads.
 *
 * Idempotent per context: a second call only updates the mode, so a spec
 * that boots twice keeps one handler and one log.
 */
export async function installDefaultNifcStub(page: Page, mode: NifcStubMode): Promise<void> {
  const context = page.context();
  const existing = nifcStubStates.get(context);
  if (existing) {
    existing.mode = mode;
    return;
  }
  const state: NifcStubState = { mode, fulfilled: [] };
  nifcStubStates.set(context, state);
  await context.route(
    (url) => isNifcRequestUrl(url.href),
    async (route) => {
      if (state.mode === 'live') {
        await route.fallback();
        return;
      }
      await fulfillNifcFeatures(route, NIFC_STUB.features, (answer) => {
        state.fulfilled.push({ method: route.request().method(), url: route.request().url(), answer });
      });
    }
  );
}

/**
 * Every WFIGS request the suite-wide default answered in this page's
 * context, in order. The proof in `tests/boundary-stubs.spec.ts` compares it
 * with the page's own request stream, request by request (every minimap
 * count POST shares one URL, so a set of URLs would let one answered POST
 * hide an escaped one).
 */
export function nifcStubLog(page: Page): readonly NifcStubEntry[] {
  return nifcStubStates.get(page.context())?.fulfilled ?? [];
}

/**
 * Stub the deep terrain archive host (DR-083; the R2-backed Worker at
 * `URLS.terrainPmtilesDeep`, src/config/urls.ts) as unreachable, so a case
 * that boots the 3D Fire scene falls back to the bundled archive the
 * preview server already serves with byte ranges, deterministically and
 * offline, instead of streaming a real 6+ MB archive from Cloudflare.
 * `resolveFire3DTerrainUrl` (src/map/fire3d.ts) probes this host FIRST and
 * falls back silently on ANY probe failure, so a 404 here is the same
 * honest "no deep archive published" case the fallback ladder already
 * handles, not a new failure mode; `probeArchiveHeader` throws on a
 * non-`ok` response (src/util/pmtiles-probe.ts), so the fallback triggers
 * immediately rather than after a timeout.
 *
 * The Worker went LIVE on 2026-09-10: before that, every browser case
 * booting the scene got this fallback for free (the archive did not exist
 * yet to answer), which is why no case needed this stub until now. A case
 * that omits it now streams the real archive from Cloudflare instead,
 * which is slower, non-hermetic, and was the direct cause of an
 * intermittent failure in the RAWS station marker case (recorded
 * 2026-09-10/11): it also masks a corrupted BUNDLED archive fixture,
 * because the deep archive is tried first and would resolve successfully
 * over it.
 *
 * A handful of NODE-level cases in fire3d-mode.spec.ts model this host
 * directly (`stubDeepTerrainFetch`, answering with a real or deliberately
 * truncated header) to prove the depth-disclosure and probe-hardening
 * behavior; this is their browser-level opposite number, for every case
 * that only needs the scene to boot fast, offline, and on the bundled
 * archive.
 */
export async function stubDeepTerrainArchive(page: Page): Promise<void> {
  await page.route(
    '**/ddm-terrain.atniclimate.workers.dev/**',
    (route) => route.fulfill({ status: 404, body: 'not found' })
  );
}
