import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * DDM-P14-T04, review finding C2: a historical SST link never reads live
 * from the latest frame.
 *
 * sst-anomaly mounts the provider's `default` (latest) frame for instant
 * paint, then enumerates the TIME axis (WMTS DescribeDomains) and only then
 * restores a `sst=` date from the URL. Before this file the default frame's
 * tile watcher reported its verdict the moment its tiles loaded, so a link
 * that named a historical date read live for imagery the URL did not ask
 * for while DescribeDomains was still in flight, and an enumeration failure
 * left that live verdict standing under the unresolved `sst=` token. The
 * ratified brief (C4-notes :78-79 and the M1 row at :320) makes the frame
 * proof, DescribeDomains, precede ready.
 *
 * Two halves:
 *
 *   1. The pure decision the layer takes once the axis answers
 *      (`planSstRestore`): restore the linked frame, show the latest, or fall
 *      back and say so.
 *   2. The behaviour, through the real `activate`/`deactivate` on a fake map
 *      with a gated `fetch`, the harness tests/raster-readiness-contract.test.mjs
 *      uses (the same three stand-ins for the modules that cannot load under
 *      type stripping or without a DOM). Every status write is recorded with
 *      the `sst=` date the URL carried at that instant, which is how
 *      "never live while sst= names another date" is judged.
 *
 * Runs under plain `node --test` (Node 24 strips the types).
 */

// ---------------------------------------------------------------------------
// Environment: the smallest window and document the layer touches.
// ---------------------------------------------------------------------------

const timeBars = new Map();
// `crossfadeGate`, when set to a promise, is awaited by the crossfadeFrames
// stand-in below; a test that needs a deterministic window inside showFrame's
// second await (after tile proof, before the frame is shown) sets it, then
// releases it on its own schedule. `null` preserves the instant no-op every
// other case in this file relies on.
globalThis.__rasterReadinessTest = { timeBars, prefetch: false, crossfadeGate: null };
globalThis.window = globalThis;
globalThis.document = {
  documentElement: { dataset: {} },
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  hidden: false
};
globalThis.location = new URL('https://ddm.test/?view=console');
globalThis.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {}
});
globalThis.dispatchEvent = () => true;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};

const STAND_INS = new Map([
  [
    '/src/ui/sst-point-read.ts',
    'export function readSstClassAt(point) { return globalThis.__rasterReadinessTest.readPoint(point); }'
  ],
  [
    '/src/util/frame-stepper.ts',
    'export const FRAME_FADE_MS = 0;\n' +
      'export function prefetchAllowed() { return globalThis.__rasterReadinessTest.prefetch === true; }\n' +
      'export async function crossfadeFrames(map, outgoing, incoming) { globalThis.__rasterReadinessTest.fades?.push({ outgoing, incoming }); const g = globalThis.__rasterReadinessTest.crossfadeGate; if (g) await g; }\n'
  ],
  [
    '/src/layers/enso-flow.ts',
    'export function activateEnsoFlow() {}\n' +
      'export function cancelEnsoFlowLoad() {}\n' +
      'export function deactivateEnsoFlow() {}\n'
  ],
  [
    '/src/ui/time-bar.ts',
    'export function setTimeBar(key, config) { globalThis.__rasterReadinessTest.timeBars.set(key, config); }\n' +
      'export function clearTimeBar(key) { globalThis.__rasterReadinessTest.timeBars.delete(key); }\n'
  ],
  // The Nino 3.4 case calls the layer's own `respond` (tests/place-label-nifc-model.test.mjs, the same seam).
  [
    '/src/map/interaction-coordinator.ts',
    'export function registerClickTarget(t) { (globalThis.__rasterReadinessTest.targets ??= []).push(t); }\n' +
      'export function identifyAt() {}\n'
  ]
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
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
    for (const [suffix, source] of STAND_INS) {
      if (url.endsWith(suffix)) return { format: 'module', source, shortCircuit: true };
    }
    return nextLoad(url, context);
  }
});

const KEY = 'sst-anomaly';
const DEFAULT_SOURCE = 'sst-anomaly';
/** The boot-time `default` (latest) frame's layer id (sst-anomaly.ts LAYER_ID). */
const DEFAULT_LAYER = 'sst-anomaly';
const frameSource = (date) => `sst-frame-${date}`;

/** The stubbed window: five published days, the newest 2026-09-24. */
const WINDOW = ['2026-09-20', '2026-09-21', '2026-09-22', '2026-09-23', '2026-09-24'];
const DOMAINS_XML =
  "<Domains xmlns:ows='http://www.opengis.net/ows/1.1'><DimensionDomain>" +
  '<ows:Identifier>time</ows:Identifier>' +
  '<Domain>2026-09-20/2026-09-24/P1D</Domain>' +
  '<Size>1</Size></DimensionDomain></Domains>';

/** src/state/boot-idle.ts DEFAULT_QUIESCENCE_BUDGET_MS, the 10 s boot-idle budget. */
const BOOT_IDLE_BUDGET_MS = 10_000;

const mod = await import('../src/layers/sst-anomaly.ts');
const { registry } = await import('../src/state/registry.ts');
const { timeline } = await import('../src/state/timeline.ts');

test('an SST click uses the level rendered at that point and withholds a fading or missing tile', () => {
  const far = { canonical: { z: 2, x: 0, y: 1 }, wrap: 0, key: 'far' };
  const near = { canonical: { z: 4, x: 12, y: 7 }, wrap: 0, key: 'near' };
  const tiles = new Map([far, near].map((id) => [id.key, { tileID: id, state: 'loaded', fadeOpacity: 1 }]));
  const map = {
    isMoving: () => false,
    getTerrain: () => null,
    coveringTiles: () => [near, far],
    style: { tileManagers: { [DEFAULT_SOURCE]: {
      getRenderableIds: () => [...tiles.keys()],
      getTile: (id) => tiles.get(id.key),
      getTileByID: (key) => tiles.get(key)
    } } }
  };
  assert.equal(mod.displayedSstTileZoom(map, -140, 20, DEFAULT_SOURCE), 2);
  assert.equal(mod.displayedSstTileZoom(map, 100, 20, DEFAULT_SOURCE), 4);
  tiles.get(far.key).fadeOpacity = 0.5;
  assert.equal(mod.displayedSstTileZoom(map, -140, 20, DEFAULT_SOURCE), null);
  tiles.delete(near.key);
  assert.equal(mod.displayedSstTileZoom(map, 100, 20, DEFAULT_SOURCE), null);
});

