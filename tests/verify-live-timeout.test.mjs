import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { evaluateAssets, evaluateLayers, evaluateStamp, extractStamp } from '../scripts/lib/live-receipts.mjs';

const source = readFileSync(new URL('../scripts/verify-live.mjs', import.meta.url), 'utf8');
const helper = source.slice(source.indexOf('async function get('), source.indexOf('\nfunction cacheHeaders('));
const FETCH_TIMEOUT_MS = 5000;

async function runBrowserBoot({ reloadFails = false, loadError = false } = {}) {
  const sha = 'a'.repeat(40);
  const expectedStamp = { sha, nonce: '42' };
  const receipt = { boots: [] };
  const checks = new Map();
  const page = new EventEmitter();
  const mainFrame = {};
  const pillsProbe = () => {};
  let stamp = { sha, nonce: '41' };
  page.mainFrame = () => mainFrame;
  page.goto = async () => {
    page.emit('framenavigated', mainFrame);
    page.emit('pageerror', new Error('stale document'));
  };
  page.reload = async () => {
    page.emit('pageerror', new Error('outgoing document'));
    if (reloadFails) throw new Error('reload timed out');
    page.emit('framenavigated', mainFrame);
    stamp = expectedStamp;
    if (loadError) page.emit('pageerror', new Error('accepted document'));
    page.emit('framenavigated', mainFrame); // The app can update history without leaving the document.
  };
  page.evaluate = async (probe) => probe === pillsProbe ? [{ key: 'layer', status: 'ready' }] : stamp;
  page.waitForFunction = page.waitForTimeout = async () => {};
  const browser = { newContext: async () => ({ newPage: async () => page, close: async () => {} }) };
  const bootSource = source.slice(source.indexOf('async function boot('), source.indexOf('\nasync function checkBoots('));
  const boot = runInNewContext(`(${bootSource})`, {
    args: { base: 'https://example.invalid', intervalMs: 1, ceilingMs: 100 },
    BOOT_TIMEOUT_MS: 100,
    STABILITY_MS: 1,
    TERMINAL_STATUSES: new Set(['ready']),
    propagationDeadline: Date.now() + 1000,
    expectedLayerKeys: () => ['layer'],
    expectedStamp,
    evaluateLayers,
    evaluateStamp,
    pillsProbe,
    previousStatuses: null,
    record: (name, verdict) => checks.set(name, verdict),
    receipt,
    URL,
  });
  await boot(browser, 'root', {}, '');
  return { row: receipt.boots[0], checks };
}

test('browser proof keeps a stale DOM nonce when the reload times out', async () => {
  const { row, checks } = await runBrowserBoot({ reloadFails: true });
  assert.equal(row.nonce, '41');
  assert.equal(checks.get('boot:root').ok, false);
  assert.equal(checks.get('stamp:root').ok, false);
  assert.match(checks.get('stamp:root').reasons[0], /nonce 41/);
});

test('browser proof attributes page errors to the accepted document', async () => {
  for (const loadError of [false, true]) {
    const { row, checks } = await runBrowserBoot({ loadError });
    assert.equal(row.nonce, '42');
    assert.equal(checks.get('stamp:root').ok, true);
    assert.equal(checks.get('layers:root').ok, true);
    assert.deepEqual([...row.errors], loadError ? ['Error: accepted document'] : []);
    assert.equal(checks.get('page-errors:root').ok, !loadError);
  }
});
function loadGet(abortSignal = AbortSignal) {
  return runInNewContext(`(${helper})`, { fetch, AbortSignal: abortSignal, FETCH_TIMEOUT_MS });
}

