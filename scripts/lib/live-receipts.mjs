/**
 * Pure evaluators for the live verification (DDM-P0-T04, DDM-P0-T08).
 *
 * No network, no browser, no file I/O: the drivers (scripts/verify-live.mjs
 * and scripts/resolve-live-expectation.mjs) gather facts and these functions
 * decide, so every verdict is unit-tested offline
 * (tests/live-receipts.test.mjs). Two kinds of decision live here: the
 * per-check evaluators the live proof records, and resolveLiveExpectation,
 * which decides what the live site should be serving and whether that can be
 * checked at all. Receipts carry URLs, HTTP status,
 * byte counts, milliseconds, and status words only; no response bodies or
 * screenshots are needed for these verdicts. Public Tribal boundaries and
 * names are T0 and may appear in other diagnostic artifacts.
 */

/** The registry statuses that end a layer's activation (the catalog pill
 * carries one of these as a class; `loading` is the only non-terminal one).
 * `error` is the honest `unavailable`: terminal, but recorded as a warning
 * by evaluateLayers because an upstream outage is not a build failure. */
export const TERMINAL_STATUSES = new Set(['ready', 'degraded', 'error', 'no-data', 'zoom-in']);

const DEFAULTS = Object.freeze({
  base: 'https://atniclimate.github.io/dynamic-drought-module/',
  expectSha: '',
  expectNonce: '',
  out: 'live-receipt.json',
  summary: null,
  // An earlier receipt to compare layer health against. Optional: when it
  // is absent the driver records that the ready-to-unavailable regression
  // check was skipped rather than pretending it passed.
  previous: null,
  // Light mode: the propagation, seat, build-stamp, and PMTiles checks
  // only, with no browser at all. Cheap enough to run daily; see the
  // header of .github/workflows/verify-live.yml for what it gives up.
  light: false,
  // Pages propagation wait: the CDN can serve the previous build briefly
  // after deploy-pages returns, so the driver polls the referenced assets
  // for the expected SHA and nonce up to this long, at this interval.
  settleMs: 300_000,
  intervalMs: 15_000,
  // Every active layer pill must be terminal inside this ceiling after
  // boot. The longest per-layer runtime budget is 15 s (NIFC perimeters);
  // the ceiling leaves room for the software renderer and a slow upstream
  // while still catching a layer that never resolves.
  ceilingMs: 45_000,
});

const FLAGS = new Map([
  ['--base', ['base', 'string']],
  ['--expect-sha', ['expectSha', 'string']],
  ['--expect-nonce', ['expectNonce', 'string']],
  ['--out', ['out', 'string']],
  ['--summary', ['summary', 'string']],
  ['--previous', ['previous', 'string']],
  ['--light', ['light', 'flag']],
  ['--settle-ms', ['settleMs', 'int']],
  ['--interval-ms', ['intervalMs', 'int']],
  ['--ceiling-ms', ['ceilingMs', 'int']],
]);

/**
 * The accepted build nonces as a list.
 *
 * More than one run id can legitimately be live for one commit: a run that
 * published, a later run of the same commit that published again, and a
 * rerun of the first that has since failed all name the same bytes on Pages
 * only by coincidence of ordering, and only the site itself can say which
 * one it is serving. The resolver therefore hands over EVERY run that
 * published the head and this check accepts any member, recording which one
 * matched rather than guessing beforehand.
 */
export function expectedNonces(expect) {
  const raw = Array.isArray(expect?.nonces)
    ? expect.nonces
    : String(expect?.nonces ?? expect?.nonce ?? '').split(',');
  return raw.map((value) => String(value ?? '').trim()).filter((value) => value.length > 0);
}

export function parseArgs(argv) {
  const out = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i += 1) {
    const spec = FLAGS.get(argv[i]);
    if (!spec) throw new Error(`unknown argument ${argv[i]}`);
    const [key, kind] = spec;
    if (kind === 'flag') {
      out[key] = true;
      continue;
    }
    const raw = argv[i + 1];
    if (raw === undefined) throw new Error(`${argv[i]} needs a value`);
    if (kind === 'int') {
      const n = Number.parseInt(raw, 10);
      if (!Number.isFinite(n) || n < 0 || String(n) !== raw.trim()) {
        throw new Error(`${argv[i]} must be a non-negative integer`);
      }
      out[key] = n;
    } else {
      out[key] = raw;
    }
    i += 1;
  }
  if (!/^https?:\/\//.test(out.base)) throw new Error('--base must be an http(s) URL');
  if (!out.base.endsWith('/')) out.base += '/';
  // `--expect-nonce` takes one run id or a comma-separated set of them.
  out.expectNonces = expectedNonces({ nonce: out.expectNonce });
  if (!out.expectSha) {
    throw new Error('--expect-sha <sha> is required: the receipt asserts a named commit, never whatever Pages happens to serve');
  }
  return out;
}

