/**
 * The fetch budget spans the body (src/util/fetch.ts).
 *
 * Codex 2026-09-10 finding S2: `fetchWithBudget` clears its timer and drops
 * the master abort listener the moment headers arrive, so a caller that then
 * reads the body (`.json()`, `.text()`, `.arrayBuffer()`) against a server
 * that answered 200 and stalled hangs with no timeout and no cancel, and its
 * layer stays `loading` forever. `fetchBufferedWithBudget` and
 * `fetchJsonWithBudget` keep the controller armed until the body resolves.
 *
 * Two kinds of case. The behaviour cases pin the two helpers: a stalled body
 * is cut off by the budget and the stream is cancelled; an abort of the
 * owning signal after headers cancels the read; a fast body passes through
 * with the same status, headers and bytes, so a caller's `.ok` and `.status`
 * taxonomy is untouched by the migration. The inventory case is the
 * regression guard: no file under `src/` may pair `fetchWithBudget(` with a
 * body read, which is enforced by allowing no caller of `fetchWithBudget(` at
 * all (the two streaming readers, hydromet and the PMTiles probe, own their
 * controllers and never call it). Against the tree before the migration the
 * inventory case fails on 28 call sites in 20 files.
 *
 * It registers no Playwright tests: it runs under `node --test` beside the
 * other `*.test.mjs` files, wired into `check:all`.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { getEventListeners } from 'node:events';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  fetchBufferedWithBudget,
  fetchJsonWithBudget,
  fetchSharedJsonWithBudget,
  isFetchTimeout,
  sleepUnlessAborted,
  US_STATES_SHARED_KEY
} from '../src/util/fetch.ts';
import { parseUsStates } from '../src/util/geojson-checks.ts';

test('the shared State reader retries malformed outlines and retains valid pole coordinates', async (t) => {
  const outlines = (geometry) => ({
    type: 'FeatureCollection',
    features: [{
      type: 'Feature', properties: { STUSPS: 'WA', NAME: 'Washington' },
      geometry
    }]
  });
  const polygon = (latitude) => [[[-182, -90], [-181, latitude], [-180, 90], [-182, -90]]];
  let body = outlines({ type: 'Polygon', coordinates: [[]] });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(body));
  const read = () => fetchSharedJsonWithBudget(
    US_STATES_SHARED_KEY, '/states', null, new AbortController().signal, 1000, parseUsStates
  );
  const rejects = await Promise.allSettled([read(), read()]);
  assert.deepEqual(rejects.map(({ status }) => status), ['rejected', 'rejected']);
  assert.equal(fetch.mock.callCount(), 1);
  body = outlines({ type: 'Polygon', coordinates: polygon(90.01) });
  await assert.rejects(read(), /malformed feature/);
  body = outlines({ type: 'MultiPolygon', coordinates: [polygon(0), polygon(-90.01)] });
  await assert.rejects(read(), /malformed feature/);
  body = outlines({ type: 'MultiPolygon', coordinates: [polygon(0)] });
  const valid = await read();
  assert.deepEqual(valid, body);
  assert.equal(await read(), valid);
  assert.equal(fetch.mock.callCount(), 4);
});

test('the State parser accepts an empty collection', () => {
  const empty = { type: 'FeatureCollection', features: [] };
  assert.equal(parseUsStates(empty), empty);
});

test('completed sleeps release their abort listeners', async () => {
  const controller = new AbortController();
  for (let i = 0; i < 20; i += 1) await sleepUnlessAborted(0, controller.signal);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('aborted sleeps resolve early and release their timers and listeners', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const pending = sleepUnlessAborted(10_000, controller.signal);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  controller.abort();
  await pending;
  await sleepUnlessAborted(10_000, controller.signal);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

const encoder = new TextEncoder();

/**
 * A fetch stub whose response body is a stream the test controls. `chunks`
 * are enqueued at start; the stream closes only when `close` is true, so a
 * `close: false` body models a server that sent headers and then stalled.
 * `cancelled` resolves when the consumer cancels the stream.
 */
