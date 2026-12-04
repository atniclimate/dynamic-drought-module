/**
 * Dynamic Drought Module (DDM) Cross-Origin Resource Sharing (CORS) proxy.
 *
 * This Cloudflare Worker is a thin, stateless shim. It accepts requests at
 * `/proxy?url=<encoded_upstream_url>`, validates the upstream URL against a
 * small table of exact public agency read routes, forwards a minimal request,
 * returns the upstream bytes unchanged, and injects the CORS response headers
 * a browser needs to consume the body.
 *
 * The route table below covers only the exact AWDB, AgriMet, Hydromet, NWRFC,
 * USDM DSCI, USFS WHP, and NWS read operations used by the current DDM client.
 *
 * Anything outside the allow-list is rejected with 403 Forbidden.
 *
 * Hard rules from the project stewardship policy:
 *   - The Worker MUST NOT transform response bodies.
 *   - The Worker MUST NOT cache aggressively (default time-to-live 60 seconds;
 *     a cacheable pinned WHP exportImage tile can stay in the browser for a
 *     day because that map is a fixed 2023 product).
 *   - The Worker MUST NOT log request bodies, headers, or query strings.
 *   - The Worker MUST NOT add tracking, analytics, or telemetry collection.
 *   - The Worker MUST forward only normalized Accept plus its fixed User-Agent.
 *
 * Operational notes:
 *   - The upstream fetch is bounded by a 12 second timeout and a 16 MiB body limit.
 *   - Status-200 GET responses are stored in `caches.default` keyed by the
 *     upstream URL plus normalized Accept, so repeated reads within the
 *     time-to-live are served without mixing media-type variants.
 *   - Health check at `GET /healthz` returns a small JSON document with no
 *     allow-list enforcement, for uptime monitoring. It answers GET and its
 *     own preflight only, and every `/healthz` response advertises that same
 *     `GET, OPTIONS` set.
 *   - Preflight is route-validated, not blanket. An `OPTIONS` request is
 *     resolved against the same route policy the real request would meet: a
 *     preflight for an allow-listed `/proxy` target answers 204 with the
 *     allowed methods, allowed headers, and a 86400 second `Max-Age`; an
 *     unknown path answers 404; an off-route, over-length, or malformed target
 *     answers the same 403, 414, or 400 JSON error a GET would receive. Those
 *     refusals keep the CORS headers, but that is for non-browser callers and
 *     for debugging only: a browser whose preflight is refused reports a
 *     generic network error to page script and never exposes the status or the
 *     body. A blanket 204 for every path, which an earlier revision returned,
 *     made preflight the one method that skipped the allow-list.
 *   - Preflight is deliberately exempt from the rate limit below. It performs
 *     no upstream fetch, so it costs one URL parse and one table lookup, and
 *     throttling it would refuse the real request that follows rather than the
 *     traffic the limit exists to cap.
 *   - Abuse throttle (critical-review #4). An allow-listed CORS shim with no
 *     throttle is an open relay FOR the allow-listed hosts: anyone can drive
 *     arbitrary traffic through the deployer's Cloudflare account, at the
 *     deployer's cost and against the deployer's reputation with the upstream
 *     agency. Three guards keep it a shim without becoming a relay: a per-client
 *     rate limit via the platform Rate Limiting binding (fails OPEN if the
 *     binding is not configured, so a fork or local run still works); a request
 *     exact read-route policy and `url`-length cap; and honest pass-through of
 *     an upstream 429 with its Retry-After. None of this transforms bodies or
 *     adds state beyond the platform primitives, so the shim contract holds.
 */

// Each exact path maps to the query parameter names the DDM client sends on it
// (exact case). Any other name is refused, so a caller cannot bust the edge
// cache with junk parameters and push every request through to the agency.
const EXACT_PATHS_BY_HOST: ReadonlyMap<
  string,
  ReadonlyMap<string, ReadonlySet<string>>