// ---------------------------------------------------------------------------
// Part 1: the pure restore decision
// ---------------------------------------------------------------------------

test('planSstRestore restores a linked date inside the window, shows the latest otherwise, and names every fallback', () => {
  assert.equal(typeof mod.planSstRestore, 'function', 'sst-anomaly exports no planSstRestore');
  const plan = mod.planSstRestore;
  // No date asked: the latest frame, nothing to state.
  assert.deepEqual(plan(null, WINDOW), { kind: 'latest' });
  assert.deepEqual(plan(null, []), { kind: 'latest' });
  // The newest date IS the latest frame: shown, and the URL canonicalizes.
  assert.deepEqual(plan('2026-09-24', WINDOW), { kind: 'latest' });
  // A historical date inside the window: that frame, by its index.
  assert.deepEqual(plan('2026-09-21', WINDOW), { kind: 'restore', index: 1 });
  assert.deepEqual(plan('2026-09-20', WINDOW), { kind: 'restore', index: 0 });
  // A date the axis does not list (outside the window, or a gap day): a
  // verified absence, so the link falls back to the latest and says why.
  assert.deepEqual(plan('2026-08-01', WINDOW), {
    kind: 'fallback',
    requested: '2026-08-01',
    reason: 'outside-window'
  });
  // No axis at all (a failed, empty or unreadable enumeration): the date
  // cannot be resolved either way, and the fallback says that instead.
  assert.deepEqual(plan('2026-09-21', []), {
    kind: 'fallback',
    requested: '2026-09-21',
    reason: 'axis-unavailable'
  });
});

// ---------------------------------------------------------------------------
// Part 2: the behaviour on a fake map
// ---------------------------------------------------------------------------

class FakeMap {
  constructor() {
    this.sources = new Map();
    this.layers = new Map();
    this.listeners = new Map();
    this.loadedSources = new Set();
    /** Every setLayoutProperty call, in order, as { id, prop, value }. */
    this.layoutCalls = [];
  }
  getSource(id) {
    return this.sources.get(id);
  }
  addSource(id, spec) {
    if (this.sources.has(id)) throw new Error(`There is already a source with ID "${id}".`);
    this.sources.set(id, spec);
  }
  removeSource(id) {
    this.sources.delete(id);
    this.loadedSources.delete(id);
  }
  getLayer(id) {
    return this.layers.get(id);
  }
  addLayer(spec, beforeId) {
    if (beforeId === undefined) this.layers.set(spec.id, spec);
    else {
      assert.ok(this.layers.has(beforeId));
      this.layers = new Map([...this.layers].flatMap(([id, layer]) =>
        id === beforeId ? [[spec.id, spec], [id, layer]] : [[id, layer]]));
    }
  }
  removeLayer(id) {
    this.layers.delete(id);
  }
  getStyle() {
    return { layers: [...this.layers.values()] };
  }
  setLayoutProperty(id, prop, value) {
    this.layoutCalls.push({ id, prop, value });
  }
  /** The last visibility the layer was given, or undefined when none was set. */
  visibilityOf(id) {
    for (let i = this.layoutCalls.length - 1; i >= 0; i -= 1) {
      const call = this.layoutCalls[i];
      if (call.id === id && call.prop === 'visibility') return call.value;
    }
    return undefined;
  }
  setPaintProperty(id, prop, value) {
    this.layers.get(id).paint[prop] = value;
  }
  getBounds() {
    // A Pacific view that includes the Nino 3.4 box, so no toast is raised.
    return { getWest: () => -200, getEast: () => -80, getSouth: () => -30, getNorth: () => 50 };
  }
  /** A camera move in flight; the zoom-out toast case sets `moving`. */
  isMoving() {
    return this.moving === true;
  }
  once(event, handler) {
    const wrapped = (payload) => {
      this.off(event, wrapped);
      handler(payload);
    };
    return this.on(event, wrapped);
  }
  isSourceLoaded(id) {
    return this.loadedSources.has(id);
  }
  on(event, handler) {
    const set = this.listeners.get(event) ?? new Set();
    set.add(handler);
    this.listeners.set(event, set);
    return this;
  }
  off(event, handler) {
    this.listeners.get(event)?.delete(handler);
    return this;
  }
  emit(event, payload = {}) {
    for (const handler of [...(this.listeners.get(event) ?? [])]) handler(payload);
  }
  listenerCount() {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }
  /** MapLibre's per-tile `dataloading`, re-fired as `sourcedataloading`. */
  requestTile(sourceId, key) {
    this.emit('sourcedataloading', { sourceId, dataType: 'source', tile: { tileID: { key } } });
  }
  /** A tile that loaded; `settled` marks the source's last visible tile. */
  loadTile(sourceId, key, settled = false) {
    if (settled) this.loadedSources.add(sourceId);
    this.emit('sourcedata', {
      sourceId,
      dataType: 'source',
      tile: { tileID: { key } },
      isSourceLoaded: settled
    });
  }
}

/** A gate: whatever awaits `held` waits for `release()`. */
function gate() {
  let release = () => undefined;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  return { held, release: () => release() };
}

const domainsOk = (xml = DOMAINS_XML) =>
  new Response(xml, { status: 200, headers: { 'Content-Type': 'text/xml' } });

/**
 * Fail-closed fetch: only DescribeDomains answers, through `answer(call)`
 * (a Response or a promise of one), and every answer honours the request's
 * abort signal the way the platform's fetch does. Anything else throws.
 */
function installFetch(answer) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = (input, init = {}) => {
    const url = String(input);
    calls.push(url);
    if (!url.includes('REQUEST=DescribeDomains')) {
      return Promise.reject(new Error(`unexpected egress from a node test: ${url}`));
    }
    const call = calls.length;
    return new Promise((resolve, reject) => {
      const signal = init.signal;
      const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      Promise.resolve()
        .then(() => answer(call))
        .then(
          (response) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(response);
          },
          (err) => {
            signal?.removeEventListener('abort', onAbort);
            reject(err);
          }
        );
    });
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    }
  };
}