export function evaluateStamp(stamp, expect) {
  const reasons = [];
  const nonces = expectedNonces(expect);
  let matchedNonce = null;
  if (!stamp || !stamp.sha) reasons.push('missing data-ddm-build-sha');
  else if (expect.sha && stamp.sha !== expect.sha) reasons.push(`sha ${stamp.sha} differs from expected ${expect.sha}`);
  if (!stamp || !stamp.nonce) reasons.push('missing data-ddm-build-nonce');
  else if (stamp.nonce === 'dev') reasons.push('nonce is the local fallback dev');
  else if (nonces.length > 0 && !nonces.includes(String(stamp.nonce))) {
    reasons.push(`nonce ${stamp.nonce} is none of the deploy runs that published this commit (${nonces.join(', ')})`);
  } else if (nonces.length > 0) {
    matchedNonce = String(stamp.nonce);
  }
  return { ok: reasons.length === 0, reasons, matchedNonce };
}

/**
 * The build stamp as a shipped script carries it.
 *
 * src/main.ts assigns `document.documentElement.dataset.ddmBuildSha` and
 * `.ddmBuildNonce` from vite's compile-time defines, so the values are
 * literals in the built chunk and can be read without a browser. That is
 * what makes the light scheduled check possible: propagation, seat, stamp,
 * and ranges over plain HTTP. When minification changes shape enough that
 * neither value can be read, the caller fails and the deep browser proof
 * takes over rather than the check passing on an absence.
 */
export function extractStamp(text) {
  const read = (property) => {
    const pattern = new RegExp(String.raw`ddmBuild${property}\s*[=:]\s*["'\`]([^"'\`]{1,80})["'\`]`);
    return pattern.exec(String(text ?? ''))?.[1] ?? null;
  };
  return { sha: read('Sha'), nonce: read('Nonce') };
}

export function selectLiveBuild(stamp, builds) {
  return builds.find((build) => build.nonces.length && evaluateStamp(stamp, build).ok) ?? null;
}

export function evaluateAssets(rows) {
  const reasons = rows.filter((r) => r.status !== 200).map((r) => `${r.status} ${r.url}`);
  if (rows.length === 0) reasons.push('index.html referenced no assets');
  return { ok: reasons.length === 0, reasons };
}

export const RANGE_BYTES = 16_384;

/**
 * One PMTiles archive's byte-range answer.
 *
 * The 206, the Content-Range, and the body length only prove the protocol:
 * a stale or coherently truncated archive at the same stable path answers
 * all three self-consistently. `row.localBytes` is the size of the same file
 * in the checkout of the commit under proof, and the TOTAL the
 * Content-Range names must equal it, so the archive the site serves is the
 * archive that build shipped and not last month's.
 */
function rangeHeaderReasons(row) {
  const reasons = [];
  if (row.status !== 206) reasons.push(`status ${row.status}`);
  const m = row.contentRange ? /^bytes 0-(\d+)\/(\d+)$/.exec(row.contentRange) : null;
  if (!m) reasons.push(`content-range ${row.contentRange ?? 'absent'}`);
  if (m && Number.isFinite(row.localBytes)) {
    const served = Number(m[2]);
    if (served !== row.localBytes) {
      reasons.push(`served archive is ${served} bytes, the checked-out ${row.name} is ${row.localBytes}`);
    }
    const expected = Math.min(RANGE_BYTES, row.localBytes);
    if (Number(m[1]) + 1 !== expected) reasons.push(`content-range ${row.contentRange}, expected ${expected} bytes from byte 0`);
  } else if (!Number.isFinite(row.localBytes)) {
    reasons.push(`the checked-out size of ${row.name} is unknown, so the served archive cannot be identified`);
  }
  return reasons;
}

export function evaluateRange(row) {
  const reasons = rangeHeaderReasons(row);
  if (reasons.length === 0) {
    const expected = Math.min(RANGE_BYTES, row.localBytes);
    if (row.bytes !== expected) reasons.push(`body ${row.bytes} bytes, range promised ${expected}`);
  }
  return { ok: reasons.length === 0, reasons };
}

export async function readRangeResponse(res, { name, url, localBytes }) {
  const row = {
    name, url, localBytes,
    status: res.status,
    contentRange: res.headers.get('content-range'),
    acceptRanges: res.headers.get('accept-ranges'),
    bytes: 0,
  };
  if (rangeHeaderReasons(row).length > 0) {
    await res.body?.cancel();
  } else if (res.body) {
    const expected = Math.min(RANGE_BYTES, localBytes);
    for await (const chunk of res.body) {
      row.bytes += chunk.byteLength;
      if (row.bytes > expected) break;
    }
  }
  return row;
}