> = new Map([
  [
    "wcc.sc.egov.usda.gov",
    new Map([
      [
        "/awdbRestApi/services/v1/data",
        new Set(["stationTriplets", "elements", "duration", "beginDate", "endDate"])
      ],
      [
        "/awdbRestApi/services/v1/stations",
        new Set(["stationTriplets", "activeOnly", "returnStationElements"])
      ]
    ])
  ],
  [
    "www.usbr.gov",
    new Map([
      ["/gp/agrimet/data_files/AgrimetSites.js", new Set<string>()],
      [
        "/pn-bin/webarccsv.pl",
        new Set(["parameter", "syer", "smnth", "sdy", "eyer", "emnth", "edy", "format"])
      ]
    ])
  ],
  [
    "www.nwrfc.noaa.gov",
    new Map([
      [
        "/water_supply/ws_report_csv.cgi",
        new Set(["Type", "Source", "Wyr", "WyrDate", "Flavor"])
      ]
    ])
  ],
  [
    "usdmdataservices.unl.edu",
    new Map([
      [
        "/api/StateStatistics/GetDSCI",
        new Set(["aoi", "startdate", "enddate", "statisticsType"])
      ],
      // The issuer's statistics per Tribal area (DR-271): the weekly percent of
      // area per category, and its Drought Severity and Coverage Index.
      [
        "/api/TribalStatistics/GetDroughtSeverityStatisticsByAreaPercent",
        new Set(["aoi", "startdate", "enddate", "statisticsType"])
      ],
      [
        "/api/TribalStatistics/GetDSCI",
        new Set(["aoi", "startdate", "enddate", "statisticsType"])
      ]
    ])
  ],
  [
    "imagery.geoplatform.gov",
    new Map([
      [
        "/iipp/rest/services/Fire_Aviation/USFS_EDW_RMRS_WildfireHazardPotentialClassified/ImageServer/exportImage",
        new Set([
          "bbox",
          "bboxSR",
          "imageSR",
          "size",
          "format",
          "transparent",
          "f",
          "interpolation"
        ])
      ]
    ])
  ]
]);

const NO_QUERY: ReadonlySet<string> = new Set();
const NWS_ALERTS_QUERY: ReadonlySet<string> = new Set(["point"]);

function queryNamesAllowed(upstreamUrl: URL, allowed: ReadonlySet<string>): boolean {
  for (const name of upstreamUrl.searchParams.keys()) {
    if (!allowed.has(name)) return false;
  }
  return true;
}

const NWS_POINT_PATH = /^\/points\/-?\d{1,2}(?:\.\d{1,4})?,-?\d{1,3}(?:\.\d{1,4})?$/;
const NWS_GRIDPOINT_PATH =
  /^\/gridpoints\/[a-z0-9]{3,4}\/-?\d+,-?\d+(?:\/(?:stations|forecast))?$/i;
const NWS_LATEST_OBSERVATION_PATH =
  /^\/stations\/[a-z0-9-]+\/observations\/latest$/i;

// The one image-export path serves 256x256 PNG tiles; any other size or format
// would let a caller ask the agency for arbitrarily large renders. ArcGIS reads
// parameter names case-insensitively, so keys are matched lower-cased.
const EXPORT_IMAGE_PINS: ReadonlyMap<string, string> = new Map([
  ["size", "256,256"],
  ["format", "png"]
]);

function exportImageQueryPinned(upstreamUrl: URL): boolean {
  for (const [name, value] of upstreamUrl.searchParams) {
    const pinned = EXPORT_IMAGE_PINS.get(name.toLowerCase());
    if (pinned !== undefined && value !== pinned) return false;
  }
  return true;
}

/** True only for an exact read route used by the current DDM runtime. */
export function isAllowedRoute(upstreamUrl: URL): boolean {
  const exactQuery = EXACT_PATHS_BY_HOST.get(upstreamUrl.hostname)?.get(
    upstreamUrl.pathname
  );
  if (exactQuery) {
    return (
      queryNamesAllowed(upstreamUrl, exactQuery) &&
      (!isExportImageRoute(upstreamUrl) || exportImageQueryPinned(upstreamUrl))
    );
  }
  if (upstreamUrl.hostname !== "api.weather.gov") return false;
  if (upstreamUrl.pathname === "/alerts/active") {
    return queryNamesAllowed(upstreamUrl, NWS_ALERTS_QUERY);
  }
  return (
    (NWS_POINT_PATH.test(upstreamUrl.pathname) ||
      NWS_GRIDPOINT_PATH.test(upstreamUrl.pathname) ||
      NWS_LATEST_OBSERVATION_PATH.test(upstreamUrl.pathname)) &&
    queryNamesAllowed(upstreamUrl, NO_QUERY)
  );
}