for (const [method, deadlineType] of [['text', 'request'], ['text', 'propagation'], ['arrayBuffer', 'request']]) {
  test(`live verifier bounds a stalled ${method} body with the ${deadlineType} deadline`, async (t) => {
    const requestDeadline = new AbortController();
    const propagationDeadline = new AbortController();
    const timeout = t.mock.fn(() => requestDeadline.signal);
    const get = loadGet({ timeout, any: AbortSignal.any });
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      response.write('partial');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const response = await get(`http://127.0.0.1:${server.address().port}/`, {},
      method === 'text' ? propagationDeadline.signal : undefined);
    // A broken deadline must fail the test instead of leaving its socket open.
    const watchdog = setTimeout(() => server.closeAllConnections(), 2000);
    try {
      assert.equal(response.status, 200);
      assert.equal(timeout.mock.callCount(), 1);
      assert.equal(timeout.mock.calls[0].arguments[0], FETCH_TIMEOUT_MS);
      const rejected = assert.rejects(response[method](), { name: 'TimeoutError' });
      // Expire the deadline after the body read starts, independent of loopback startup time.
      const firstDeadline = deadlineType === 'request' ? requestDeadline : propagationDeadline;
      firstDeadline.abort(new DOMException(`${deadlineType} timed out`, 'TimeoutError'));
      await rejected;
    } finally {
      clearTimeout(watchdog);
    }
  });
}

test('live verifier rejects an already-aborted propagation signal', async () => {
  const reason = new DOMException('propagation timed out', 'TimeoutError');
  await assert.rejects(loadGet()('http://127.0.0.1:0/', {}, AbortSignal.abort(reason)),
    (error) => error === reason);
});