/** Let awaited fetch and stream work finish (microtasks and I/O callbacks). */
async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Every status the key is given from now on, each with the URL's `sst=` at that instant. */
function recordStatus() {
  const seen = [];
  const off = registry.on('status-change', (k, status) => {
    if (k === KEY) seen.push({ status, sst: timeline.sstDate });
  });
  return { seen, off };
}

const describe = (seen) => seen.map((e) => `${e.status}@${e.sst ?? 'latest'}`).join(' -> ');

/** Capture console.warn for one case; the layer's honest warnings are asserted, not printed. */
function captureWarn() {
  const original = console.warn;
  const messages = [];
  console.warn = (...args) => {
    messages.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
  };
  return {
    messages,
    restore() {
      console.warn = original;
    }
  };
}

/**
 * One case: a `sst=` date seeded the way the sidebar seeds it from the URL
 * before any layer activates (src/ui/sidebar.ts, `timeline.setSstDate`), a
 * fake map, the recorder and the fetch stub, torn down in order whatever
 * the case does.
 */
async function withSst({ sst = null, answer }, body) {
  const map = new FakeMap();
  const fetchStub = installFetch(answer);
  const warn = captureWarn();
  registry.deactivate(KEY);
  timeline.setSstDate(sst);
  const log = recordStatus();
  // What the layer controller does before every activation.
  registry.setStatus(KEY, 'loading');
  try {
    await body({ map, log, fetchStub, warn });
  } finally {
    mod.deactivate(map);
    registry.deactivate(KEY);
    log.off();
    fetchStub.restore();
    warn.restore();
    timeline.setSstDate(null);
    timeBars.clear();
    globalThis.__rasterReadinessTest.prefetch = false;
    globalThis.__rasterReadinessTest.crossfadeGate = null;
  }
}

/** Prove the default (latest) frame's view: one tile requested, loaded, the source settled. */
function proveLatestFrame(map) {
  map.requestTile(DEFAULT_SOURCE, 'latest-1');
  map.loadTile(DEFAULT_SOURCE, 'latest-1', true);
}

for (const action of ['pause', 'reactivate', 'deactivate']) {
  test(`${action} during a held crossfade cannot stop or duplicate new playback`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await withSst({ answer: () => domainsOk() }, async ({ map }) => {
      map.isSourceLoaded = () => true;
      await mod.activate(map);
      proveLatestFrame(map);
      const crossfade = gate();
      globalThis.__rasterReadinessTest.crossfadeGate = crossfade.held;
      timeBars.get(KEY).play.onToggle();
      await settle();
      globalThis.__rasterReadinessTest.crossfadeGate = null;
      if (action === 'pause') timeBars.get(KEY).play.onToggle();
      else {
        if (action === 'deactivate') mod.deactivate(map);
        await mod.activate(map);
        proveLatestFrame(map);
      }
      timeBars.get(KEY).play.onToggle();
      await settle();
      const index = timeBars.get(KEY).rail.index;
      crossfade.release();
      await settle();
      t.mock.timers.tick(900);
      await settle();
      assert.equal(timeBars.get(KEY).rail.index, (index + 1) % WINDOW.length);
      assert.equal(timeBars.get(KEY).play.playing, true);
      t.mock.timers.tick(900);
      await settle();
      assert.equal(timeBars.get(KEY).rail.index, (index + 2) % WINDOW.length);
    });
  });
}

test('the Nino 3.4 label reads from one point at the box centre, so it draws once however the box splits across tiles, and leaves with the layer', async () => {
  await withSst({ answer: () => domainsOk() }, async ({ map }) => {
    await mod.activate(map);
    const label = map.getLayer('nino34-box-label');
    assert.ok(label, 'the label layer is added');
    const data = map.getSource(label.source)?.data;
    assert.equal(data?.geometry?.type, 'Point', 'a polygon source labels each tile piece of the box, twice once zoomed in');
    assert.deepEqual(data.geometry.coordinates, [-145, 0]);
    assert.equal(data.properties.label, 'Niño 3.4 (the ENSO index region)');
    mod.deactivate(map);
    assert.equal(map.getSource(label.source), undefined, 'the label source is removed with the layer');
  });
});

test('pause/resume and manual stepping retire the old playback loop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await withSst({ answer: () => domainsOk() }, async ({ map }) => {
    map.isSourceLoaded = () => true;
    await mod.activate(map);
    proveLatestFrame(map);
    const toggle = () => timeBars.get(KEY).play.onToggle();
    toggle();
    await settle();
    t.mock.timers.tick(100);
    toggle();
    toggle();
    await settle();
    const resumedIndex = timeBars.get(KEY).rail.index;
    t.mock.timers.tick(800);
    await settle();
    assert.equal(timeBars.get(KEY).rail.index, resumedIndex, 'old sleep cannot advance the resumed run');
    assert.equal(timeBars.get(KEY).play.playing, true, 'old finalizer cannot stop the resumed run');
    t.mock.timers.tick(100);
    await settle();
    assert.equal(timeBars.get(KEY).rail.index, (resumedIndex + 1) % WINDOW.length);
    timeBars.get(KEY).rail.onStep(0);
    await settle();
    t.mock.timers.tick(100);
    toggle();
    await settle();
    const steppedIndex = timeBars.get(KEY).rail.index;
    t.mock.timers.tick(800);
    await settle();
    assert.equal(timeBars.get(KEY).rail.index, steppedIndex, 'manual step retired the previous run');
    assert.equal(timeBars.get(KEY).play.playing, true);
  });
});

test('switching to Brief stops playback, since desktop Brief hides the time bar and its Pause', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { setViewMode } = await import('../src/state/view-mode.ts');
  setViewMode('console');
  try {
    await withSst({ answer: () => domainsOk() }, async ({ map }) => {
      map.isSourceLoaded = () => true;
      await mod.activate(map);
      proveLatestFrame(map);
      timeBars.get(KEY).play.onToggle();
      await settle();
      assert.equal(timeBars.get(KEY).play.playing, true);
      setViewMode('brief');
      assert.equal(timeBars.get(KEY).play.playing, false, 'the bar reads paused after the switch');
      const index = timeBars.get(KEY).rail.index;
      t.mock.timers.tick(900);
      await settle();
      t.mock.timers.tick(900);
      await settle();
      assert.equal(timeBars.get(KEY).rail.index, index, 'the loop no longer advances');
    });
  } finally {
    setViewMode('brief');
  }
});