function isExportImageRoute(upstreamUrl: URL): boolean {
  return upstreamUrl.pathname.endsWith("/exportImage");
}

const USER_AGENT =
  "DDM-Proxy/0.1.0 (+https://github.com/atniclimate/dynamic-drought-module)";
const WORKER_REVISION = "2026-12-04-proxy-reliability-v9";

const UPSTREAM_TIMEOUT_MS = 12_000;
export const MAX_UPSTREAM_BYTES = 16 * 1024 * 1024;
const EDGE_CACHE_MAX_AGE_SECONDS = 60;
const EDGE_CACHE_CONTROL = `public, max-age=${EDGE_CACHE_MAX_AGE_SECONDS}`;
const CACHED_ORIGIN_CACHE_CONTROL = "X-DDM-Origin-Cache-Control";
const EXPORT_IMAGE_CACHE_CONTROL = "public, max-age=86400, immutable";

// Abuse-throttle bounds (critical-review #4). The rate limit itself lives in the
// platform binding (wrangler.toml [[ratelimits]]); these cap a single request's
// size so a hostile caller cannot force oversized upstream URLs. Every allowed
// route is a GET/HEAD read, so no request-body allowance is needed.
const MAX_UPSTREAM_URL_LENGTH = 2048;
const MAX_ACCEPT_LENGTH = 512;
const RATE_LIMIT_RETRY_AFTER_SECONDS = 60;

/**
 * Worker environment bindings. `RATE_LIMITER` is the platform Rate Limiting
 * binding declared in wrangler.toml. It is OPTIONAL on purpose: if a fork
 * removes the [[ratelimits]] stanza, or a local run does not provide it, the
 * throttle fails open rather than 500-ing every request. A repo-standard deploy
 * includes the stanza, so the limit is on by default.
 */
interface Env {
  RATE_LIMITER?: RateLimit;
}

// The methods the relay endpoint exposes. Used both as the advertised CORS
// value and as the RFC 9110 `Allow` header on a 405, so a caller that is
// refused learns what the endpoint would accept from the same response.
const PROXY_ALLOWED_METHODS = "GET, HEAD, OPTIONS";
// `/healthz` is a read of the Worker itself and never takes a body, so it
// answers GET and its preflight only. HEAD is deliberately not offered, and
// every `/healthz` response advertises this set rather than the relay's, so
// the endpoint never claims a method it will refuse.
const HEALTH_ALLOWED_METHODS = "GET, OPTIONS";

const HEALTH_CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Methods": HEALTH_ALLOWED_METHODS
};

const CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": PROXY_ALLOWED_METHODS,
  "Access-Control-Allow-Headers": "Accept",
  // Not CORS, but set wherever these are: relayed bytes are never to be sniffed.
  "X-Content-Type-Options": "nosniff"
};

// Headers from the upstream response that we deliberately do not pass through:
// `set-cookie` is dropped to avoid laundering session state, and connection /
// transfer-coding hop-by-hop headers are managed by the runtime.
const HEADERS_TO_STRIP_FROM_RESPONSE: ReadonlySet<string> = new Set([
  "set-cookie",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade"
]);

function jsonError(
  status: number,
  code: string,
  detail: string,
  extraHeaders?: Readonly<Record<string, string>>
): Response {
  return new Response(
    JSON.stringify({ error: code, detail }),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        ...CORS_HEADERS,
        ...extraHeaders
      }
    }
  );
}

/**
 * A successful preflight. Only reached once the request's path and, for
 * `/proxy`, its upstream target have passed the same route policy the real
 * request will meet, so a 204 here is a statement that the route is allowed.
 */
function preflightResponse(
  allowedMethods: string = PROXY_ALLOWED_METHODS
): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS_HEADERS,
      "Access-Control-Allow-Methods": allowedMethods,
      "Access-Control-Max-Age": "86400"
    }
  });
}

function healthResponse(): Response {
  const body = JSON.stringify({
    status: "ok",
    worker: "ddm-proxy",
    revision: WORKER_REVISION,
    ts: new Date().toISOString()
  });
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...HEALTH_CORS_HEADERS
    }
  });
}

/**
 * Build the minimal upstream Request. Only normalized Accept and the fixed
 * identifying User-Agent are forwarded. Host is derived from the URL by the
 * Workers runtime; no inbound authentication, forwarding, or browser metadata
 * crosses the proxy boundary.
 */