/**
 * The layer keys each live boot must show a status pill for.
 *
 * Derived from the runtime, not invented here. `src/config/layers.ts`
 * marks five layers `defaultOn`: hillshade, nadm-drought, aiannh,
 * bia-reservations, and states. `src/state/url.ts` turns a URL into a boot
 * set three ways: an explicit `?layers=` list wins; otherwise a
 * `?cluster=` other than the default composes
 * `composeClusterIntent(cluster, horizon)` from
 * `src/state/cluster-service.ts`, which is every default-on key whose role
 * is NOT `surface` (hillshade, aiannh, bia-reservations, states: the
 * persistent reference set that survives a cluster switch) plus that
 * cluster's recipe for the horizon, `coActivateWith` partners expanded;
 * and a bare URL is the default-on set exactly. No boot below passes
 * `?layers=`, and none passes `?horizon=`, so every cluster boot composes
 * at the `current` horizon: wildfire is nifc-fires, bcws-fires and hms-smoke, heat is
 * heatrisk plus nws-alerts, enso is sst-anomaly plus tropical-cyclones, and drought (the bare
 * root boot) is the default-on set with its surface exchanged: the boots
 * name no region and no framing, which is the default United States
 * geography, where Drought's nadm-drought composes as its stand-in usdm
 * (`unitedStatesStandIns` in src/config/clusters.ts, DR-270).
 *
 * tests/live-receipts.test.mjs re-derives this table from those two config
 * files on every run, so a recipe or defaultOn change that this table does
 * not follow fails the unit suite rather than quietly letting the live
 * proof pass with a layer missing.
 */
const PERSISTENT_REFERENCE = ['hillshade', 'aiannh', 'bia-reservations', 'states'];
const WILDFIRE_BOOT = [...PERSISTENT_REFERENCE, 'nifc-fires', 'bcws-fires', 'hms-smoke'];
export const EXPECTED_BOOT_LAYERS = Object.freeze({
  root: [...PERSISTENT_REFERENCE, 'usdm'],
  wildfire: WILDFIRE_BOOT,
  heat: [...PERSISTENT_REFERENCE, 'heatrisk', 'nws-alerts'],
  enso: [...PERSISTENT_REFERENCE, 'sst-anomaly', 'tropical-cyclones'],
  // Both embed boots carry `?embed=true&cluster=wildfire`; embed changes
  // the chrome, not the composed layer set.
  'embed-1280': WILDFIRE_BOOT,
  'embed-390': WILDFIRE_BOOT,
});

/**
 * Judge one boot's layer pills.
 *
 * `options.expectedKeys` is that boot's row of EXPECTED_BOOT_LAYERS: a
 * layer that never carries a status is a failure, not an absence, because
 * the previous shape of this check only asked whether the pills it happened
 * to observe were terminal and so could pass with a layer missing
 * altogether. `options.previousStatuses` is the same boot's key-to-status
 * map from an earlier receipt against the SAME base; when it is absent the
 * caller records that the comparison was skipped.
 *
 * `error` stays a warning on its own, because an upstream outage is not a
 * build failure and the runtime is reporting it honestly. It stops being
 * only a warning when every active layer is `error` (nothing upstream is
 * that unlucky; that shape is the boot's own network or the build) or when
 * a layer that was `ready` last time is `error` now against the same site.
 */
export function evaluateLayers(rows, ceilingMs, options = {}) {
  const reasons = [];
  const warnings = [];
  const expected = [...(options.expectedKeys ?? [])];
  const seen = new Set(rows.map((r) => r.key));
  if (rows.length === 0) reasons.push('no layer pill carried a status');
  for (const key of expected) {
    if (!seen.has(key)) reasons.push(`expected layer ${key} never carried a status`);
  }
  for (const key of seen) {
    if (expected.length > 0 && !expected.includes(key)) {
      warnings.push(`${key} was active but is not in this boot's expected set`);
    }
  }
  let terminal = 0;
  let unavailable = 0;
  for (const r of rows) {
    if (r.disappeared) {
      reasons.push(`${r.key} was ${r.status ?? 'without status'} and then vanished from the catalog`);
    } else if (!r.status || !TERMINAL_STATUSES.has(r.status)) {
      reasons.push(`${r.key} still ${r.status ?? 'without status'} after ${r.settleMs} ms`);
    } else if (r.settleMs > ceilingMs) {
      terminal += 1;
      reasons.push(`${r.key} reached ${r.status} at ${r.settleMs} ms, over the ${ceilingMs} ms ceiling`);
    } else if (r.status === 'error') {
      terminal += 1;
      unavailable += 1;
      warnings.push(`${r.key} unavailable at ${r.settleMs} ms (upstream, not the build)`);
    } else {
      terminal += 1;
    }
  }
  if (terminal > 0 && unavailable === terminal) {
    reasons.push(
      `every active layer is unavailable (${unavailable} of ${terminal}); that is this boot's own network or build, not ${unavailable} simultaneous upstream outages`,
    );
  }
  const previous = options.previousStatuses ?? null;
  if (previous) {
    for (const r of rows) {
      if (r.status === 'error' && previous[r.key] === 'ready') {
        reasons.push(`${r.key} was ready in the previous receipt for this base and is unavailable now`);
      }
    }
  }
  return { ok: reasons.length === 0, reasons, warnings };
}