test('a plain boot pins the latest date below the box and waits for that source to prove its tiles', async () => {
  const domains = gate();
  await withSst({ answer: async () => (await domains.held, domainsOk()) }, async ({ map, log }) => {
    const activation = mod.activate(map);
    await settle();
    proveLatestFrame(map);
    assert.equal(registry.getStatus(KEY), 'loading', `read ${describe(log.seen)} with the time axis still in flight`);
    domains.release();
    await activation;
    assert.equal(registry.getStatus(KEY), 'loading', 'the dated source cannot inherit the alias tile verdict');
    assert.match(map.getSource(DEFAULT_SOURCE).tiles[0], /2026-09-24/);
    const order = map.getStyle().layers.map(({ id }) => id);
    assert.ok(order.includes(DEFAULT_LAYER) && order.indexOf(DEFAULT_LAYER) < order.indexOf('nino34-box-fill'));
    proveLatestFrame(map);
    assert.equal(registry.getStatus(KEY), 'ready', `read ${describe(log.seen)}`);
    assert.equal(timeBars.get(KEY)?.stamp.headline, 'Observed Sep 24, 2026');
  });
});

test('a historical sst= link never reads live from the latest frame: loading through the held axis and the requested frame\'s own held tiles, live only on that frame\'s proof', async () => {
  const domains = gate();
  await withSst(
    { sst: '2026-09-21', answer: async () => (await domains.held, domainsOk()) },
    async ({ map, log }) => {
      const activation = mod.activate(map);
      await settle();
      proveLatestFrame(map);
      assert.equal(
        registry.getStatus(KEY),
        'loading',
        `read ${describe(log.seen)}: the latest frame spoke for a link that names 2026-09-21`
      );

      domains.release();
      await settle();
      assert.ok(map.getSource(frameSource('2026-09-21')), 'the linked frame was not mounted once the axis answered');
      assert.equal(registry.getStatus(KEY), 'loading', `read ${describe(log.seen)} before the linked frame proved a tile`);
      assert.equal(timeBars.get(KEY)?.stamp.headline, 'Observed Sep 21, 2026');

      const beforeProof = log.seen.length;
      map.requestTile(frameSource('2026-09-21'), 'dated-1');
      map.loadTile(frameSource('2026-09-21'), 'dated-1', true);
      await activation;
      assert.equal(registry.getStatus(KEY), 'ready', `read ${describe(log.seen)}`);
      assert.ok(
        !log.seen.slice(0, beforeProof).some((e) => e.status === 'ready' || e.status === 'degraded'),
        `read ${describe(log.seen)}: live before the linked frame's own tile`
      );
      assert.equal(timeline.sstDate, '2026-09-21', 'the link lost its date');
    }
  );
});

test('a re-activation over a displayed dated frame (no deactivate between) never shows the latest frame beneath it: the default layer stays hidden through the re-activation and after it resolves (LATER:163, found-063)', async () => {
  const first = gate();
  const second = gate();
  await withSst(
    {
      sst: '2026-09-21',
      answer: async (call) => (await (call === 1 ? first.held : second.held), domainsOk())
    },
    async ({ map, log }) => {
      // Drive the linked frame to ready, as the historical-link case does.
      const activation = mod.activate(map);
      await settle();
      proveLatestFrame(map);
      first.release();
      await settle();
      map.requestTile(frameSource('2026-09-21'), 'dated-1');
      map.loadTile(frameSource('2026-09-21'), 'dated-1', true);
      await activation;
      assert.equal(registry.getStatus(KEY), 'ready', `read ${describe(log.seen)}`);
      assert.equal(
        map.visibilityOf(DEFAULT_LAYER),
        'none',
        'the dated frame displayed but the latest frame was never hidden beneath it'
      );
      const displayedAt = map.layoutCalls.length;
      const shownAgain = () =>
        map.layoutCalls
          .slice(displayedAt)
          .filter((c) => c.id === DEFAULT_LAYER && c.prop === 'visibility' && c.value === 'visible');

      // The same surface activated again with no deactivate between: the
      // kept branch, while 2026-09-21 is still the frame on screen.
      const reactivation = mod.activate(map);
      await settle();
      assert.deepEqual(
        shownAgain(),
        [],
        'the re-activation set the latest frame visible beneath the displayed dated frame while its time axis was in flight'
      );
      assert.equal(map.visibilityOf(DEFAULT_LAYER), 'none', 'the latest frame is not hidden during the re-activation');

      second.release();
      await reactivation;
      await settle();
      assert.deepEqual(
        shownAgain(),
        [],
        'the latest frame was set visible beneath the displayed dated frame across the re-activation'
      );
      assert.equal(map.visibilityOf(DEFAULT_LAYER), 'none', 'the latest frame is not hidden after the re-activation');
      assert.equal(registry.getStatus(KEY), 'ready', `read ${describe(log.seen)}`);
      assert.equal(timeline.sstDate, '2026-09-21', 'the re-activation lost the link date');
      assert.equal(timeBars.get(KEY)?.stamp.headline, 'Observed Sep 21, 2026');
    }
  );
});

test('a re-activation over a dated frame whose DescribeDomains fails keeps a dated stamp for the frame on screen', async () => {
  const first = gate();
  await withSst(
    {
      sst: '2026-09-21',
      answer: async (call) =>
        call === 1
          ? (await first.held, domainsOk())
          : new Response('Synthetic outage', { status: 500, statusText: 'Internal Server Error' })
    },
    async ({ map, log }) => {
      // Drive the linked frame to ready, as the historical-link case does.
      const activation = mod.activate(map);
      await settle();
      proveLatestFrame(map);
      first.release();
      await settle();
      map.requestTile(frameSource('2026-09-21'), 'dated-1');
      map.loadTile(frameSource('2026-09-21'), 'dated-1', true);
      await activation;
      assert.equal(registry.getStatus(KEY), 'ready', `read ${describe(log.seen)}`);
      assert.equal(timeline.sstDate, '2026-09-21');

      // The same surface activated again with no deactivate between, this
      // time DescribeDomains answers with a synthetic outage.
      const reactivation = mod.activate(map);
      await settle();
      await reactivation;

      assert.equal(
        timeBars.get(KEY)?.stamp.headline,
        'Observed Sep 21, 2026',
        `the dated frame on screen lost its own stamp when the axis failed to re-read: read ${describe(log.seen)}`
      );
      assert.equal(timeline.sstDate, '2026-09-21', 'the re-activation lost the link date');
      assert.equal(
        map.visibilityOf(DEFAULT_LAYER),
        'none',
        'the latest frame was shown beneath the dated frame while the axis could not be re-read'
      );
      assert.equal(registry.getStatus(KEY), 'ready', `read ${describe(log.seen)}`);
    }
  );
});