// The Accept values the DDM client actually sends (NWS, the DSCI JSON read, a
// tile). Collapsing to this fixed set keeps Accept from being a free-form
// cache-busting key; anything else is forwarded as */*.
const ACCEPT_VARIANTS: readonly string[] = [
  "application/geo+json, application/json",
  "application/json",
  "image/png"
];

export function normalizeAccept(inbound: Request): string {
  const accept = inbound.headers.get("Accept")?.toLowerCase() ?? "";
  if (accept.length > MAX_ACCEPT_LENGTH) return "*/*";
  return (
    ACCEPT_VARIANTS.find((variant) => accept.includes(variant.split(",")[0])) ??
    "*/*"
  );
}

/**
 * Rate-limit key for one client. An IPv6 home connection usually owns a whole
 * /64, so keying on the full address would let it rotate past the limit.
 */
export function rateLimitKey(clientIp: string): string {
  // IPv4 (and an IPv4-mapped IPv6 form) is keyed on the whole address.
  if (!clientIp.includes(":") || clientIp.includes(".")) return clientIp;
  const [head, tail = ""] = clientIp.toLowerCase().split("::", 2);
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const groups = [
    ...headGroups,
    ...Array<string>(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill("0"),
    ...tailGroups
  ];
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

export function buildUpstreamRequest(
  inbound: Request,
  upstreamUrl: URL
): Request {
  const upstreamHeaders = new Headers({ Accept: normalizeAccept(inbound) });
  upstreamHeaders.set("User-Agent", USER_AGENT);

  return new Request(upstreamUrl.toString(), {
    method: inbound.method,
    headers: upstreamHeaders,
    // Redirects are NOT followed automatically: the runtime would chase a 3xx
    // Location to any host, bypassing the allow-list (a server-side request
    // forgery amplification). `fetchUpstreamWithTimeout` follows redirects
    // manually, re-validating each hop's host against the allow-list.
    redirect: "manual"
  });
}

/**
 * Build the response we send back to the browser, given the upstream response.
 * Headers are copied with the strip-list applied; CORS headers are injected;
 * the body is passed through unchanged. Cacheable WHP images get a day in
 * the browser. Other responses keep upstream `Cache-Control` if present or
 * get a short default time-to-live.
 */
export function buildClientResponse(upstream: Response, upstreamUrl: URL): Response {
  const responseHeaders = new Headers();
  for (const [name, value] of upstream.headers) {
    const normalizedName = name.toLowerCase();
    if (
      HEADERS_TO_STRIP_FROM_RESPONSE.has(normalizedName) ||
      normalizedName.startsWith("access-control-")
    ) {
      continue;
    }
    responseHeaders.set(name, value);
  }
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    responseHeaders.set(name, value);
  }
  if (
    isExportImageRoute(upstreamUrl) &&
    (upstream.headers.get("Content-Type") ?? "").startsWith("image/") &&
    permitsEdgeCaching(upstream)
  ) {
    // WHP is a fixed 2023 map and the tile query is pinned, so a browser
    // never needs to ask the Worker twice for the same tile. Image bodies
    // only: ArcGIS reports some failures as 200 with a JSON error body.
    responseHeaders.set("Cache-Control", EXPORT_IMAGE_CACHE_CONTROL);
  } else if (!responseHeaders.has("Cache-Control")) {
    responseHeaders.set("Cache-Control", EDGE_CACHE_CONTROL);
  }
  // Pass an upstream 429 through honestly (critical-review #4): keep its status
  // and its Retry-After so the client backs off, and supply a default hint if
  // the upstream omitted one. A 429 is not `ok`, so it is never cached below.
  if (upstream.status === 429 && !responseHeaders.has("Retry-After")) {
    responseHeaders.set("Retry-After", String(RATE_LIMIT_RETRY_AFTER_SECONDS));
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders
  });
}

/**
 * Parse the `url` query parameter and validate it. Returns the parsed URL on
 * success, or a Response describing the failure.
 */