/**
 * The embed corner contract as of PR 54 (`da2efab`, 2026-08-31, owner
 * direction): MapLibre's compact attribution control was removed and the
 * map-information question-mark button became the embed's credits surface.
 * The license obligation is therefore discharged by that button, so the
 * proof is the inverse of what it was before:
 *
 *   - the satellite switcher is still the top hit at its own center;
 *   - the map-information button IS present in the embed and IS the top hit
 *     at its own center, so the credits are reachable in one interaction;
 *   - the removed attribution control has not come back.
 *
 * `infoHit` is absent from receipts written before this contract; treat a
 * missing hit as "not proved reachable" rather than silently passing.
 */
export function evaluateEmbedCorner(row) {
  const reasons = [];
  if (row.satHit !== 'satellite') reasons.push(`satellite control hit ${row.satHit ?? 'nothing'}`);
  if (row.infoBtnVisible !== true) {
    reasons.push('map-information button missing from the embed (no reachable credits surface)');
  } else if (row.infoHit !== 'map-information') {
    reasons.push(`map-information button is covered: its own center hit ${row.infoHit ?? 'nothing'}`);
  }
  if (row.attribHit === 'attribution') reasons.push('the removed attribution control is rendered again');
  return { ok: reasons.length === 0, reasons };
}

export function receiptOk(receipt) {
  return receipt.checks.length > 0 && receipt.checks.every((c) => c.ok);
}

/** Layer observations from a completed passing deep proof of this site. */
export function previousLayerStatuses(receipt, base) {
  if (receipt?.base !== base || receipt.mode !== 'deep' || receipt.diverged !== false
      || !Array.isArray(receipt.failed) || receipt.failed.length !== 0
      || !Array.isArray(receipt.checks) || !receipt.checks.every((check) => check?.ok === true)
      || !Array.isArray(receipt.boots)) return null;

  const bootNames = Object.keys(EXPECTED_BOOT_LAYERS);
  if (receipt.boots.length !== bootNames.length) return null;
  const byBoot = new Map();
  for (const boot of receipt.boots) {
    if (!bootNames.includes(boot?.name) || byBoot.has(boot.name)
        || !receipt.checks.some((check) => check.name === `layers:${boot.name}`)
        || !Array.isArray(boot.layers) || boot.layers.length === 0
        || boot.layers.some((layer) => !layer?.key || typeof layer.key !== 'string'
          || !TERMINAL_STATUSES.has(layer.status) || layer.disappeared)) return null;
    const statuses = Object.fromEntries(boot.layers.map(({ key, status }) => [key, status]));
    if (Object.keys(statuses).length !== boot.layers.length) return null;
    byBoot.set(boot.name, statuses);
  }
  return byBoot;
}

/** A crashed verifier must not inherit a light receipt or a successful stamp poll. */
export function evaluateVerificationReceipt(receipt, expected) {
  const invalid = { valid: false, verdict: 'fail' };
  if (!receipt || receipt.mode !== expected.mode || receipt.base !== expected.base
      || receipt.expectSha !== expected.sha || receipt.expectNonce !== expected.nonce
      || !Array.isArray(receipt.checks) || receipt.checks.length === 0
      || !receipt.checks.every((c) => c && typeof c.name === 'string' && typeof c.ok === 'boolean')
      || !Array.isArray(receipt.failed)) return invalid;
  const failed = receipt.checks.filter((c) => !c.ok).map((c) => c.name);
  const diverged = failed.some((name) => /^(stamp|propagation|seat):/.test(name));
  if (JSON.stringify(failed) !== JSON.stringify(receipt.failed)
      || receipt.diverged !== diverged
      || expected.exitCode !== (failed.length ? '1' : '0')) return invalid;
  // Every boot may fail before it reads a stamp. A SHA in the poll or in
  // the expected fields alone cannot prove which deployment served the bytes.
  const stamps = [receipt.assetStamp, ...(Array.isArray(receipt.boots) ? receipt.boots : [])];
  const observed = stamps.filter((stamp) => evaluateStamp(stamp, expected).ok);
  const nonces = new Set(observed.map((stamp) => String(stamp.nonce)));
  return {
    valid: true,
    verdict: diverged || !observed.length ? 'fail' : failed.length ? 'product' : 'pass',
    ...(nonces.size === 1 ? { observedNonce: String(observed[0].nonce) } : {}),
  };
}