function stubFetch({ status = 200, headers = {}, chunks = [], close = true } = {}) {
  let noteCancelled;
  const cancelled = new Promise((resolve) => {
    noteCancelled = resolve;
  });
  let noteHeaders;
  const headersReturned = new Promise((resolve) => {
    noteHeaders = resolve;
  });
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        if (close) controller.close();
      },
      cancel() {
        noteCancelled();
      }
    });
    const nullBody = status === 204 || status === 205 || status === 304;
    const response = new Response(nullBody ? null : body, { status, headers });
    noteHeaders();
    return response;
  };
  return { fetchImpl, cancelled, headersReturned, calls };
}

async function withFetch(stub, run) {
  const original = globalThis.fetch;
  globalThis.fetch = stub.fetchImpl;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function raced(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

test('fetchBufferedWithBudget: a stalled body is cut off by the budget and the stream is cancelled', async () => {
  const stub = stubFetch({ chunks: ['{"partial":'], close: false });
  await withFetch(stub, async () => {
    const request = fetchBufferedWithBudget('/stalled.json', null, null, 40);
    await assert.rejects(raced(request, 2000, 'the budgeted read'), { name: 'AbortError' });
    await raced(stub.cancelled, 2000, 'stream cancel');
  });
});

test('fetchJsonWithBudget: a stalled body is cut off by the budget and the stream is cancelled', async () => {
  const stub = stubFetch({ chunks: ['{"partial":'], close: false });
  await withFetch(stub, async () => {
    const request = fetchJsonWithBudget('/stalled.json', null, null, 40);
    await assert.rejects(raced(request, 2000, 'the budgeted read'), { name: 'AbortError' });
    await raced(stub.cancelled, 2000, 'stream cancel');
  });
});

test('fetchBufferedWithBudget: an abort of the owning signal after headers cancels the read', async () => {
  const stub = stubFetch({ chunks: ['{"partial":'], close: false });
  await withFetch(stub, async () => {
    const master = new AbortController();
    const request = fetchBufferedWithBudget('/stalled.json', null, master.signal, 10_000);
    await raced(stub.headersReturned, 2000, 'headers');
    master.abort();
    await assert.rejects(raced(request, 2000, 'the aborted read'), { name: 'AbortError' });
    await raced(stub.cancelled, 2000, 'stream cancel');
  });
});

test('fetchJsonWithBudget: an abort of the owning signal after headers cancels the read', async () => {
  const stub = stubFetch({ chunks: ['{"partial":'], close: false });
  await withFetch(stub, async () => {
    const master = new AbortController();
    const request = fetchJsonWithBudget('/stalled.json', null, master.signal, 10_000);
    await raced(stub.headersReturned, 2000, 'headers');
    master.abort();
    await assert.rejects(raced(request, 2000, 'the aborted read'), { name: 'AbortError' });
    await raced(stub.cancelled, 2000, 'stream cancel');
  });
});

// B7: a budget timeout is told apart from a cancel and from a failure, while it
// stays an AbortError by name for the callers that retry a helper abort.
test('a budget timeout is a FetchTimeoutError (an AbortError by name); a cancel and a failure are not', async () => {
  for (const [label, read] of [
    ['buffered', (signal, ms) => fetchBufferedWithBudget('/stalled.json', null, signal, ms)],
    ['json', (signal, ms) => fetchJsonWithBudget('/stalled.json', null, signal, ms)]
  ]) {
    const stalledBody = stubFetch({ chunks: ['{"partial":'], close: false });
    await withFetch(stalledBody, async () => {
      const err = await raced(read(null, 40), 2000, `${label} timeout`).catch((e) => e);
      assert.equal(err.name, 'AbortError', label);
      assert.equal(isFetchTimeout(err), true, `${label}: a stalled body is a timeout`);
      await raced(stalledBody.cancelled, 2000, 'stream cancel');
    });

    // Headers never arrive: fetch itself rejects when the budget aborts it.
    const noHeaders = {
      fetchImpl: (url, init) =>
        new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        })
    };
    await withFetch(noHeaders, async () => {
      const err = await raced(read(null, 40), 2000, `${label} header timeout`).catch((e) => e);
      assert.equal(isFetchTimeout(err), true, `${label}: a header stall is a timeout`);
    });

    // The owner cancels mid-body: a cancel, never a timeout.
    const cancelled = stubFetch({ chunks: ['{"partial":'], close: false });
    await withFetch(cancelled, async () => {
      const master = new AbortController();
      const request = read(master.signal, 10_000);
      await raced(cancelled.headersReturned, 2000, 'headers');
      master.abort();
      const err = await raced(request, 2000, `${label} cancel`).catch((e) => e);
      assert.equal(err.name, 'AbortError', label);
      assert.equal(isFetchTimeout(err), false, `${label}: a cancel is not a timeout`);
    });

    // A failure keeps its own error.
    await withFetch(stubFetch({ status: 503, chunks: ['{}'] }), async () => {
      const err = await read(null, 5000).catch((e) => e);
      if (label === 'json') assert.match(err.message, /HTTP 503/);
      assert.equal(isFetchTimeout(err), false);
    });
  }
});