export function parseAndValidateUpstream(request: Request): URL | Response {
  const requestUrl = new URL(request.url);
  const targets = requestUrl.searchParams.getAll("url");
  if (targets.length !== 1 || targets[0] === "") {
    return jsonError(
      400,
      targets.length === 0 ? "missing_url" : "invalid_url_count",
      "Exactly one non-empty 'url' query parameter is required."
    );
  }
  const target = targets[0];

  // Cap the upstream URL length before parsing (critical-review #4). An
  // allow-listed read endpoint never needs a multi-kilobyte URL; a very long
  // one is either malformed or an attempt to smuggle an oversized query.
  if (target.length > MAX_UPSTREAM_URL_LENGTH) {
    return jsonError(
      414,
      "url_too_long",
      `Query parameter 'url' exceeds the ${MAX_UPSTREAM_URL_LENGTH}-character limit.`
    );
  }

  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(target);
  } catch {
    return jsonError(
      400,
      "invalid_url",
      "Query parameter 'url' is not a valid URL."
    );
  }

  if (upstreamUrl.protocol !== "https:") {
    return jsonError(
      400,
      "unsupported_scheme",
      "Only https upstream URLs are supported."
    );
  }

  if (upstreamUrl.username !== "" || upstreamUrl.password !== "") {
    return jsonError(
      400,
      "credentials_not_allowed",
      "Upstream URLs must not contain credentials."
    );
  }

  if (upstreamUrl.port !== "") {
    return jsonError(
      400,
      "port_not_allowed",
      "Upstream URLs must use the default HTTPS port."
    );
  }

  // One request, one edge-cache slot: no fragment, one parameter order, no repeated name.
  upstreamUrl.hash = "";
  upstreamUrl.searchParams.sort();
  const names = [...upstreamUrl.searchParams.keys()];
  if (new Set(names).size !== names.length) {
    return jsonError(
      400,
      "repeated_query_name",
      "Upstream URLs must not repeat a query parameter name."
    );
  }

  if (!isAllowedRoute(upstreamUrl)) {
    return jsonError(
      403,
      "route_not_allowed",
      `Upstream route '${upstreamUrl.hostname}${upstreamUrl.pathname}' is not on the proxy allow-list.`
    );
  }

  return upstreamUrl;
}

// Maximum redirect hops to follow before failing closed.
const MAX_REDIRECT_HOPS = 5;

/**
 * Fetch the upstream with a hard timeout, following redirects MANUALLY so each
 * complete URL is re-validated against the exact route table. The final body is
 * buffered up to MAX_UPSTREAM_BYTES before the timer is cleared, so the deadline
 * covers DNS, headers, redirects, and body consumption. Rebuilding a Response from that
 * ArrayBuffer preserves the exact bytes without interpreting them.
 */
export async function fetchUpstreamWithTimeout(
  upstreamRequest: Request,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new DOMException("Upstream request timed out.", "TimeoutError")
      ),
    timeoutMs
  );
  try {
    let request = upstreamRequest;
    for (let hop = 0; ; hop++) {
      const resp = await fetchImpl(request, { signal: controller.signal });
      const isRedirect = resp.status >= 300 && resp.status < 400;
      const location = isRedirect ? resp.headers.get("location") : null;
      if (!location) {
        let body: ArrayBuffer | null = null;
        if (request.method.toUpperCase() !== "HEAD" && resp.body !== null) {
          let byteLength = 0;
          const bounded = resp.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, output) {
              byteLength += chunk.byteLength;
              if (byteLength > MAX_UPSTREAM_BYTES) {
                throw new RangeError(`Upstream response exceeds ${MAX_UPSTREAM_BYTES} bytes.`);
              }
              output.enqueue(chunk);
            }
          }), { signal: controller.signal });
          try {
            body = await new Response(bounded).arrayBuffer();
          } catch (error) {
            controller.abort(error);
            throw error;
          }
        }
        return new Response(body, {
          status: resp.status,
          statusText: resp.statusText,
          headers: resp.headers
        });
      }
      if (hop >= MAX_REDIRECT_HOPS) {
        await resp.body?.cancel();
        return jsonError(
          508,
          "too_many_redirects",
          "Upstream exceeded the redirect hop limit."
        );
      }
      let next: URL;
      try {
        next = new URL(location, request.url);
      } catch {
        await resp.body?.cancel();
        return jsonError(
          502,
          "invalid_redirect",
          "Upstream returned a redirect with an invalid Location."
        );
      }
      if (
        next.protocol !== "https:" ||
        next.username !== "" ||
        next.password !== "" ||
        next.port !== "" ||
        !isAllowedRoute(next)
      ) {
        await resp.body?.cancel();
        return jsonError(
          403,
          "redirect_not_allowed",
          `Upstream redirected to '${next.hostname}${next.pathname}', which is not on the proxy allow-list.`
        );
      }
      await resp.body?.cancel();
      const followHeaders = new Headers(request.headers);
      request = new Request(next.toString(), {
        method: request.method,
        headers: followHeaders,
        redirect: "manual"
      });
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Build the cache key for one normalized representation. Caching is keyed on
 * the upstream URL plus Accept so a response that varies by media type cannot
 * be served to a different client representation.
 */