export function renderSummary(receipt) {
  const lines = [];
  lines.push(`## Live verification: ${receiptOk(receipt) ? 'pass' : 'FAIL'}`);
  lines.push('');
  const matched = [...new Set((receipt.checks ?? []).map((c) => c.matchedNonce).filter(Boolean))];
  lines.push(
    `Mode \`${receipt.mode ?? 'deep'}\`. ` +
      `Base \`${receipt.base}\`; expected sha \`${receipt.expectSha || '(none)'}\`, ` +
      `nonce \`${receipt.expectNonce || '(non-dev)'}\`; propagation ${receipt.propagationMs ?? 'n/a'} ms.` +
      (matched.length ? ` Live nonce observed: \`${matched.join('`, `')}\`.` : ''),
  );
  lines.push('');
  lines.push('| Check | Verdict | Detail |');
  lines.push('| --- | --- | --- |');
  for (const c of receipt.checks) {
    const detail = [...c.reasons, ...(c.warnings ?? []).map((w) => `warning: ${w}`)].join('; ');
    lines.push(`| ${c.name} | ${c.ok ? 'pass' : 'FAIL'} | ${detail} |`);
  }
  for (const b of receipt.boots ?? []) {
    lines.push('');
    lines.push(
      `### Boot ${b.name}: \`${b.url}\` in ${b.bootMs ?? '?'} ms, sha \`${b.sha ?? '?'}\`, ` +
        `nonce \`${b.nonce ?? '?'}\`, page errors ${b.errors.length}`,
    );
    if (b.layers?.length) {
      lines.push('');
      lines.push('| Layer | Status | Settled (ms) |');
      lines.push('| --- | --- | --- |');
      for (const l of b.layers) lines.push(`| ${l.key} | ${l.status ?? '(none)'} | ${l.settleMs} |`);
    }
  }
  return lines.join('\n') + '\n';
}

/* ------------------------------------------------------------------ *
 * What to expect from the live site, and whether to expect it at all.
 * ------------------------------------------------------------------ */

/**
 * How long main's head may go without a successful deploy before the
 * difference between main and the live build counts as a divergence
 * rather than a release in progress. Publication runs the artifact gate
 * and deploy-pages; the candidate browser suite already ran in Validate.
 * 30 minutes leaves room for a slow runner and for Pages propagation
 * without letting a red or cancelled deploy sit unreported for a day.
 */
export const LIVE_COMPARE_GRACE_MS = 30 * 60 * 1000;

/**
 * How long a deploy run of main's head may sit unfinished before "a release
 * is under way" becomes "a release is stuck".
 *
 * A different question from the head grace above, and it was a defect to
 * answer both with 30 minutes. The head grace asks how long a commit may go
 * with no successful deploy; the deploy's OWN envelope is longer than that,
 * because a queued Pages deployment can outlast the head grace even when
 * its gate and publication are healthy. Keep a conservative bound of 60
 * minutes from the run's creation: past a deploy that is running late, short
 * of letting a run parked in `queued` or `waiting` keep the compare green
 * for a day.
 */
export const LIVE_INFLIGHT_STUCK_MS = 60 * 60 * 1000;

/** A deploy run that has not finished cannot be judged yet. */
function isFinished(run) {
  const status = String(run?.status ?? '');
  if (status) return status === 'completed';
  return Boolean(run?.conclusion);
}

/**
 * Did this run ever put a build on Pages?
 *
 * `gh run list` reports ONE row per run carrying the LATEST attempt's
 * conclusion, so a run that deployed on attempt 1 and was then re-run into
 * a failure reads as `failure` even though Pages is still correctly serving
 * what attempt 1 published. The caller asks the attempts API about exactly
 * those runs and passes `anyAttemptSucceeded`; the run id is the build
 * nonce either way, because vite.config.ts stamps `github.run_id`, which is
 * stable across attempts.
 */
function isPublished(run) {
  return run?.conclusion === 'success' || run?.anyAttemptSucceeded === true;
}

const parsedMs = (value) => {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? ms : null;
};