test('a failed axis during a buffered step settles the stamped date and waits for its own tiles', async () => {
  await withSst({ answer: (call) => call === 1 ? domainsOk() : new Response('', { status: 503 }) }, async ({ map }) => {
    await mod.activate(map);
    proveLatestFrame(map);
    timeBars.get(KEY).rail.onStep(1);
    const dated = frameSource(WINDOW[1]);
    assert.equal(map.getLayer(dated).paint['raster-opacity'], 0);
    await mod.activate(map);
    assert.equal(timeline.sstDate, WINDOW[1]);
    assert.equal(map.visibilityOf(DEFAULT_LAYER), 'none');
    assert.ok(map.getLayer(dated).paint['raster-opacity'] > 0);
    assert.equal(registry.getStatus(KEY), 'loading');
    map.requestTile(dated, 'proof');
    map.loadTile(dated, 'proof', true);
    await settle();
    assert.equal(registry.getStatus(KEY), 'ready');
  });
});

test('a re-activation whose axis no longer lists the retained date steps to the newest frame and states the fallback', async () => {
  const first = gate();
  const changedXml =
    "<Domains xmlns:ows='http://www.opengis.net/ows/1.1'><DimensionDomain>" +
    '<ows:Identifier>time</ows:Identifier>' +
    '<Domain>2026-09-22/2026-09-26/P1D</Domain>' +
    '<Size>1</Size></DimensionDomain></Domains>';
  await withSst(
    {
      sst: '2026-09-21',
      answer: async (call) => (call === 1 ? (await first.held, domainsOk()) : domainsOk(changedXml))
    },
    async ({ map, log }) => {
      // Drive the linked frame to ready, as the historical-link case does.
      const activation = mod.activate(map);
      await settle();
      proveLatestFrame(map);
      first.release();
      await settle();
      map.requestTile(frameSource('2026-09-21'), 'dated-1');
      map.loadTile(frameSource('2026-09-21'), 'dated-1', true);
      await activation;
      assert.equal(registry.getStatus(KEY), 'ready', `read ${describe(log.seen)}`);

      // Re-activated with no deactivate between: the axis now lists a
      // window that no longer includes the retained date.
      const reactivation = mod.activate(map);
      await settle();
      map.requestTile(frameSource('2026-09-26'), 'newest-1');
      map.loadTile(frameSource('2026-09-26'), 'newest-1', true);
      await reactivation;

      assert.equal(
        timeBars.get(KEY)?.stamp.headline,
        'Observed Sep 26, 2026',
        `the newest listed frame was not shown after the axis dropped the retained date: read ${describe(log.seen)}`
      );
      assert.equal(timeline.sstDate, null, 'sst= still names the date the new axis does not list');
      assert.match(
        timeBars.get(KEY)?.stamp.detail ?? '',
        /Sep 21, 2026/,
        `the stamp does not state the fallback: ${timeBars.get(KEY)?.stamp.detail}`
      );
      assert.equal(registry.getStatus(KEY), 'ready', `read ${describe(log.seen)}`);
    }
  );
});

test('a changed-axis fallback step, superseded while it awaits its own crossfade (tile proof already in, so showFrame\'s sibling guard already let it through clean), writes neither restoreNote nor a re-installed bar', async () => {
  const first = gate();
  const fade = gate();
  const changedXml =
    "<Domains xmlns:ows='http://www.opengis.net/ows/1.1'><DimensionDomain>" +
    '<ows:Identifier>time</ows:Identifier>' +
    '<Domain>2026-09-22/2026-09-26/P1D</Domain>' +
    '<Size>1</Size></DimensionDomain></Domains>';
  await withSst(
    {
      sst: '2026-09-21',
      // call 1: the plain boot's axis (20-24, gated). call 2: the
      // re-activation whose axis drops 2026-09-21 (22-26, immediate). call
      // 3: a third activation whose own DescribeDomains never answers here;
      // it exists only to supersede call 2 (activate() aborts the previous
      // controller as its very first act, before any await of its own).
      answer: async (call) => {
        if (call === 1) {
          await first.held;
          return domainsOk();
        }
        if (call === 2) return domainsOk(changedXml);
        return new Promise(() => {}); // never answers; only its abort matters
      }
    },
    async ({ map, log }) => {
      // Drive the linked frame to ready, as the sibling case does.
      const activation = mod.activate(map);
      await settle();
      proveLatestFrame(map);
      first.release();
      await settle();
      map.requestTile(frameSource('2026-09-21'), 'dated-1');
      map.loadTile(frameSource('2026-09-21'), 'dated-1', true);
      await activation;
      assert.equal(registry.getStatus(KEY), 'ready', `read ${describe(log.seen)}`);

      // Re-activated with no deactivate between: the axis drops the
      // retained date, so the changed-axis branch starts its own step to
      // the newest frame. Its tile proof is given at once (so showFrame's
      // own first guard, line 408, is already satisfied and `buffering`
      // already flips false, same as a real step that reached the fade),
      // but the crossfade itself is held open by `fade`, so the step is
      // left suspended in showFrame's SECOND await when superseded below.
      globalThis.__rasterReadinessTest.crossfadeGate = fade.held;
      const reactivation = mod.activate(map);
      await settle();
      map.requestTile(frameSource('2026-09-26'), 'newest-1');
      map.loadTile(frameSource('2026-09-26'), 'newest-1', true);
      await settle();

      // Supersede outright: this activation's own `masterController.abort()`
      // fires before its own DescribeDomains is even sent.
      const third = mod.activate(map);
      await settle();

      // Now let the superseded step's held crossfade resolve: showFrame's
      // own second guard (line 431) sees the abort and returns; the write
      // this repair guards runs only after that, in the caller.
      fade.release();
      await settle();
      await reactivation;
      await settle();

      const stamp = timeBars.get(KEY)?.stamp;
      const detail = stamp?.detail ?? '';
      assert.doesNotMatch(
        detail,
        /buffering tiles/,
        `the superseded step's own crossfade wait was still open when it wrote: ${detail} (read ${describe(log.seen)})`
      );
      assert.doesNotMatch(
        detail,
        /Sep 21, 2026/,
        `the superseded fallback step wrote its stale note after being aborted: ${detail} (read ${describe(log.seen)})`
      );

      // Tear down the still-pending third activation cleanly.
      mod.deactivate(map);
      await third;
    }
  );
});

