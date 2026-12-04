import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * S30D P3-CANCEL (REGISTER found-117; plan rule 5): turning HeatRisk or the
 * NWS alerts off while their `activate` is in flight aborts the requests that
 * activation holds at that moment, through the controller-owned
 * `LayerActivation.signal`, instead of letting them run out their network
 * budget behind the serialized teardown.
 *
 * The REAL `createLayerController` drives the REAL `src/layers/heatrisk.ts`
 * and `src/layers/nws-alerts.ts`; only the controller's peripheral modules
 * (the DOM overlay, the legend, the time bar, the URL writer, the map
 * ordering and fade helpers, the click coordinator, the popup builder, the
 * raster tile watcher) are replaced by recorders, and `fetch` is stubbed (no
 * network decides a result). The fetch stub rejects when the request's signal
 * aborts, the way a real fetch does, except in the "late answer" cases where
 * it deliberately answers AFTER the abort to model a response that raced past
 * it.
 *
 * Red on the untouched code (7210c72): the held request's signal is still
 * live at `deactivate`, a second request follows the release, and the late
 * path draws a source, a legend and the "Loading HeatRisk..." indicator
 * before the controller undoes it.
 */

// The product modules import each other without extensions, which the
// bundler resolves and Node's type stripping does not (the same hook as
// tests/briefing-truth.test.mjs and tests/popup-frame.test.mjs).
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

const actualLayers = await import('../src/config/layers.ts');
const { LAYER_DEFS } = actualLayers;
const { registry } = await import('../src/state/registry.ts');

// What the recorders saw: every indicator, legend, source and layer the two
// modules put on the page, in order.
const seen = {
  loading: [],
  legends: [],
  timeBars: [],
  sources: [],
  layers: [],
  urlWrites: [],
  tileReports: [],
  // The alerts' own key: the rows each legend render lists, and every snapshot event's detail.
  alertKeys: [],
  snapshots: []
};
globalThis.cancelSeen = seen;
globalThis.cancelDefs = LAYER_DEFS;
globalThis.cancelLayerExports = actualLayers;
globalThis.cancelModules = new Map();

const stubs = {
  // The controller imports MapLibre as a namespace but only for types, and the
  // real bundle needs a DOM at load.
  'maplibre-gl': 'export const stub = true;',
  '/config/layers': `export const LAYER_DEFS=globalThis.cancelDefs;
    export const DEFAULT_ON_KEYS=globalThis.cancelLayerExports.DEFAULT_ON_KEYS;
    export const resolveExclusiveSurface=globalThis.cancelLayerExports.resolveExclusiveSurface;
    export const getLayerDef=key=>LAYER_DEFS.find(d=>d.key===key);
    export const getLoadedLayerModule=key=>globalThis.cancelModules.get(key);
    export const loadLayerModule=async def=>getLoadedLayerModule(def.key);`,
  './cluster-service': 'export function isCommittedCompositionKey(){ return false; }',
  '/state/url': `export function parseHeatRiskDayParam(){return null;}
    export function syncHeatRiskDayParam(day){globalThis.cancelSeen.urlWrites.push(day);}`,
  '/map/layer-order': 'export function reassertLabelOrder(){} export function reassertThematicOrder(){}',
  '/util/layer-fade': 'export function fadeInLayers(){} export async function fadeOutLayers(){ await globalThis.cancelFadeHold; }',
  '/ui/overlay': `let n=0;
    export function showLoading(text){ globalThis.cancelSeen.loading.push(text); return ++n; }
    export function hideLoading(){}`,
  '/ui/legend-registry': `export const LEGEND_ORDER={surface:1,event:2};
    export function showLegend(key, spec){ globalThis.cancelSeen.legends.push(key); if (key === 'nws-alerts') spec.render(null); return null; }
    export function hideLegend(){}
    export function renderSwatchLegend(body, title, entries){ globalThis.cancelSeen.alertKeys.push(entries.map((entry) => entry.label)); }`,
  '/ui/time-bar': `export function setTimeBar(key){ globalThis.cancelSeen.timeBars.push(key); }
    export function clearTimeBar(){}`,
  '/map/interaction-coordinator': 'export function registerClickTarget(){}',
  '/ui/popups': 'export function buildNwsAlertPopupHtml(){ return ""; }',
  '/util/raster-status': 'export function watchRasterTiles(map, id, report){ globalThis.cancelSeen.tileReports.push(report); return { detach(){} }; }'
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    const stub = Object.entries(stubs).find(([suffix]) => specifier.endsWith(suffix));
    if (stub) {
      return {
        url: `data:text/javascript,${encodeURIComponent(stub[1])}`,
        shortCircuit: true
      };
    }
    return nextResolve(specifier, context);
  }
});