/**
 * When a deploy run was CREATED, in milliseconds, or null when its
 * timestamp cannot be read.
 *
 * createdAt is the only ordering key these functions use. `updatedAt`
 * moves whenever a run is re-run, so ordering by it lets an older run whose
 * rerun just failed outrank the newer run that actually published the head
 * (the wrong-nonce selection the 2026-08-29 review found). Creation order is
 * fixed once and describes the sequence releases were attempted in.
 */
export function createdMs(run) {
  return parsedMs(run?.createdAt);
}

/** Newest first by createdAt, then run id. */
function orderKey(run) {
  return { at: createdMs(run) ?? 0, id: Number(run?.databaseId) || 0 };
}

function newest(runs) {
  let best = null;
  let bestKey = null;
  for (const run of runs) {
    const key = orderKey(run);
    if (!best || key.at > bestKey.at || (key.at === bestKey.at && key.id > bestKey.id)) {
      best = run;
      bestKey = key;
    }
  }
  return best;
}

/**
 * The FIRST deploy run of a set, by creation. Used to floor the grace
 * period: the question is when this commit first entered a release, not
 * when someone last retried it. A run whose createdAt cannot be read has no
 * place in a creation ordering and is skipped.
 */
function oldest(runs) {
  let best = null;
  let bestAt = null;
  for (const run of runs) {
    const at = createdMs(run);
    if (at === null) continue;
    if (bestAt === null || at < bestAt) {
      best = run;
      bestAt = at;
    }
  }
  return best;
}

/** Every run of a set in creation order, oldest first, run id breaking ties. */
function byCreation(runs) {
  return [...runs].sort((a, b) => {
    const ka = orderKey(a);
    const kb = orderKey(b);
    return ka.at - kb.at || ka.id - kb.id;
  });
}

/**
 * An elapsed span that refuses to be negative.
 *
 * A committer date or a run createdAt can sit in the future (a skewed
 * clock, a rebase, a hand-written date). A negative age is smaller than any
 * grace period, so left alone it reads as "just started" at every
 * evaluation and the compare stays green until real time catches up. Zero
 * plus a warning says the timestamp is unusable instead of silently
 * trusting it.
 */
function ageSince(nowMs, thenMs, label) {
  const raw = nowMs - thenMs;
  if (raw >= 0) return { ms: raw, warning: null };
  return {
    ms: 0,
    warning: `${label} is ${asMinutes(-raw)} minutes in the future; its age was read as zero`,
  };
}

function toMs(value, label) {
  const ms = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  if (!Number.isFinite(ms)) throw new Error(`${label} is not a parseable timestamp`);
  return ms;
}

const asMinutes = (ms) => Math.max(0, Math.round(ms / 60_000));

/**
 * Decide what the live site should be serving, and whether that can be
 * checked right now (DDM-P0-T04).
 *
 * The post-deploy proof answers only "did the build this successful
 * deploy produced reach the CDN". The likelier divergence is a deploy
 * that never succeeded: a red browser shard, the `pages` concurrency
 * group cancelling a superseded run, or the freshness gate refusing an
 * obsolete rerun. No workflow_run success fires for any of those, so
 * nothing is verified, no issue opens, and the live site quietly keeps
 * serving an older commit. A scheduled compare asks the opposite
 * question: main's head is X, is X actually live?
 *
 * Pure: every fact is passed in (`input`), nothing is fetched or written.
 *
 * @param {object} input
 * @param {string} input.eventName `workflow_run`, `schedule`, or `workflow_dispatch`.
 * @param {?{id: (string|number), headSha: string, conclusion: ?string}} input.workflowRun
 *   The deploy run that raised a `workflow_run` event, else null.
 * @param {string} input.headSha Most recent Pages-input change on main.
 * @param {string[]} [input.equivalentHeadShas] The unchanged first-parent suffix of main,
 *   including headSha, latest first. A dispatch can publish any exact SHA in this set.
 * @param {(string|number)} input.headCommittedAt Committer date of that commit.
 * @param {Array<{databaseId: (string|number), headSha: string, conclusion: ?string,
 *   status: ?string, createdAt: ?string, updatedAt: ?string,
 *   anyAttemptSucceeded: ?boolean}>} input.deployRuns
 *   Recent deploy.yml runs for main, newest first or in any order.
 *   `conclusion` is the LATEST attempt's, so the caller sets
 *   `anyAttemptSucceeded` for a run whose earlier attempt published.
 * @param {(string|number)} input.now
 * @param {number} [input.graceMs] How long the HEAD may go with no
 *   successful deploy. Defaults to LIVE_COMPARE_GRACE_MS.
 * @param {number} [input.stuckMs] How long a DEPLOY RUN may sit unfinished
 *   before it is stuck rather than in flight. Defaults to
 *   LIVE_INFLIGHT_STUCK_MS.
 * @returns {{verdict: ('verify'|'in-flight'|'undeployed'), sha: string, nonce: string,
 *   nonces: string[], warnings: string[], reason: string}}
 *   `verify`: run the live proof against `sha`, accepting any build nonce in
 *   `nonces` (creation order, oldest first); `nonce` is the newest of them,
 *   the one the prose names.
 *   `in-flight`: a release is under way (or still inside the grace period);
 *   record the reason and stop, green, without touching issues.
 *   `undeployed`: main's head has no successful deploy and the grace period
 *   has passed; file the divergence and fail.
 */