test('fetchSharedJsonWithBudget: a timed-out transport rejects its consumer as a timeout, and a leaving consumer is a cancel', async () => {
  const stalled = stubFetch({ chunks: ['{"partial":'], close: false });
  await withFetch(stalled, async () => {
    const err = await raced(
      fetchSharedJsonWithBudget('b7-timeout', '/stalled.json', null, new AbortController().signal, 40),
      2000,
      'shared timeout'
    ).catch((e) => e);
    assert.equal(isFetchTimeout(err), true);
  });
  const waiting = stubFetch({ chunks: ['{"partial":'], close: false });
  await withFetch(waiting, async () => {
    const consumer = new AbortController();
    const request = fetchSharedJsonWithBudget('b7-cancel', '/stalled.json', null, consumer.signal, 10_000);
    await raced(waiting.headersReturned, 2000, 'headers');
    consumer.abort();
    const err = await raced(request, 2000, 'shared cancel').catch((e) => e);
    assert.equal(err.name, 'AbortError');
    assert.equal(isFetchTimeout(err), false);
    await raced(waiting.cancelled, 2000, 'stream cancel');
  });
});

test('the SPC read gives timeout, cancel and failure three outcomes; upstreamNote words a timeout as not answering in time', async () => {
  const { registerHooks } = await import('node:module');
  const { existsSync } = await import('node:fs');
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier.startsWith('.') &&
        !/\.[a-z]+$/i.test(specifier) &&
        typeof context.parentURL === 'string' &&
        context.parentURL.endsWith('.ts') &&
        existsSync(fileURLToPath(new URL(`${specifier}.ts`, context.parentURL)))
      ) {
        return nextResolve(`${specifier}.ts`, context);
      }
      return nextResolve(specifier, context);
    }
  });
  const { FetchTimeoutError } = await import('../src/util/fetch.ts');
  const { fetchSpcFireOutlookClaims, upstreamNote } = await import('../src/impact/sources.ts');
  const service = 'The NOAA Storm Prediction Center Day 1-8 Fire Weather Outlook';
  assert.equal(upstreamNote(new FetchTimeoutError(1), service), `${service} did not answer in time.`);
  assert.equal(upstreamNote(new Error('boom'), service), `${service} did not respond.`);

  const context = { lngLat: { lng: -120, lat: 45 }, title: 'Test place' };
  const originalWarn = console.warn;
  const run = async (fetchImpl, signal) => {
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const result = await withFetch({ fetchImpl }, () => fetchSpcFireOutlookClaims(context, signal));
      return { result, warnings };
    } finally {
      console.warn = originalWarn;
    }
  };

  const timedOut = await run(async () => { throw new FetchTimeoutError(1); }, new AbortController().signal);
  assert.equal(timedOut.result.ok, false);
  assert.equal(timedOut.result.note, `${service} did not answer in time.`);
  assert.equal(timedOut.warnings.length, 1, 'a timeout logs once');
  assert.match(timedOut.warnings[0], /did not answer in time/);

  const failed = await run(async () => { throw new TypeError('network'); }, new AbortController().signal);
  assert.equal(failed.result.note, `${service} did not respond.`);
  assert.equal(failed.warnings.length, 1);
  assert.match(failed.warnings[0], /failed/);

  const master = new AbortController();
  const cancelled = await run(async () => {
    master.abort();
    throw new DOMException('Aborted', 'AbortError');
  }, master.signal);
  assert.deepEqual(cancelled.result, { claims: [], ok: false });
  assert.equal(cancelled.warnings.length, 0, 'a cancel logs nothing');
});