globalThis.window = globalThis;
// The alerts' refresh and expiry timers are minutes long; the fetch budgets
// (10 s, 15 s) are shorter. Count the long ones still pending so "zero
// pending work after cancel" is an observation, not an assumption.
const longTimers = new Set();
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => {
  const handle = realSetTimeout(
    (...args) => {
      longTimers.delete(handle);
      fn(...args);
    },
    ms,
    ...rest
  );
  if (typeof ms === 'number' && ms >= 60_000) longTimers.add(handle);
  return handle;
};
globalThis.clearTimeout = (handle) => {
  longTimers.delete(handle);
  realClearTimeout(handle);
};
globalThis.dispatchEvent = (event) => {
  if (event?.type === 'ddm:nws-products-snapshot') seen.snapshots.push(event.detail);
  return true;
};
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.document = {
  hidden: false,
  addEventListener() {},
  removeEventListener() {}
};

const { createLayerController } = await import('../src/state/layer-controller.ts');
const heat = await import('../src/layers/heatrisk.ts');
const alerts = await import('../src/layers/nws-alerts.ts');
const bcws = await import('../src/layers/bcws-fires.ts');
const { forgetBcwsStampRead } = await import('../src/util/bcws-perimeter-read.ts');
const { HAZARD_CLUSTERS, HEAT_FIRE_ALERTS } = await import('../src/config/clusters.ts');
const { getHazardCluster, setHazardCluster } = await import('../src/state/cluster-store.ts');
const service = await import('../src/state/cluster-service.ts');
// The alerts follow the person's hazard (cluster-service getSelectedHazard), which a store write reaches through the running service.
service.initClusterService();

const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_TIME = 1_785_153_600_000;
const TIMES = Array.from({ length: 7 }, (_, index) => FIRST_TIME + index * DAY_MS);

const METADATA_BODY = JSON.stringify({
  timeInfo: { timeExtent: [TIMES[0], TIMES[6]] }
});
const CATALOG_BODY = JSON.stringify({
  features: TIMES.map((validTime, index) => ({
    attributes: { name: `HeatRisk_${index + 1}_Mercator`, idp_validtime: validTime }
  }))
});
const WWA_BODY = JSON.stringify({ type: 'FeatureCollection', features: [] });

function fakeMap() {
  const sources = new Map();
  const layers = new Map();
  return {
    on() {},
    off() {},
    getCenter: () => ({ lng: -121, lat: 46 }),
    // A southern British Columbia view, for the viewport-scoped BC read.
    getBounds: () => ({ getWest: () => -123, getSouth: () => 48.5, getEast: () => -119, getNorth: () => 50.5 }),
    getSource: (id) => sources.get(id),
    getLayer: (id) => layers.get(id),
    addSource(id, spec) {
      seen.sources.push(id);
      sources.set(id, { setData() {}, spec });
    },
    addLayer(spec) {
      seen.layers.push(spec.id);
      layers.set(spec.id, spec);
    },
    removeLayer: (id) => layers.delete(id),
    removeSource: (id) => sources.delete(id)
  };
}

function resetSeen() {
  for (const list of Object.values(seen)) list.length = 0;
  for (const key of registry.getActiveKeys()) registry.deactivate(key);
  // Each case is a fresh fixture service: no BC stamp read carries over.
  forgetBcwsStampRead();
}

function harness(map, initial) {
  const checked = new Set(initial);
  const view = {
    setCheckbox(key, on) {
      if (on) checked.add(key);
      else checked.delete(key);
    },
    isCheckboxChecked: (key) => checked.has(key),
    clearLayerStatus() {},
    announce() {}
  };
  return createLayerController(map, view);
}