export function resolveLiveExpectation(input) {
  const eventName = String(input?.eventName ?? '');
  if (!eventName) throw new Error('eventName is required');

  if (eventName === 'workflow_run') {
    const run = input?.workflowRun ?? null;
    if (!run || run.conclusion !== 'success' || !run.headSha || !run.id) {
      throw new Error(
        'a workflow_run event must carry a successful deploy run with a head sha and an id; the job condition should have skipped this run',
      );
    }
    return {
      verdict: 'verify',
      sha: String(run.headSha),
      nonce: String(run.id),
      nonces: [String(run.id)],
      builds: [{ sha: String(run.headSha), nonces: [String(run.id)] }],
      warnings: [],
      reason: `post-deploy proof: deploy run ${run.id} published ${run.headSha}`,
    };
  }
  if (eventName !== 'schedule' && eventName !== 'workflow_dispatch') {
    throw new Error(`unsupported event ${eventName}`);
  }

  const headSha = String(input?.headSha ?? '');
  if (!headSha) throw new Error('headSha is required for a scheduled or dispatched compare');
  const graceMs = Number.isFinite(input?.graceMs) ? Number(input.graceMs) : LIVE_COMPARE_GRACE_MS;
  const stuckMs = Number.isFinite(input?.stuckMs) ? Number(input.stuckMs) : LIVE_INFLIGHT_STUCK_MS;
  const nowMs = toMs(input?.now, 'now');
  const headMs = toMs(input?.headCommittedAt, 'headCommittedAt');
  const runs = Array.isArray(input?.deployRuns) ? input.deployRuns : [];
  const eligibleShas = new Set([...(input.equivalentHeadShas ?? []), headSha]);
  const eligibleRuns = runs.filter((run) => eligibleShas.has(run?.headSha));
  const forHead = eligibleRuns.filter((run) => run.headSha === headSha);

  // Every deploy that ever published main's head is an acceptable answer,
  // even when a later rerun is still running or has since failed: any of
  // those builds is bytes the CDN could legitimately be serving, and only
  // the site itself can say which. Selecting ONE run here is what let an
  // older run whose rerun had just failed outrank the newer run that
  // actually published (the 2026-08-29 review's wrong-nonce defect), so the
  // whole set travels to the verifier in creation order and the receipt
  // records the member that matched.
  const publishedRuns = byCreation(eligibleRuns.filter(isPublished));
  if (publishedRuns.length > 0) {
    // A run for equivalent inputs that has not concluded yet may
    // already have completed its deploy-pages step, in which case the site
    // is serving that run's nonce while the run list still calls it
    // unfinished. Excluding it made the site's honest answer a failure, so
    // an unfinished run for this head joins the accepted set. It cannot
    // cause a false pass in the other direction: the stamp only carries
    // that nonce if that run really did publish it.
    const stillRunning = eligibleRuns.filter((run) => !isFinished(run) && !isPublished(run));
    const accepted = byCreation([...publishedRuns, ...stillRunning]);
    const primaryRun = publishedRuns.at(-1);
    const bySha = new Map();
    for (const run of accepted) {
      if (!bySha.has(run.headSha)) bySha.set(run.headSha, { sha: run.headSha, nonces: [] });
      bySha.get(run.headSha).nonces.push(String(run.databaseId));
    }
    const builds = [...bySha.values()];
    const { sha, nonces } = bySha.get(primaryRun.headSha);
    const primary = String(primaryRun.databaseId);
    const tail = nonces.length > 1 ? ` (accepting any of ${nonces.join(', ')})` : '';
    const running = stillRunning.length
      ? `; deploy run ${stillRunning.map((run) => run.databaseId).join(', ')} for ${builds.length === 1 ? 'the same commit' : 'equivalent Pages inputs'} has not concluded and may already have replaced it`
      : '';
    return {
      verdict: 'verify',
      sha,
      nonce: primary,
      nonces,
      builds,
      warnings: [],
      reason: `${eventName} compare: ${sha === headSha ? 'main head' : 'equivalent Pages revision'} ${sha} was published by deploy run ${primary}${tail}${running}`,
    };
  }

  // An unfinished run is only a release under way for as long as the
  // in-flight bound, which is the DEPLOY's envelope and not the head's
  // grace. A deploy stuck in `queued`, `waiting` (an environment protection
  // rule), or `requested` would otherwise keep this compare green forever,
  // which is the silence DDM-P0-T04 exists to end. Measured from the RUN's
  // creation, not the commit's: the run is the thing that is stuck.
  const running = newest(eligibleRuns.filter((run) => !isFinished(run)));
  if (running) {
    const startedMs = createdMs(running);
    // An unreadable createdAt must not mean "started just now, wait
    // forever". An unfinished run whose start cannot be read is treated as
    // past the grace period: this workflow exists to end silence, so an
    // unusable timestamp resolves toward speaking, not toward waiting.
    if (startedMs === null) {
      return {
        verdict: 'undeployed',
        sha: headSha,
        nonce: '',
        nonces: [],
        warnings: [],
        reason: `main is ahead of the live build: no successful deploy of ${headSha}; deploy run ${running.databaseId} is ${running.status || 'unfinished'} and its start time (${running.createdAt ?? 'absent'}) could not be read, so its age cannot be bounded`,
      };
    }
    const started = ageSince(nowMs, startedMs, `deploy run ${running.databaseId} start time`);
    const warnings = started.warning ? [started.warning] : [];
    const note = started.warning ? ` (warning: ${started.warning})` : '';
    if (started.ms < stuckMs) {
      return {
        verdict: 'in-flight',
        sha: headSha,
        nonce: '',
        nonces: [],
        warnings,
        reason: `deploy run ${running.databaseId} for main head ${headSha} is ${running.status || 'not finished'}; there is nothing to compare yet${note}`,
      };
    }
    return {
      verdict: 'undeployed',
      sha: headSha,
      nonce: '',
      nonces: [],
      warnings,
      reason: `main is ahead of the live build: no successful deploy of ${headSha}; deploy run ${running.databaseId} has been ${running.status || 'unfinished'} for ${asMinutes(started.ms)} minutes, past the ${asMinutes(stuckMs)} minute in-flight bound${note}`,
    };
  }

  // Grace runs from the commit date, which a rebase or a backdated
  // committer date controls, so floor it by this head's FIRST deploy run:
  // a commit dated last year whose only deploy started two minutes ago is
  // two minutes into its release, not a year overdue. The oldest run, not
  // the newest: flooring by the newest would let every retry reset the
  // clock, so a head retried more often than the grace period would keep
  // this compare green for as long as someone kept pressing re-run.
  const warnings = [];
  const head = ageSince(nowMs, headMs, `the committer date of ${headSha}`);
  if (head.warning) warnings.push(head.warning);
  const firstAttemptMs = createdMs(oldest(forHead));
  let ageMs = head.ms;
  if (firstAttemptMs !== null) {
    const firstAttempt = ageSince(nowMs, firstAttemptMs, "this head's first deploy run start time");
    if (firstAttempt.warning) warnings.push(firstAttempt.warning);
    // A future committer date carries no information, so it must not floor
    // the age at zero and keep a long-failed head green: when the commit
    // clock is unusable the run clock is the whole answer.
    ageMs = head.warning ? firstAttempt.ms : Math.min(head.ms, firstAttempt.ms);
  }
  const note = warnings.length ? ` (warning: ${warnings.join('; ')})` : '';
  if (ageMs < graceMs) {
    return {
      verdict: 'in-flight',
      sha: headSha,
      nonce: '',
      nonces: [],
      warnings,
      reason: `main head ${headSha} is ${asMinutes(ageMs)} minutes old, inside the ${asMinutes(graceMs)} minute grace period, and has no successful deploy yet${note}`,
    };
  }

  const lastForHead = newest(forHead);
  const lastOverall = newest(runs);
  let tail;
  if (lastForHead) {
    tail = `latest deploy run ${lastForHead.databaseId} concluded ${lastForHead.conclusion || 'nothing'}`;
  } else if (lastOverall) {
    tail = `no deploy run for that commit was found; the newest deploy run ${lastOverall.databaseId} built ${lastOverall.headSha}`;
  } else {
    tail = 'no deploy run for main was found at all';
  }
  return {
    verdict: 'undeployed',
    sha: headSha,
    nonce: '',
    nonces: [],
    warnings,
    reason: `main is ahead of the live build: no successful deploy of ${headSha}, head for ${asMinutes(ageMs)} minutes; ${tail}${note}`,
  };
}