test('an already-aborted owning signal never reaches fetch', async () => {
  const stub = stubFetch({ chunks: ['{}'] });
  await withFetch(stub, async () => {
    const master = new AbortController();
    master.abort();
    await assert.rejects(fetchBufferedWithBudget('/x.json', null, master.signal, 1000), {
      name: 'AbortError'
    });
    await assert.rejects(fetchJsonWithBudget('/x.json', null, master.signal, 1000), {
      name: 'AbortError'
    });
    assert.equal(stub.calls.length, 0);
  });
});

test('fetchBufferedWithBudget: a fast body passes through with the same status, headers and bytes', async () => {
  const stub = stubFetch({
    status: 206,
    headers: { 'content-type': 'application/json', 'x-probe': 'kept' },
    chunks: ['{"features":', '[1,2,3]}']
  });
  await withFetch(stub, async () => {
    const response = await raced(
      fetchBufferedWithBudget('/fast.json', { cache: 'no-store' }, null, 5000),
      2000,
      'the fast read'
    );
    assert.equal(response.status, 206);
    assert.equal(response.ok, true);
    assert.equal(response.headers.get('x-probe'), 'kept');
    assert.deepEqual(await response.json(), { features: [1, 2, 3] });
    assert.equal(stub.calls[0].init.cache, 'no-store');
    assert.ok(stub.calls[0].init.signal instanceof AbortSignal);
  });
  const textStub = stubFetch({ chunks: ['agrimet_sites = ', "'a,b';"] });
  await withFetch(textStub, async () => {
    const response = await fetchBufferedWithBudget('/fast.js', null, null, 5000);
    assert.equal(await response.text(), "agrimet_sites = 'a,b';");
  });
  const bytesStub = stubFetch({ chunks: ['PMTiles'] });
  await withFetch(bytesStub, async () => {
    const response = await fetchBufferedWithBudget('/fast.bin', null, null, 5000);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), encoder.encode('PMTiles'));
  });
});

test('fetchJsonWithBudget: a fast body parses to the same value', async () => {
  const stub = stubFetch({ chunks: ['{"retrieved":"2026-09-10",', '"oni":[]}'] });
  await withFetch(stub, async () => {
    const value = await raced(fetchJsonWithBudget('/fast.json', null, null, 5000), 2000, 'json');
    assert.deepEqual(value, { retrieved: '2026-09-10', oni: [] });
  });
});

test('fetchBufferedWithBudget: a non-OK status is returned, not thrown, so the caller taxonomy holds', async () => {
  const stub = stubFetch({ status: 404, chunks: ['not here'] });
  await withFetch(stub, async () => {
    const response = await fetchBufferedWithBudget('/missing.json', null, null, 5000);
    assert.equal(response.status, 404);
    assert.equal(response.ok, false);
    assert.equal(await response.text(), 'not here');
  });
  const empty = stubFetch({ status: 204 });
  await withFetch(empty, async () => {
    const response = await fetchBufferedWithBudget('/empty', null, null, 5000);
    assert.equal(response.status, 204);
    assert.equal(response.body, null);
  });
});

test('fetchJsonWithBudget: a non-OK status aborts the unused body and preserves the HTTP error', async () => {
  const stub = stubFetch({ status: 503, chunks: ['{}'], close: false });
  await withFetch(stub, async () => {
    await assert.rejects(fetchJsonWithBudget('/down.json', null, null, 5000), /HTTP 503/);
    assert.equal(stub.calls[0].init.signal.aborted, true);
  });
});