export function buildCacheKey(upstreamUrl: URL, accept: string): Request {
  const cacheUrl = new URL(upstreamUrl.toString());
  cacheUrl.searchParams.append("__ddm_accept", accept);
  return new Request(cacheUrl.toString(), {
    method: "GET",
    headers: { Accept: accept }
  });
}

function isCacheableMethod(method: string): boolean {
  return method.toUpperCase() === "GET";
}

/**
 * Respect upstream directives that forbid shared caching. Successful public
 * responses may be cached, but their edge lifetime is capped separately.
 */
export function permitsEdgeCaching(response: Response): boolean {
  if (response.status !== 200) return false;
  const vary = (response.headers.get("Vary") ?? "")
    .split(",")
    .map((value) => value.trim());
  if (vary.includes("*")) return false;

  const directives = (response.headers.get("Cache-Control") ?? "")
    .toLowerCase()
    .split(",")
    .map((directive) => directive.trim());
  return !directives.some((directive) => {
    const [rawName, rawValue] = directive.split("=", 2);
    const name = rawName?.trim();
    if (name === "no-store" || name === "no-cache" || name === "private") {
      return true;
    }
    return (
      (name === "max-age" || name === "s-maxage") &&
      Number(rawValue?.replaceAll('"', "")) === 0
    );
  });
}

function edgeCacheMaxAge(response: Response): number {
  const directives = (response.headers.get("Cache-Control") ?? "")
    .toLowerCase()
    .split(",")
    .map((directive) => directive.trim());

  for (const directiveName of ["s-maxage", "max-age"] as const) {
    const directive = directives.find((candidate) => {
      const [name] = candidate.split("=", 1);
      return name?.trim() === directiveName;
    });
    if (directive === undefined) continue;
    const [, rawValue] = directive.split("=", 2);
    const normalizedValue = rawValue?.trim().replaceAll('"', "") ?? "";
    if (!/^\d+$/.test(normalizedValue)) continue;
    return Math.min(
      EDGE_CACHE_MAX_AGE_SECONDS,
      Number.parseInt(normalizedValue, 10)
    );
  }

  return EDGE_CACHE_MAX_AGE_SECONDS;
}

/**
 * Build the copy stored in caches.default. An internal marker retains the
 * client Cache-Control for cache hits. The edge lifetime follows upstream
 * freshness and is capped at 60 seconds.
 */