test('a DescribeDomains failure under a historical sst= link clears the link date and states the fallback before the latest frame may read live', async () => {
  const domains = gate();
  await withSst(
    {
      sst: '2026-09-21',
      answer: async () => (
        await domains.held,
        new Response('Synthetic outage', { status: 500, statusText: 'Internal Server Error' })
      )
    },
    async ({ map, log, warn }) => {
      const activation = mod.activate(map);
      await settle();
      proveLatestFrame(map);
      assert.equal(registry.getStatus(KEY), 'loading', `read ${describe(log.seen)} with the time axis still in flight`);
      domains.release();
      await activation;

      assert.equal(timeline.sstDate, null, 'sst= still names the date the layer could not show');
      assert.ok(
        !log.seen.some((e) => (e.status === 'ready' || e.status === 'degraded') && e.sst !== null),
        `read ${describe(log.seen)}: live while sst= named another date`
      );
      // The stated fallback: the latest frame, its own tile verdict, and a
      // stamp that names the linked date it could not show.
      assert.equal(registry.getStatus(KEY), 'ready', `read ${describe(log.seen)}`);
      const stamp = timeBars.get(KEY)?.stamp;
      assert.ok(stamp, 'no stamp states the fallback');
      assert.match(stamp.headline, /date unavailable/);
      assert.match(stamp.detail, /Sep 21, 2026/, `the stamp does not name the linked date: ${stamp.detail}`);
      assert.equal(timeBars.get(KEY)?.rail, undefined, 'a rail was offered with no time axis');
      // M0: exactly one warning, naming the source.
      assert.equal(warn.messages.length, 1, `warned ${JSON.stringify(warn.messages)}`);
      assert.match(warn.messages[0], /\[sst-anomaly\]/);
    }
  );
});

test('an sst= date outside the enumerated window clears the link and states the fallback, never live under the unlisted date', async () => {
  const domains = gate();
  await withSst(
    { sst: '2026-08-01', answer: async () => (await domains.held, domainsOk()) },
    async ({ map, log }) => {
      const activation = mod.activate(map);
      await settle();
      proveLatestFrame(map);
      assert.equal(registry.getStatus(KEY), 'loading', `read ${describe(log.seen)} with the time axis still in flight`);
      domains.release();
      await activation;

      assert.equal(timeline.sstDate, null, 'sst= still names a date the axis does not list');
      assert.equal(registry.getStatus(KEY), 'loading');
      proveLatestFrame(map);
      assert.ok(
        !log.seen.some((e) => (e.status === 'ready' || e.status === 'degraded') && e.sst !== null),
        `read ${describe(log.seen)}: live while sst= named another date`
      );
      assert.equal(registry.getStatus(KEY), 'ready', `read ${describe(log.seen)}`);
      const stamp = timeBars.get(KEY)?.stamp;
      assert.equal(stamp?.headline, 'Observed Sep 24, 2026');
      assert.match(stamp?.detail ?? '', /Aug 1, 2026/, `the stamp does not state the fallback: ${stamp?.detail}`);
      assert.ok(timeBars.get(KEY)?.rail, 'the rail is still offered over the enumerated window');
    }
  );
});

test('the fallback statement clears once the user steps to a frame', async () => {
  await withSst({ sst: '2026-08-01', answer: () => domainsOk() }, async ({ map }) => {
    await mod.activate(map);
    assert.match(timeBars.get(KEY)?.stamp.detail ?? '', /Aug 1, 2026/);
    timeBars.get(KEY).rail.onStep(2); // 2026-09-22
    map.requestTile(frameSource('2026-09-22'), 'f1');
    map.loadTile(frameSource('2026-09-22'), 'f1', true);
    await settle();
    assert.equal(timeBars.get(KEY)?.stamp.headline, 'Observed Sep 22, 2026');
    assert.doesNotMatch(timeBars.get(KEY)?.stamp.detail ?? '', /Aug 1, 2026/);
  });
});

test('an earlier SST day names its own date on the horizon line; the newest day stays "now"', async () => {
  await withSst({ sst: '2026-08-01', answer: () => domainsOk() }, async ({ map }) => {
    await mod.activate(map);
    assert.equal(timeBars.get(KEY)?.stamp.asOf, undefined, 'the newest day is current');
    timeBars.get(KEY).rail.onStep(2); // 2026-09-22
    map.requestTile(frameSource('2026-09-22'), 'f1');
    map.loadTile(frameSource('2026-09-22'), 'f1', true);
    await settle();
    assert.equal(timeBars.get(KEY)?.stamp.asOf, 'Sep 22, 2026');
  });
});

for (const [name, body] of [
  ['a blank 200 body', ''],
  ['an HTML page at 200', '<!doctype html><html><body>maintenance</body></html>'],
  ['an XML body that lists no time step', '<Domains><DimensionDomain><Domain>not-a-range</Domain></DimensionDomain></Domains>']
]) {
  test(`${name} from DescribeDomains is no time axis: the link date is cleared and stated, never live under it`, async () => {
    const domains = gate();
    await withSst(
      { sst: '2026-09-21', answer: async () => (await domains.held, domainsOk(body)) },
      async ({ map, log }) => {
        const activation = mod.activate(map);
        await settle();
        proveLatestFrame(map);
        domains.release();
        await activation;
        assert.equal(timeline.sstDate, null);
        assert.ok(
          !log.seen.some((e) => (e.status === 'ready' || e.status === 'degraded') && e.sst !== null),
          `read ${describe(log.seen)}`
        );
        assert.ok(!log.seen.some((e) => e.status === 'no-data'), `read ${describe(log.seen)}: an unreadable axis is not a verified absence`);
        assert.match(timeBars.get(KEY)?.stamp.detail ?? '', /Sep 21, 2026/);
      }
    );
  });
}