test('fetchJsonWithBudget: a body past the default size cap is cancelled, and a caller can raise the cap', async () => {
  const mib = 'x'.repeat(1024 * 1024);
  const stalled = stubFetch({ chunks: ['"', ...Array(9).fill(mib)], close: false });
  await withFetch(stalled, async () => {
    await assert.rejects(raced(fetchJsonWithBudget('/huge.json', null, null, 10_000), 2000, 'the capped read'), {
      name: 'RangeError'
    });
    await raced(stalled.cancelled, 2000, 'stream cancel');
  });
  const big = stubFetch({ chunks: ['"', ...Array(9).fill(mib), '"'] });
  await withFetch(big, async () => {
    const value = await raced(fetchJsonWithBudget('/huge.json', null, null, 10_000, 16 * 1024 * 1024), 5000, 'raised');
    assert.equal(value.length, 9 * 1024 * 1024);
  });
});

// NODD Range admission stays in the lazy flow chunk (found-147): its 206
// and exact-length checks are tested in flow-nodd.test.mjs. The shared reader
// now accepts an optional decoded-byte ceiling for bounded polygon paging.
// Existing four-argument behavior above remains unchanged; polygon-pages.test
// exercises the optional ceiling. Its eager byte cost is measured at the gate.

test('src/util/fetch.ts exports no Range-read bound', () => {
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'util', 'fetch.ts'), 'utf8');
  assert.doesNotMatch(source, /expectStatus|Content-Range|flow\/nodd|status\s*!==?\s*206/, 'NODD Range admission stays in its lazy source reader');
});

// ---- The inventory: no caller under src/ pairs fetchWithBudget with a body read.

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, '..', 'src');

test('snapshot producers bound a stalled response body and cancel its stream', async (t) => {
  for (const [script, name] of [
    ['build-enso-snapshot.mjs', 'fetchText'],
    ['build-cdm-snapshot.mjs', 'downloadArchive']
  ]) {
    await t.test(script, async () => {
      const source = readFileSync(join(here, '..', 'scripts', script), 'utf8');
      const wrapper = source.match(new RegExp(`async function ${name}\\(url\\) \\{[\\s\\S]*?\\n\\}`))?.[0];
      assert.ok(wrapper, 'exercise the producer wrapper, without running its artifact writer');
      const read = new Function('fetchBufferedWithBudget', 'FETCH_TIMEOUT_MS', 'MAX_ARCHIVE_BYTES',
        `${wrapper}; return ${name};`)(fetchBufferedWithBudget, 40, 16);
      const stub = stubFetch({ chunks: ['partial body'], close: false });
      await withFetch(stub, async () => {
        await assert.rejects(raced(read('/stalled-source'), 2000, script), { name: 'AbortError' });
        await raced(stub.cancelled, 2000, 'producer stream cancel');
      });
      await withFetch(stubFetch({ status: 503 }), async () => {
        await assert.rejects(read('/failed-source'), {
          message: `${name === 'downloadArchive' ? 'month not published or ' : ''}fetch failed: HTTP 503 for /failed-source`
        });
      });
      if (name === 'downloadArchive') {
        const oversized = stubFetch({ chunks: ['x'.repeat(17)], close: false });
        await withFetch(oversized, async () => {
          await assert.rejects(raced(read('/oversized-source'), 2000, script), { name: 'RangeError' });
          await raced(oversized.cancelled, 2000, 'oversized archive cancel');
        });
      }
    });
  }
});

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.(spec|test)\./.test(name)) out.push(path);
  }
  return out;
}

test('no file under src/ calls fetchWithBudget: body readers use the buffered or JSON helper', () => {
  const offenders = [];
  for (const path of walk(srcRoot)) {
    const lines = readFileSync(path, 'utf8').split('\n');
    lines.forEach((line, index) => {
      const code = line.trim();
      if (code.startsWith('*') || code.startsWith('//') || code.startsWith('/*')) return;
      if (/\bfetchWithBudget\(/.test(code)) {
        offenders.push(`${relative(srcRoot, path).replace(/\\/g, '/')}:${index + 1}`);
      }
    });
  }
  assert.deepEqual(
    offenders,
    [],
    'fetchWithBudget ends its budget at headers; read the body through fetchBufferedWithBudget or fetchJsonWithBudget'
  );
});