export function prepareResponseForEdgeCache(
  response: Response,
  upstream: Response = response
): Response {
  const headers = new Headers(response.headers);
  headers.set(
    CACHED_ORIGIN_CACHE_CONTROL,
    headers.get("Cache-Control") ?? EDGE_CACHE_CONTROL
  );
  headers.set(
    "Cache-Control",
    `public, max-age=${edgeCacheMaxAge(upstream)}`
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

/**
 * Restore the upstream-facing response header on a cache hit. A missing marker
 * identifies an entry written by an older Worker revision, which must be
 * bypassed so the 60-second ceiling is not silently inherited.
 */
export function restoreResponseFromEdgeCache(
  response: Response
): Response | null {
  const originCacheControl = response.headers.get(
    CACHED_ORIGIN_CACHE_CONTROL
  );
  if (originCacheControl === null) return null;

  const headers = new Headers(response.headers);
  headers.set("Cache-Control", originCacheControl);
  headers.delete(CACHED_ORIGIN_CACHE_CONTROL);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    // Health endpoint: no allow-list check, no upstream fetch, no caching.
    // Its preflight is answered because `GET /healthz` is an allowed route.
    if (url.pathname === "/healthz") {
      if (method === "OPTIONS") {
        return preflightResponse(HEALTH_ALLOWED_METHODS);
      }
      if (method !== "GET") {
        return jsonError(
          405,
          "method_not_allowed",
          "The /healthz endpoint accepts GET only.",
          { Allow: HEALTH_ALLOWED_METHODS, ...HEALTH_CORS_HEADERS }
        );
      }
      return healthResponse();
    }

    if (url.pathname !== "/proxy") {
      return jsonError(
        404,
        "not_found",
        "Unknown path. Use /proxy?url=<encoded_upstream_url> or /healthz."
      );
    }

    // Preflight for the relay endpoint, validated against the route policy
    // rather than answered blindly. A browser preflight carries the same `url`
    // parameter the real request will carry, so an allow-listed target still
    // gets its 204 and nothing the client legitimately does breaks; an
    // off-route, off-host, over-length, or malformed target gets exactly the
    // rejection the GET would get. The refusal keeps its CORS headers for
    // non-browser callers and for debugging, NOT for page script: a browser
    // whose preflight fails raises a generic network error and never exposes
    // the status or the body. Without this check OPTIONS would be the one
    // method that answers for any path, which is not "works only for
    // allowlisted routes". No upstream fetch happens on any preflight path.
    if (method === "OPTIONS") {
      const preflightTarget = parseAndValidateUpstream(request);
      return preflightTarget instanceof Response
        ? preflightTarget
        : preflightResponse();
    }

    // The current DDM routes are reads. Reject every mutating method to keep
    // this shim incapable of submitting state changes to an allowed agency.
    if (method !== "GET" && method !== "HEAD") {
      return jsonError(
        405,
        "method_not_allowed",
        "The /proxy endpoint accepts GET, HEAD, and OPTIONS.",
        { Allow: PROXY_ALLOWED_METHODS }
      );
    }

    // Per-client rate limit (critical-review #4). Keyed on the real client IP
    // Cloudflare attaches at the edge. Fails OPEN when the binding is absent so
    // a fork or local run without the [[ratelimits]] stanza still serves. Only
    // real proxy calls are limited; the health check above is exempt so uptime
    // monitors are never throttled.
    if (env.RATE_LIMITER) {
      const clientIp = request.headers.get("CF-Connecting-IP") ?? "unknown";
      const { success } = await env.RATE_LIMITER.limit({ key: rateLimitKey(clientIp) });
      if (!success) {
        return jsonError(
          429,
          "rate_limited",
          "Too many proxy requests from this client; slow down and retry.",
          { "Retry-After": String(RATE_LIMIT_RETRY_AFTER_SECONDS) }
        );
      }
    }

    const upstreamOrError = parseAndValidateUpstream(request);
    if (upstreamOrError instanceof Response) {
      return upstreamOrError;
    }
    const upstreamUrl: URL = upstreamOrError;

    const cache = caches.default;
    const cacheable = isCacheableMethod(method);
    const cacheKey = buildCacheKey(upstreamUrl, normalizeAccept(request));

    if (cacheable) {
      const cached = await cache.match(cacheKey).catch(() => undefined);
      if (cached !== undefined) {
        const restored = restoreResponseFromEdgeCache(cached);
        if (restored !== null) return restored;
      }
    }

    let upstreamResponse: Response;
    try {
      const upstreamRequest = buildUpstreamRequest(request, upstreamUrl);
      upstreamResponse = await fetchUpstreamWithTimeout(
        upstreamRequest,
        UPSTREAM_TIMEOUT_MS
      );
    } catch (err: unknown) {
      const isAbort =
        err instanceof Error &&
        (err.name === "AbortError" || err.name === "TimeoutError");
      if (isAbort) {
        return jsonError(
          504,
          "upstream_timeout",
          `Upstream did not respond within ${UPSTREAM_TIMEOUT_MS} milliseconds.`
        );
      }
      const message =
        err instanceof Error ? err.message : "Unknown fetch failure.";
      return jsonError(502, "upstream_unreachable", message);
    }

    const clientResponse = buildClientResponse(upstreamResponse, upstreamUrl);

    // Cache only status-200 idempotent reads. We clone before handing back so
    // the body stream can be consumed twice (once by the cache, once by the
    // client). `ctx.waitUntil` lets the cache write outlive the response.
    if (
      cacheable &&
      permitsEdgeCaching(upstreamResponse)
    ) {
      const responseToCache = prepareResponseForEdgeCache(
        clientResponse.clone(),
        upstreamResponse
      );
      ctx.waitUntil(cache.put(cacheKey, responseToCache).catch(() => undefined));
    }

    return clientResponse;
  }
};