test('a stalled DescribeDomains reaches its stated fallback inside the 10 s boot-idle budget (M8)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const never = gate(); // never released: only the request budget ends it
  await withSst({ answer: async () => (await never.held, domainsOk()) }, async ({ map, log }) => {
    const activation = mod.activate(map);
    await settle();
    proveLatestFrame(map);
    assert.equal(registry.getStatus(KEY), 'loading');
    t.mock.timers.tick(BOOT_IDLE_BUDGET_MS - 1);
    await settle();
    await activation;
    assert.match(
      timeBars.get(KEY)?.stamp.headline ?? '(no stamp)',
      /date unavailable/,
      'the time axis was still in flight at the boot-idle budget'
    );
    assert.equal(registry.getStatus(KEY), 'ready', `read ${describe(log.seen)}`);
  });
});

test('an abort during the DescribeDomains body read cancels the stream, writes nothing and leaves no listener', async () => {
  let cancelled = () => undefined;
  const streamCancelled = new Promise((resolve) => {
    cancelled = resolve;
  });
  const stalledBody = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('<Domains><DimensionDomain><Domain>2026-09-2'));
        },
        cancel() {
          cancelled();
        }
      }),
      { status: 200, headers: { 'Content-Type': 'text/xml' } }
    );
  await withSst({ sst: '2026-09-21', answer: stalledBody }, async ({ map, log, warn }) => {
    const activation = mod.activate(map);
    await settle();
    mod.deactivate(map);
    const mark = log.seen.length;
    const outcome = await Promise.race([
      streamCancelled.then(() => 'cancelled'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 2_000).unref())
    ]);
    assert.equal(outcome, 'cancelled', 'the stalled body was never cancelled');
    await activation;
    await settle();
    assert.equal(log.seen.length, mark, `wrote ${describe(log.seen.slice(mark))} after the cancel`);
    assert.equal(map.listenerCount(), 0, 'a map listener outlived deactivate');
    assert.deepEqual(warn.messages, [], 'a cancel is silent');
  });
});

test('a Nino 3.4 click before the popup frame chunk has painted draws the RONI chart once the frame paints, and a later click ends the wait', async (t) => {
  const snapshot = readFileSync(fileURLToPath(new URL('../public/data/enso-indices.json', import.meta.url)));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (!String(input).endsWith('data/enso-indices.json')) throw new Error(`unexpected egress from a node test: ${input}`);
    return new Response(snapshot, { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const observers = [];
  globalThis.MutationObserver = class {
    constructor(callback) {
      this.callback = callback;
      this.watching = false;
      observers.push(this);
    }
    observe() {
      this.watching = true;
    }
    disconnect() {
      this.watching = false;
    }
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    delete globalThis.MutationObserver;
  });
  // The popup's chart mount, absent until the coordinator paints the frame after the chunk's wait.
  let figure = null;
  const container = { querySelector: (selector) => (selector === '[data-popup-chart="enso-box-roni"]' ? figure : null) };
  const paint = () => {
    figure = { html: '', querySelector: () => null, insertAdjacentHTML(_where, html) { this.html += html; } };
    for (const o of observers.filter((o) => o.watching)) o.callback([]);
  };
  const map = new FakeMap();
  map.getContainer = () => container;
  mod.bindPopups(map);
  await settle();
  const clickListenerBaseline = map.listeners.get('click')?.size ?? 0;
  const target = globalThis.__rasterReadinessTest.targets.find((x) => x.layerIds.includes('nino34-box-fill'));

  const { model } = target.respond(null, { point: { x: 0, y: 0 }, lngLat: { lng: -145, lat: 0 } }, map);
  assert.ok(model.details.some((d) => d.chartKey === 'enso-box-roni'), 'the snapshot was read: the model carries the RONI chart');
  // A frame later (the old one-shot mount) the popup is still waiting for its chunk: nothing to draw into yet.
  await settle();
  assert.equal(figure, null);
  paint();
  await settle();
  assert.match(figure.html, /<svg class="ddm-chart"/, 'the chart is drawn into the painted figure');
  assert.equal(observers[0].watching, false, 'the watch ends at the paint');
  assert.equal(map.listeners.get('click')?.size ?? 0, clickListenerBaseline, 'the chart releases its click listener');

  // A commit superseded before it paints (the next click): the watch ends and draws nothing later.
  figure = null;
  target.respond(null, { point: { x: 0, y: 0 }, lngLat: { lng: -145, lat: 0 } }, map);
  map.emit('click', { lngLat: { lng: -145, lat: 0 } });
  assert.equal(observers[1].watching, false, 'a later click ends the watch');
  assert.equal(map.listeners.get('click')?.size ?? 0, clickListenerBaseline);
});

test('desktop pointer reads clear an old SST row only on known ocean', { timeout: 5_000 }, async (t) => {
  const events = new EventTarget();
  for (const method of ['addEventListener', 'removeEventListener', 'dispatchEvent']) {
    t.mock.method(globalThis, method, events[method].bind(events));
  }
  t.mock.method(globalThis, 'matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const region = {};
  const app = { classList: { contains: () => false }, hasAttribute: () => false };
  const seats = { app, 'panel-region': region, 'shell-region-host': { contains: (node) => node === region } };
  t.mock.method(document, 'getElementById', (id) => seats[id] ?? null);
  const previousObserver = globalThis.MutationObserver;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  const element = () => ({
    children: [], hidden: false, textContent: '',
    style: { setProperty() {} }, setAttribute() {}, addEventListener() {},
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; }
  });
  document.createElement = element;
  t.after(() => {
    delete document.createElement;
    if (previousObserver === undefined) delete globalThis.MutationObserver;
    else globalThis.MutationObserver = previousObserver;
  });

  const snapshot = readFileSync(fileURLToPath(new URL('../public/data/enso-indices.json', import.meta.url)));
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input);
    if (url.endsWith('data/enso-indices.json')) {
      return new Response(snapshot, { headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`unexpected egress from a node test: ${url}`);
  });
  t.mock.method(console, 'warn', () => {});
  let pixel = { status: 'ready', color: '#6b00db', words: 'Cooler than usual' };
  globalThis.__rasterReadinessTest.readPoint = async () => {
    if (pixel === null) throw new Error('SST request failed');
    return pixel;
  };
  t.after(() => delete globalThis.__rasterReadinessTest.readPoint);
  await import('../src/ui/sst-point-read.ts');
  const { initClusterService } = await import('../src/state/cluster-service.ts');
  const { mountOceanBox } = await import('../src/ui/ocean-box.ts');
  const dispose = initClusterService('enso');
  t.after(dispose);
  const host = element();
  mountOceanBox(host);
  const [row, graph, detail] = host.children;
  const drawn = new Promise((resolve) => Object.defineProperty(graph.children[1], 'innerHTML', { set: resolve }));
  events.dispatchEvent(new CustomEvent('ddm:enso-chain', { detail: { mounted: true } }));
  assert.equal(host.hidden, true);

  const map = new FakeMap();
  map.addLayer({ id: DEFAULT_LAYER });
  map.project = ([lng, lat]) => ({ x: lng + 400, y: 180 - lat });
  map.getTerrain = () => null;
  map.coveringTiles = () => [];
  mod.bindPopups(map);
  const click = (lng, lat) => map.emit('click', { lngLat: { lng, lat }, point: map.project([lng, lat]) });

  click(-165, 10);
  await drawn;
  assert.equal(row.hidden, false);
  assert.equal(row.children[1].textContent, 'Cooler than usual');
  assert.equal(graph.hidden, false);
  assert.equal(detail.hidden, false);
  pixel = { status: 'no-data' };
  click(-115, 10); // Transparent SST supplies no water evidence.
  await settle();
  assert.equal(row.hidden, false);
  pixel = { status: 'unreadable' };
  click(-100, 40); // Land, with no rendered SST tile.
  await settle();
  assert.equal(row.hidden, false);
  click(-163, 0); // An unrelated point in the box supplies no water proof.
  await settle();
  assert.equal(row.hidden, false);
  click(-165, 10); // The last successful SST read proved this spot was water.
  await settle();
  assert.equal(row.hidden, true);

  pixel = { status: 'ready', color: '#6b00db', words: 'Cooler than usual' };
  click(-165, 10);
  await settle();
  assert.equal(row.hidden, false);
  pixel = null;
  click(-145, 0); // Same mapped point as the Key's named water target.
  await settle();
  assert.equal(row.hidden, true);
  assert.equal(host.hidden, false);
  assert.equal(graph.hidden, false);
  assert.equal(detail.hidden, false);
});