test('live verifier keeps HEAD options and permits a complete response', async (t) => {
  const get = loadGet();
  const server = createServer((request, response) => {
    assert.equal(request.method, 'HEAD');
    assert.equal(request.headers['x-probe'], 'live');
    response.writeHead(200, { 'Content-Length': '7' });
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const response = await get(`http://127.0.0.1:${server.address().port}/`, {
    method: 'HEAD', headers: { 'X-Probe': 'live' },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), '7');
  assert.equal(await response.text(), '');
});

for (const [name, outcome] of [
  ['waits for a same-SHA redeploy', 'propagates'],
  ['reports a persistent wrong nonce', 'stale'],
  ['keeps stale snapshot evidence after a connection reset', 'reset'],
]) {
  test(`light proof ${name}`, async (t) => {
    const propagates = outcome === 'propagates';
    const sha = 'a'.repeat(40);
    const served = [];
    let resets = 0;
    const server = createServer((request, response) => {
      if (request.url === '/') {
        if (outcome === 'reset' && served.length) {
          resets += 1;
          request.socket.destroy();
          return;
        }
        const build = propagates && served.length ? 'new' : 'old';
        response.setHeader('ETag', `"index-${build}"`);
        response.end(`<script src="./assets/index-${build}.js"></script>`);
        return;
      }
      const build = request.url === '/assets/index-new.js' ? 'new' : 'old';
      const nonce = build === 'new' ? '42' : '41';
      served.push(nonce);
      response.setHeader('ETag', `"entry-${build}"`);
      response.end(`root.dataset.ddmBuildSha="${sha}"; root.dataset.ddmBuildNonce="${nonce}";`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const base = `http://127.0.0.1:${server.address().port}/`;
    const receipt = { assetStamp: null, checks: [] };
    const propagationSource = source.slice(source.indexOf('async function get('), source.indexOf('\nasync function checkRanges('));
    const deadline = new AbortController();
    let now = 0;
    // Advance time only between completed attempts so loopback I/O cannot consume the retry window.
    await runInNewContext(`${propagationSource}\ncheckPropagationAndSeat().then(checkAssetStamp)`, {
      args: { base, light: true, expectSha: sha, expectNonces: ['42'], settleMs: 1, intervalMs: 1 },
      receipt,
      record: (name, verdict) => receipt.checks.push({ name, ...verdict }),
      Date: { now: () => now },
      setTimeout: (resolve, delay) => { now += delay; resolve(); },
      AbortSignal: { any: AbortSignal.any, timeout: () => deadline.signal },
      console: { log: () => {} },
      FETCH_TIMEOUT_MS,
      evaluateAssets,
      evaluateStamp,
      extractStamp,
      fetch,
      Buffer,
      URL,
    });
    assert.deepEqual(served, outcome === 'reset' ? ['41'] : ['41', propagates ? '42' : '41']);
    const build = propagates ? 'new' : 'old';
    const entryUrl = new URL(`assets/index-${build}.js`, base).href;
    assert.deepEqual(Array.from(receipt.assets, ({ url }) => url), [entryUrl]);
    assert.equal(receipt.cache.index.etag, `"index-${build}"`);
    assert.equal(receipt.cache.entry.url, entryUrl);
    assert.equal(receipt.cache.entry.etag, `"entry-${build}"`);
    assert.equal(receipt.assetStamp.nonce, propagates ? '42' : '41');
    assert.equal(receipt.checks.find((c) => c.name === 'stamp:assets').ok, propagates);
    const seat = receipt.checks.find((c) => c.name === 'seat:assets-200');
    assert.equal(seat.ok, true);
    if (!propagates) {
      const stamp = receipt.checks.find((c) => c.name === 'stamp:propagation');
      assert.equal(stamp.ok, false);
      assert.match(stamp.reasons[0], /nonce 41/);
      if (outcome === 'reset') {
        assert.ok(resets > 0);
        assert.match(stamp.warnings[0], /latest snapshot attempt: fetch failed/);
      }
    }
  });
}

test('light CLI writes a receipt and exits according to the verified stamp and index status', async (t) => {
  const sha = 'a'.repeat(40);
  const archive = Buffer.from('PMTiles');
  const dir = await mkdtemp(join(tmpdir(), 'ddm-light-receipt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'test.pmtiles'), archive);
  let nonce = '42';
  let indexStatus = 200;
  let recover = false;
  let indexRequests = 0;
  const server = createServer((request, response) => {
    if (request.url === '/') {
      const status = recover && indexRequests > 0 ? 200 : indexStatus;
      indexRequests += 1;
      response.writeHead(status).end('<script src="./entry.js"></script>');
    } else if (request.url === '/entry.js') {
      response.end(`root.dataset.ddmBuildSha="${sha}"; root.dataset.ddmBuildNonce="${nonce}";`);
    } else if (request.url === '/data/test.pmtiles' && request.headers.range === 'bytes=0-16383') {
      response.writeHead(206, { 'Content-Range': `bytes 0-${archive.length - 1}/${archive.length}` });
      response.end(archive);
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}/`;
  const script = fileURLToPath(new URL('../scripts/verify-live.mjs', import.meta.url));
  for (const fixture of [
    { nonce: '42', indexStatus: 200, failed: [] },
    { nonce: '41', indexStatus: 200, failed: ['stamp:propagation', 'stamp:assets'] },
    { nonce: '42', indexStatus: 404, failed: ['seat:assets-200'] },
    { nonce: '42', indexStatus: 404, recover: true, failed: [] },
  ]) {
    ({ nonce, indexStatus } = fixture);
    recover = Boolean(fixture.recover);
    indexRequests = 0;
    const passing = fixture.failed.length === 0;
    const out = join(dir, `receipt-${nonce}-${indexStatus}.json`);
    const summary = join(dir, `summary-${nonce}-${indexStatus}.md`);
    const child = spawn(process.execPath, [
      script, '--light', '--base', base, '--expect-sha', sha, '--expect-nonce', '42',
      '--settle-ms', recover ? '5000' : '0', '--interval-ms', '10', '--out', out, '--summary', summary,
    ], { env: { ...process.env, DDM_LIVE_PUBLIC_DATA: dir }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const [exitCode] = await once(child, 'close');
    assert.equal(exitCode, passing ? 0 : 1, stderr);
    const receipt = JSON.parse(readFileSync(out, 'utf8'));
    assert.deepEqual(receipt.assetStamp, { sha, nonce });
    assert.equal(indexRequests, recover ? 2 : 1);
    assert.equal(receipt.cache.index.status, recover ? 200 : indexStatus);
    assert.equal(receipt.assets[0].status, 200);
    assert.equal(receipt.ranges[0].status, 206);
    assert.equal(receipt.ranges[0].bytes, archive.length);
    assert.deepEqual(receipt.failed, fixture.failed);
    assert.equal(receipt.diverged, !passing);
    assert.equal(receipt.inconclusive, false);
    assert.match(readFileSync(summary, 'utf8'), /range:test\.pmtiles/);
  }
});