async function settle() {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * A `fetch` that holds the requests listed in `holdIndexes` (0-based, in issue
 * order) until `release()` and answers every other request at once. A held
 * request rejects with an AbortError when its signal aborts, as a real fetch
 * does, unless `ignoreAbort` models a response that raced past the abort.
 */
function installFetch(bodyFor, { holdIndexes = [0], ignoreAbort = false } = {}) {
  const calls = [];
  const held = [];
  globalThis.fetch = (url, options) => {
    const index = calls.length;
    const signal = options?.signal ?? null;
    calls.push({ url: String(url), signal });
    const body = bodyFor(String(url));
    if (!holdIndexes.includes(index)) {
      return Promise.resolve(new Response(body, { status: 200 }));
    }
    return new Promise((resolve, reject) => {
      held.push(() => resolve(new Response(body, { status: 200 })));
      if (!ignoreAbort) {
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      }
    });
  };
  return {
    calls,
    release() {
      for (const release of held.splice(0, held.length)) release();
    }
  };
}

const heatBody = (url) => (url.includes('/query') ? CATALOG_BODY : METADATA_BODY);
const wwaBody = () => WWA_BODY;

const noDraw = () => {
  assert.deepEqual(seen.sources, [], 'no source was added');
  assert.deepEqual(seen.layers, [], 'no layer was added');
  // The controller's own indicator reads "Loading HeatRisk (Experimental)...";
  // the module's frame indicator is the bare "Loading HeatRisk...".
  assert.deepEqual(
    seen.loading.filter((text) => text === 'Loading HeatRisk...'),
    [],
    'no frame indicator'
  );
  assert.deepEqual(seen.legends, [], 'no legend or key row was shown');
  assert.deepEqual(seen.timeBars, [], 'no time bar was installed');
};

test('HeatRisk: off while the metadata read is held aborts it at once, issues no catalog read and draws nothing', async (t) => {
  resetSeen();
  const net = installFetch(heatBody, { holdIndexes: [0] });
  const map = fakeMap();
  t.after(() => {
    net.release();
    heat.deactivate(map);
  });
  globalThis.cancelModules.set('heatrisk', heat);
  const controller = harness(map, ['heatrisk']);
  const activation = controller.activate('heatrisk');
  await settle();
  assert.equal(net.calls.length, 1, 'the metadata read is the only request so far');
  assert.equal(net.calls[0].signal.aborted, false);

  controller.deactivate('heatrisk');
  assert.equal(net.calls[0].signal.aborted, true, 'the held metadata request aborts at the moment of off');

  net.release();
  await activation;
  await settle();
  assert.equal(net.calls.length, 1, 'no catalog request follows the release');
  noDraw();
  assert.equal(registry.getActiveKeys().has('heatrisk'), false);
});

test('HeatRisk: off while the catalog read is held aborts it at once and draws nothing', async (t) => {
  resetSeen();
  const net = installFetch(heatBody, { holdIndexes: [1] });
  const map = fakeMap();
  t.after(() => {
    net.release();
    heat.deactivate(map);
  });
  globalThis.cancelModules.set('heatrisk', heat);
  const controller = harness(map, ['heatrisk']);
  const activation = controller.activate('heatrisk');
  await settle();
  assert.equal(net.calls.length, 2, 'metadata answered, catalog held');
  assert.equal(net.calls[1].signal.aborted, false);

  controller.deactivate('heatrisk');
  assert.equal(net.calls[1].signal.aborted, true, 'the held catalog request aborts at the moment of off');

  net.release();
  await activation;
  await settle();
  assert.equal(net.calls.length, 2, 'no third request');
  noDraw();
});

test('HeatRisk: a metadata answer that lands after the abort is dropped, with no catalog read and nothing drawn', async (t) => {
  resetSeen();
  const net = installFetch(heatBody, { holdIndexes: [0], ignoreAbort: true });
  const map = fakeMap();
  t.after(() => {
    net.release();
    heat.deactivate(map);
  });
  globalThis.cancelModules.set('heatrisk', heat);
  const controller = harness(map, ['heatrisk']);
  const activation = controller.activate('heatrisk');
  await settle();
  controller.deactivate('heatrisk');
  assert.equal(net.calls[0].signal.aborted, true);

  net.release();
  await activation;
  await settle();
  assert.equal(net.calls.length, 1, 'the late answer starts no catalog read');
  noDraw();
});

test('HeatRisk: a normal activation is unchanged (metadata, then catalog, then one frame and its indicator)', async (t) => {
  resetSeen();
  const net = installFetch(heatBody, { holdIndexes: [] });
  const map = fakeMap();
  t.after(() => {
    net.release();
    heat.deactivate(map);
  });
  globalThis.cancelModules.set('heatrisk', heat);
  const controller = harness(map, ['heatrisk']);
  await controller.activate('heatrisk');
  await settle();
  assert.deepEqual(
    net.calls.map((call) => (call.url.includes('/query') ? 'catalog' : 'metadata')),
    ['metadata', 'catalog']
  );
  assert.equal(net.calls[0].signal.aborted, false);
  assert.equal(net.calls[1].signal.aborted, false);
  assert.deepEqual(seen.sources, ['heatrisk-frame-1']);
  assert.deepEqual(seen.layers, ['heatrisk']);
  assert.ok(seen.loading.includes('Loading HeatRisk...'), 'the frame indicator opens');
  assert.ok(!seen.legends.includes('heatrisk'), 'the coverage sentence lives in Technical information, not a legend');
});

test('HeatRisk: a later off, after a settled activation, does not disturb a re-activation', async (t) => {
  resetSeen();
  const net = installFetch(heatBody, { holdIndexes: [] });
  const map = fakeMap();
  t.after(() => {
    net.release();
    heat.deactivate(map);
  });
  globalThis.cancelModules.set('heatrisk', heat);
  const controller = harness(map, ['heatrisk']);
  await controller.activate('heatrisk');
  controller.deactivate('heatrisk');
  await settle();
  const before = net.calls.length;
  await controller.activate('heatrisk');
  await settle();
  assert.equal(net.calls.length, before + 2, 'the second activation reads metadata and catalog afresh');
  assert.equal(net.calls[before].signal.aborted, false);
  assert.equal(net.calls[before + 1].signal.aborted, false);
  assert.ok(seen.sources.length >= 2, 'the re-activation drew its frame');
});

test('HeatRisk: a tile verdict while its off fade runs installs no time bar, so the next surface keeps the bar', async (t) => {
  resetSeen();
  const net = installFetch(heatBody, { holdIndexes: [] });
  const map = fakeMap();
  let releaseFade = () => {};
  t.after(() => {
    releaseFade();
    globalThis.cancelFadeHold = undefined;
    net.release();
    heat.deactivate(map);
  });
  globalThis.cancelModules.set('heatrisk', heat);
  const controller = harness(map, ['heatrisk']);
  await controller.activate('heatrisk');
  await settle();
  const report = seen.tileReports.at(-1);
  assert.equal(typeof report, 'function', 'setup: the frame watcher is attached');
  report('ready');
  assert.equal(seen.timeBars.at(-1), 'heatrisk', 'setup: a verdict while on re-installs the bar');
  const installs = seen.timeBars.length;
  // Off intent; the serialized teardown waits on the fade, which is held.
  globalThis.cancelFadeHold = new Promise((resolve) => { releaseFade = resolve; });
  controller.deactivate('heatrisk');
  await settle();
  assert.equal(registry.getActiveKeys().has('heatrisk'), true, 'setup: the teardown is still behind the fade');
  // A tile cycle finishing inside the fade (the camera leaving for the Pacific).
  report('ready');
  report('degraded');
  assert.equal(seen.timeBars.length, installs, 'no time bar install after off intent');
  releaseFade();
  await settle();
  assert.equal(registry.getActiveKeys().has('heatrisk'), false);
});

test('NWS alerts: off while the WWA read is held aborts it at once and draws nothing', async (t) => {
  resetSeen();
  const net = installFetch(wwaBody, { holdIndexes: [0] });
  const map = fakeMap();
  t.after(() => {
    net.release();
    alerts.deactivate(map);
  });
  globalThis.cancelModules.set('nws-alerts', alerts);
  const controller = harness(map, ['nws-alerts']);
  const activation = controller.activate('nws-alerts');
  await settle();
  assert.equal(net.calls.length, 1);
  assert.equal(net.calls[0].signal.aborted, false);

  controller.deactivate('nws-alerts');
  assert.equal(net.calls[0].signal.aborted, true, 'the held WWA request aborts at the moment of off');

  net.release();
  await activation;
  await settle();
  assert.equal(net.calls.length, 1, 'no refresh request follows');
  assert.equal(longTimers.size, 0, 'no refresh or expiry timer is left pending');
  assert.deepEqual(seen.sources, []);
  assert.deepEqual(seen.layers, []);
  assert.deepEqual(seen.legends, []);
  assert.equal(registry.getActiveKeys().has('nws-alerts'), false);
});

test('NWS alerts: an answer that lands after the abort is dropped and draws nothing', async (t) => {
  resetSeen();
  const net = installFetch(wwaBody, { holdIndexes: [0], ignoreAbort: true });
  const map = fakeMap();
  t.after(() => {
    net.release();
    alerts.deactivate(map);
  });
  globalThis.cancelModules.set('nws-alerts', alerts);
  const controller = harness(map, ['nws-alerts']);
  const activation = controller.activate('nws-alerts');
  await settle();
  controller.deactivate('nws-alerts');
  assert.equal(net.calls[0].signal.aborted, true);

  net.release();
  await activation;
  await settle();
  assert.equal(net.calls.length, 1);
  assert.deepEqual(seen.sources, []);
  assert.deepEqual(seen.layers, []);
  assert.deepEqual(seen.legends, []);
});

test('NWS alerts: a normal activation is unchanged (one read, then the source, layers and legend)', async (t) => {
  resetSeen();
  const net = installFetch(wwaBody, { holdIndexes: [] });
  const map = fakeMap();
  t.after(() => {
    net.release();
    alerts.deactivate(map);
  });
  globalThis.cancelModules.set('nws-alerts', alerts);
  const controller = harness(map, ['nws-alerts']);
  await controller.activate('nws-alerts');
  await settle();
  assert.equal(net.calls.length, 1);
  assert.equal(net.calls[0].signal.aborted, false);
  assert.deepEqual(seen.sources, ['nws-alerts']);
  assert.deepEqual(seen.layers, ['nws-alerts-fill', 'nws-alerts-outline']);
  assert.ok(seen.legends.includes('nws-alerts'));
  assert.equal(longTimers.size, 1, 'the five-minute refresh is scheduled as before');
  const drawn = alerts.currentHeatFireSnapshot();
  assert.ok(drawn);
  const clock = t.mock.method(Date, 'now', () => drawn.asOf + 299_999);
  assert.equal(alerts.currentHeatFireSnapshot().asOf, drawn.asOf);
  clock.mock.mockImplementation(() => drawn.asOf + 300_000);
  assert.equal(alerts.currentHeatFireSnapshot(), null, 'a delayed map refresh cannot renew an old read');
});

/** The product names one WWA request asked for. */
const askedFor = (call) =>
  (new URL(call.url).searchParams.get('where') ?? '').replace(/^prod_type IN \(|\)$/g, '').split(',').map((name) => name.replace(/^'|'$/g, ''));

/** Commit `mode` for one case and restore the store after it. */
function inMode(t, mode) {
  const before = getHazardCluster();
  setHazardCluster(mode);
  t.after(() => setHazardCluster(before));
}

test('NWS alerts: in ENSO the one read asks for exactly the ENSO products and an empty answer is no data', async (t) => {
  resetSeen();
  inMode(t, 'enso');
  const net = installFetch(wwaBody, { holdIndexes: [] });
  const map = fakeMap();
  t.after(() => {
    net.release();
    alerts.deactivate(map);
  });
  globalThis.cancelModules.set('nws-alerts', alerts);
  const controller = harness(map, ['nws-alerts']);
  await controller.activate('nws-alerts');
  await settle();
  assert.equal(net.calls.length, 1);
  assert.deepEqual(askedFor(net.calls[0]), [...HAZARD_CLUSTERS.enso.alerts.events]);
  assert.equal(alerts.currentHeatFireSnapshot(), null);
  assert.equal(registry.getStatus('nws-alerts'), 'no-data');
  assert.equal(longTimers.size, 1, 'the five-minute refresh is scheduled');
});

test('NWS alerts: a mode that names no products gets no read and reads unavailable, never none', async (t) => {
  resetSeen();
  const named = HAZARD_CLUSTERS.drought.alerts;
  delete HAZARD_CLUSTERS.drought.alerts;
  t.after(() => {
    HAZARD_CLUSTERS.drought.alerts = named;
  });
  inMode(t, 'drought');
  const net = installFetch(wwaBody, { holdIndexes: [] });
  const map = fakeMap();
  t.after(() => {
    net.release();
    alerts.deactivate(map);
  });
  globalThis.cancelModules.set('nws-alerts', alerts);
  const controller = harness(map, ['nws-alerts']);
  await controller.activate('nws-alerts');
  await settle();
  assert.equal(net.calls.length, 0, 'no request at all');
  assert.equal(registry.getStatus('nws-alerts'), 'error');
  assert.deepEqual(seen.sources, []);
  assert.equal(registry.getActiveKeys().has('nws-alerts'), false);
});

test('NWS alerts: a failed read is unavailable, never zero alerts', async (t) => {
  resetSeen();
  const calls = [];
  globalThis.fetch = (url) => {
    calls.push(String(url));
    return Promise.resolve(new Response('busy', { status: 503 }));
  };
  const map = fakeMap();
  t.after(() => alerts.deactivate(map));
  globalThis.cancelModules.set('nws-alerts', alerts);
  const controller = harness(map, ['nws-alerts']);
  await controller.activate('nws-alerts');
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(registry.getStatus('nws-alerts'), 'error');
  assert.deepEqual(seen.sources, [], 'nothing drawn, no empty layer standing for none');
  assert.equal(registry.getActiveKeys().has('nws-alerts'), false);
});

test('NWS alerts: a mode change while on reads the new mode\'s products at once, and a change that keeps them reads nothing', async (t) => {
  resetSeen();
  inMode(t, 'heat');
  const net = installFetch(wwaBody, { holdIndexes: [] });
  const map = fakeMap();
  t.after(() => {
    net.release();
    alerts.deactivate(map);
  });
  globalThis.cancelModules.set('nws-alerts', alerts);
  const controller = harness(map, ['nws-alerts']);
  await controller.activate('nws-alerts');
  await settle();
  assert.deepEqual(askedFor(net.calls[0]), [...HEAT_FIRE_ALERTS.events]);
  setHazardCluster('enso');
  await settle();
  assert.equal(net.calls.length, 2, 'the ENSO products are read at once');
  assert.deepEqual(askedFor(net.calls[1]), [...HAZARD_CLUSTERS.enso.alerts.events]);
  setHazardCluster('heat');
  await settle();
  assert.deepEqual(askedFor(net.calls[2]), [...HEAT_FIRE_ALERTS.events]);
  // Drought names the same heat and fire weather products.
  setHazardCluster('drought');
  await settle();
  assert.equal(net.calls.length, 3, 'the same products are not read again');
  assert.equal(registry.getStatus('nws-alerts'), 'no-data');
  assert.equal(longTimers.size, 1, 'one five-minute refresh, not one per read');
});

test('NWS alerts: a custom set made from ENSO keeps the ENSO products, though its store claim reads Drought', async (t) => {
  resetSeen();
  inMode(t, 'enso');
  const net = installFetch(wwaBody, { holdIndexes: [] });
  const map = fakeMap();
  t.after(() => {
    net.release();
    alerts.deactivate(map);
    // The demotion left the store on Drought; put the service back on it too.
    service.restoreCommittedCluster('drought', null);
  });
  globalThis.cancelModules.set('nws-alerts', alerts);
  await harness(map, ['nws-alerts']).activate('nws-alerts');
  await settle();
  assert.deepEqual(askedFor(net.calls[0]), [...HAZARD_CLUSTERS.enso.alerts.events]);
  // Hydrography on top: outside ENSO's composition, so the set demotes to custom and the store reads Drought.
  service.reconcileClusterWithLayerIntent(new Set([...service.composeClusterIntent('enso'), 'nws-alerts', 'hydrography']));
  await settle();
  assert.equal(service.getCommittedSnapshot().cluster, 'custom', 'setup: a custom set');
  assert.equal(getHazardCluster(), 'drought', 'setup: its store claim');
  assert.equal(service.getSelectedHazard(), 'enso');
  assert.equal(net.calls.length, 1, 'no heat and fire weather read replaces the ENSO products');
  assert.equal(registry.getStatus('nws-alerts'), 'no-data');
});

/** One WWA feature in force for the next six hours, as the service answers it. */
const wwaFeature = (prodType) => ({
  type: 'Feature',
  properties: { prod_type: prodType, onset: null, ends: new Date(Date.now() + 6 * 3_600_000).toISOString(), expiration: null, wfo: 'KSEW' },
  geometry: { type: 'Polygon', coordinates: [[[-123, 46], [-122, 46], [-122, 47], [-123, 47], [-123, 46]]] }
});
const wwaAnswer = (...products) => JSON.stringify({ type: 'FeatureCollection', features: products.map(wwaFeature) });
const HEAT_FIRE_ROWS = ['Extreme Heat Warning', 'Extreme Heat Watch', 'Heat Advisory', 'Red Flag Warning', 'Fire Weather Watch'];

/** Activate the alerts under `mode` against `answer` (a response maker), and settle. */
async function alertsIn(t, mode, answer) {
  resetSeen();
  inMode(t, mode);
  const calls = [];
  globalThis.fetch = (url) => {
    calls.push(String(url));
    return Promise.resolve(answer(String(url)));
  };
  const map = fakeMap();
  t.after(() => alerts.deactivate(map));
  globalThis.cancelModules.set('nws-alerts', alerts);
  await harness(map, ['nws-alerts']).activate('nws-alerts');
  await settle();
  return calls;
}

test('NWS alerts: the key lists every heat and fire weather product, and only the ENSO products the read holds, in set order', async (t) => {
  await alertsIn(t, 'enso', () => new Response(wwaAnswer('Flood Watch', 'Flash Flood Warning', 'Flood Watch'), { status: 200 }));
  assert.deepEqual(seen.alertKeys.at(-1), ['Flash Flood Warning', 'Flood Watch'], 'the sidebar legend');
  assert.deepEqual(seen.snapshots.at(-1), { status: 'ready', asOf: seen.snapshots.at(-1).asOf, truncated: false, events: ['Flash Flood Warning', 'Flood Watch'] });
});

test('NWS alerts: an empty or failed ENSO read lists no product; heat and fire weather keeps its full rows either way', async (t) => {
  await alertsIn(t, 'enso', () => new Response(wwaAnswer(), { status: 200 }));
  assert.deepEqual(seen.alertKeys.at(-1), []);
  assert.deepEqual(seen.snapshots.at(-1).events, []);
  // A failed first read: the unavailable key, then the controller's cleanup ('inactive').
  const failed = () => seen.snapshots.find((snapshot) => snapshot.status === 'error');
  await alertsIn(t, 'enso', () => new Response('busy', { status: 503 }));
  assert.deepEqual(seen.alertKeys.at(-1), []);
  assert.deepEqual(failed().events, []);
  await alertsIn(t, 'heat', () => new Response(wwaAnswer(), { status: 200 }));
  assert.deepEqual(seen.alertKeys.at(-1), HEAT_FIRE_ROWS);
  await alertsIn(t, 'heat', () => new Response('busy', { status: 503 }));
  assert.deepEqual(seen.alertKeys.at(-1), HEAT_FIRE_ROWS);
  assert.deepEqual(failed().events, [...HEAT_FIRE_ALERTS.events]);
});

test('NWS alerts: off intent stops following the mode, so a mode change during the off fade neither empties the polygons nor starts a read', async (t) => {
  resetSeen();
  inMode(t, 'heat');
  const net = installFetch(() => wwaAnswer('Red Flag Warning'), { holdIndexes: [] });
  const map = fakeMap();
  let releaseFade = () => {};
  t.after(() => {
    releaseFade();
    globalThis.cancelFadeHold = undefined;
    net.release();
    alerts.deactivate(map);
  });
  globalThis.cancelModules.set('nws-alerts', alerts);
  const controller = harness(map, ['nws-alerts']);
  await controller.activate('nws-alerts');
  await settle();
  let emptied = 0;
  map.getSource('nws-alerts').setData = (data) => {
    if (data.features.length === 0) emptied += 1;
  };
  // Leaving heat for ENSO: off intent first (the teardown waits on the fade), then the store change.
  globalThis.cancelFadeHold = new Promise((resolve) => { releaseFade = resolve; });
  controller.deactivate('nws-alerts');
  setHazardCluster('enso');
  await settle();
  assert.equal(registry.getActiveKeys().has('nws-alerts'), true, 'setup: the teardown is still behind the fade');
  assert.equal(net.calls.length, 1, 'no read for the mode the layer is leaving with');
  assert.equal(emptied, 0, 'the polygons fade out as drawn');
  releaseFade();
  await settle();
  assert.equal(registry.getActiveKeys().has('nws-alerts'), false);
  assert.equal(net.calls.length, 1);
});

for (const late of ['an answer', 'a failure']) {
  test(`NWS alerts: ${late} for the mode left behind is dropped, nothing is drawn from it, and the new mode's read goes out`, async (t) => {
    resetSeen();
    inMode(t, 'heat');
    const calls = [];
    let releaseFirst = () => {};
    globalThis.fetch = (url) => {
      calls.push(String(url));
      if (calls.length > 1) return Promise.resolve(new Response(wwaAnswer('Flood Warning'), { status: 200 }));
      const first = late === 'an answer' ? new Response(wwaAnswer('Red Flag Warning'), { status: 200 }) : new Response('busy', { status: 503 });
      return new Promise((resolve) => { releaseFirst = () => resolve(first); });
    };
    const map = fakeMap();
    const drawn = [];
    const addSource = map.addSource;
    map.addSource = (id, spec) => {
      addSource(id, spec);
      drawn.push(...spec.data.features.map((feature) => feature.properties.event));
      map.getSource(id).setData = (data) => drawn.push(...data.features.map((feature) => feature.properties.event));
    };
    t.after(() => {
      releaseFirst();
      alerts.deactivate(map);
    });
    globalThis.cancelModules.set('nws-alerts', alerts);
    const controller = harness(map, ['nws-alerts']);
    const activation = controller.activate('nws-alerts');
    await settle();
    assert.equal(calls.length, 1, 'setup: the heat read is held');
    setHazardCluster('enso');
    await settle();
    assert.equal(calls.length, 1, 'one read at a time');
    releaseFirst();
    await activation;
    await settle();
    assert.equal(calls.length, 2, 'the ENSO read goes out once the held one is dropped');
    assert.deepEqual(askedFor({ url: calls[1] }), [...HAZARD_CLUSTERS.enso.alerts.events]);
    assert.deepEqual(drawn, ['Flood Warning'], 'nothing drawn from the read for the mode left behind');
    assert.equal(registry.getStatus('nws-alerts'), 'ready');
    assert.equal(registry.getActiveKeys().has('nws-alerts'), true, 'the activation stands');
    assert.equal(seen.snapshots.some((snapshot) => snapshot.status === 'error'), false, 'no unavailable state from the old read');
  });
}

for (const key of ['cpc-seasonal-precip', 'cpc-seasonal-temp', 'cpc-610-precip', 'cpc-610-temp', 'cpc-814-precip', 'cpc-814-temp']) {
  for (const held of [false, true]) {
    test(`CPC ${key}: real controller Off ${held ? 'aborts held headers and suppresses late drawing' : 'cleans its completed source and registry'}`, async (t) => {
      const { cpcExtendedPolygons, cpcSeasonalBody } = await import('./cpc-seasonal-polygon-fixtures.mjs');
      // The registered LayerDef and the shipped module with its admitted limits.
      assert.ok(LAYER_DEFS.some(row => row.key === key));
      const module = await import(`../src/layers/${key}.ts`);
      globalThis.cancelModules.set(key, module);
      resetSeen();
      const originalFetch = globalThis.fetch;
      const body = key.startsWith('cpc-seasonal-') ? cpcSeasonalBody('polygons') : cpcExtendedPolygons();
      const net = installFetch(() => JSON.stringify(body),
        { holdIndexes: held ? [0] : [], ignoreAbort: held });
      const map = fakeMap();
      t.after(() => {
        net.release();
        module.deactivate(map);
        registry.deactivate(key);
        globalThis.cancelModules.delete(key);
        globalThis.fetch = originalFetch;
      });
      const controller = harness(map, [key]);
      const pending = controller.activate(key);
      if (held) await settle();
      else await pending;
      assert.equal(net.calls.length, 1);
      assert.equal(net.calls[0].signal.aborted, false);
      if (!held) {
        assert.ok(map.getSource(key));
        assert.equal(registry.getActiveKeys().has(key), true);
        assert.ok(seen.legends.includes(key), 'a drawn outlook shows its own key');
      }
      controller.deactivate(key);
      // Completed transport listeners are detached; a held transport must abort now.
      if (held) assert.equal(net.calls[0].signal.aborted, true);
      net.release();
      await pending;
      await settle();
      assert.equal(map.getSource(key), undefined);
      assert.equal(map.getLayer(key + '-fill'), undefined);
      assert.equal(map.getLayer(key + '-line'), undefined);
      assert.equal(module.getSnapshot(), null);
      assert.equal(registry.getActiveKeys().has(key), false);
      assert.equal(registry.getStatus(key), undefined);
      assert.equal(net.calls.length, 1);
      if (held) {
        assert.deepEqual(seen.sources, []);
        assert.deepEqual(seen.layers, []);
        assert.deepEqual(seen.legends, []);
      }
    });
  }
}

// ---------------------------------------------------------------------------
// BC Wildfire Service perimeters (DDM-P1-T06's cancellation pattern): the real
// controller drives the real src/layers/bcws-fires.ts. Its read checks the
// layer's edit stamps, reads the perimeters, then checks the stamps again
// (src/util/bcws-perimeter-read.ts); request 1 is the perimeters read.
// ---------------------------------------------------------------------------

const BC_BODY = JSON.stringify({
  type: 'FeatureCollection',
  features: [{
    type: 'Feature',
    properties: { OBJECTID: 217, FIRE_NUMBER: 'V10885', FIRE_YEAR: 2026, FIRE_STATUS: 'Under Control' },
    geometry: { type: 'Polygon', coordinates: [[[-121.1, 49.0], [-121.0, 49.0], [-121.0, 49.1], [-121.1, 49.1], [-121.1, 49.0]]] }
  }]
});
const isBcStamps = (url) => !new URL(url).pathname.endsWith('/query');
const bcBody = (url) => (isBcStamps(url) ? JSON.stringify({ editingInfo: { schemaLastEditDate: 1793940086179, dataLastEditDate: 1793940092833 } }) : BC_BODY);

test('BC perimeters: off while the perimeters read is held aborts it at once and draws nothing', async (t) => {
  resetSeen();
  const net = installFetch(bcBody, { holdIndexes: [1] });
  const map = fakeMap();
  t.after(() => {
    net.release();
    bcws.deactivate(map);
  });
  globalThis.cancelModules.set('bcws-fires', bcws);
  const controller = harness(map, ['bcws-fires']);
  const activation = controller.activate('bcws-fires');
  await settle();
  assert.equal(net.calls.length, 2, 'the first stamp check answered, the perimeters read is held');
  assert.equal(net.calls[1].signal.aborted, false);

  controller.deactivate('bcws-fires');
  assert.equal(net.calls[1].signal.aborted, true, 'the held read aborts at the moment of off');

  net.release();
  await activation;
  await settle();
  assert.equal(net.calls.length, 2, 'no second stamp check and no refresh follows');
  assert.deepEqual(seen.sources, []);
  assert.deepEqual(seen.layers, []);
  assert.deepEqual(seen.legends, []);
  assert.equal(registry.getActiveKeys().has('bcws-fires'), false);
});

test('BC perimeters: an answer that lands after the abort is dropped and draws nothing', async (t) => {
  resetSeen();
  const net = installFetch(bcBody, { holdIndexes: [1], ignoreAbort: true });
  const map = fakeMap();
  t.after(() => {
    net.release();
    bcws.deactivate(map);
  });
  globalThis.cancelModules.set('bcws-fires', bcws);
  const controller = harness(map, ['bcws-fires']);
  const activation = controller.activate('bcws-fires');
  await settle();
  controller.deactivate('bcws-fires');
  assert.equal(net.calls[1].signal.aborted, true);

  net.release();
  await activation;
  await settle();
  assert.deepEqual(seen.sources, []);
  assert.deepEqual(seen.layers, []);
  assert.deepEqual(seen.legends, []);
});

test('BC perimeters: a normal activation reads stamps, perimeters, stamps, then draws its source, layers and legend', async (t) => {
  resetSeen();
  const net = installFetch(bcBody, { holdIndexes: [] });
  const map = fakeMap();
  t.after(() => {
    net.release();
    bcws.deactivate(map);
  });
  globalThis.cancelModules.set('bcws-fires', bcws);
  const controller = harness(map, ['bcws-fires']);
  await controller.activate('bcws-fires');
  await settle();
  assert.deepEqual(net.calls.map((call) => (isBcStamps(call.url) ? 'stamps' : 'perimeters')), ['stamps', 'perimeters', 'stamps']);
  // The DDM-P1-T06 envelope: the view overscanned by a quarter each side, cut to British Columbia's box.
  assert.equal(new URL(net.calls[1].url).searchParams.get('geometry'), '-124,48,-118,51');
  assert.deepEqual(seen.sources, ['bcws-fires']);
  assert.deepEqual(seen.layers, ['bcws-fires-fill', 'bcws-fires-casing', 'bcws-fires-line']);
  assert.ok(seen.legends.includes('bcws-fires'));
  assert.equal(registry.getStatus('bcws-fires'), 'ready');
  assert.equal(registry.getActiveKeys().has('bcws-fires'), true);
});