// Audit round 2 (R2-25): a second step during the first one's tile wait read
// `previous` as the first target (still at opacity 0), so the day actually on
// screen was never faded out and showed through the new one.
test('a quick second step fades out the day still on screen, not only the step it superseded', async () => {
  await withSst({ answer: () => domainsOk() }, async ({ map }) => {
    const fades = [];
    globalThis.__rasterReadinessTest.fades = fades;
    try {
      await mod.activate(map);
      proveLatestFrame(map);
      const step = async (index, prove) => {
        timeBars.get(KEY).rail.onStep(index);
        if (prove) {
          map.requestTile(frameSource(WINDOW[index]), `${WINDOW[index]}-1`);
          map.loadTile(frameSource(WINDOW[index]), `${WINDOW[index]}-1`, true);
        }
        await settle();
      };
      await step(2, true); // 2026-09-22 on screen
      await step(1, false); // 2026-09-21: its tiles never arrive
      await step(3, true); // 2026-09-23 supersedes it
      const last = fades.at(-1);
      assert.deepEqual(last.incoming.map((f) => f.layerId), [frameSource('2026-09-23')]);
      const out = last.outgoing.map((f) => f.layerId);
      assert.ok(out.includes(frameSource('2026-09-22')), `the day on screen was not faded out: ${out.join(', ')}`);
      assert.ok(!out.includes(frameSource('2026-09-23')), 'the incoming day was faded out');
    } finally {
      delete globalThis.__rasterReadinessTest.fades;
    }
  });
});

test('a late DescribeDomains answer after a re-activation superseded it changes nothing', async () => {
  const first = gate();
  const lateXml = DOMAINS_XML.replace('2026-09-20/2026-09-24', '2026-08-01/2026-08-05');
  await withSst(
    { answer: async (call) => (call === 1 ? (await first.held, domainsOk(lateXml)) : domainsOk()) },
    async ({ map }) => {
      const superseded = mod.activate(map);
      await settle();
      registry.setStatus(KEY, 'loading');
      await mod.activate(map);
      proveLatestFrame(map);
      assert.equal(registry.getStatus(KEY), 'ready');
      first.release();
      await superseded;
      await settle();
      assert.equal(timeBars.get(KEY)?.stamp.headline, 'Observed Sep 24, 2026', 'the superseded answer rewrote the axis');
      assert.equal(registry.getStatus(KEY), 'ready');
    }
  );
});

// Audit round 5 (R5-33): an ENSO press flies the camera to the Pacific, and the
// once-per-session toast read the land view it was leaving. Last in this file:
// the toast's latch is per module, and only this case raises it.
test('the zoom-out toast is judged where the camera settles, never during the flight to the Pacific', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown = [];
  const toast = { hidden: true, offsetWidth: 0, classList: { add() {}, remove() {} }, set textContent(text) { shown.push(text); } };
  const getElementById = document.getElementById;
  document.getElementById = (id) => (id === 'copy-toast' ? toast : null);
  const land = { getWest: () => -125, getEast: () => -100, getSouth: () => 30, getNorth: () => 50 };
  try {
    await withSst({ answer: () => domainsOk() }, async ({ map }) => {
      const pacific = map.getBounds();
      const flyFromLand = async () => {
        map.getBounds = () => land;
        map.moving = true;
        await mod.activate(map);
        map.moving = false;
      };
      await flyFromLand();
      assert.deepEqual(shown, [], 'no toast while the camera is still over land in flight');
      map.getBounds = () => pacific;
      map.emit('moveend');
      assert.deepEqual(shown, [], 'the flight ended over the Pacific');
      // Turned off before the move ends: nothing is said for a layer that has left.
      await flyFromLand();
      mod.deactivate(map);
      map.emit('moveend');
      assert.deepEqual(shown, []);
      // A move that ends off the Pacific says it once, and only once a session.
      await flyFromLand();
      map.emit('moveend');
      assert.equal(shown.length, 1);
      assert.match(
        shown[0],
        /Sea surface warmer or cooler than usual, worldwide\. Zoom out to the equatorial Pacific for El Niño and La Niña\./
      );
      await mod.activate(map);
      assert.equal(shown.length, 1);
    });
  } finally {
    document.getElementById = getElementById;
  }
});
