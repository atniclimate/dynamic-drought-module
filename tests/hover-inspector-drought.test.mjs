import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// hover-inspector.ts imports `../config/palette` extensionless.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier) && context.parentURL?.endsWith('.ts')) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  }
});

/**
 * Audit 7 finding 1: the hover readout named the drought category only from the
 * USDM frame fills, so the default view (NADM) read nothing. Drives the shipped
 * initHoverInspector with a fake map and a one-element fake DOM.
 */
const el = { hidden: true, innerHTML: '' };
globalThis.document = { getElementById: (id) => (id === 'hover-inspector' ? el : null) };
globalThis.window = { requestAnimationFrame: (fn) => fn() };
const { initHoverInspector } = await import(new URL('../src/ui/hover-inspector.ts', import.meta.url).href);

function hoverOn(layers) {
  let move;
  initHoverInspector({
    on: (_event, fn) => (move = fn),
    getCanvas: () => ({ addEventListener() {} }),
    getLayer: (id) => (id in layers ? {} : undefined),
    queryRenderedFeatures: (_box, opts) => layers[opts.layers[0]] ?? []
  });
  return (x = 10) => move({ point: { x, y: 10 } });
}

function readoutText() {
  return el.hidden ? '' : el.innerHTML.replace(/<[^>]+>/g, '|');
}

function hoverText(layers) {
  hoverOn(layers)();
  return readoutText();
}

test('the default NADM fill names the drought category under the cursor', () => {
  const text = hoverText({ 'nadm-drought-fill': [{ properties: { DROUGHTCAT: 'D1' } }, { properties: { DROUGHTCAT: 'D3' } }] });
  assert.match(text, /Drought\|D3 Extreme drought/, 'the highest category in the box, as the popup picks it');
});

test('NADM wins over USDM when both answer; USDM alone still reads', () => {
  const both = hoverText({
    'nadm-drought-fill': [{ properties: { DROUGHTCAT: 'D0' } }],
    'usdm-frame-a-fill': [{ properties: { DM: 2 } }]
  });
  assert.match(both, /D0 Abnormally dry/);
  assert.doesNotMatch(both, /D2/);
  assert.match(hoverText({ 'usdm-frame-a-fill': [{ properties: { DM: 2 } }] }), /D2 /);
});

test('the Canadian Drought Monitor surface names its class code; a blank USDM DM reads nothing', () => {
  const cdm = hoverText({ 'cdm-drought-fill': [{ properties: { dm: 1 } }, { properties: { dm: 3 } }, { properties: { dm: 9 } }] });
  assert.match(cdm, /Drought\|D3/);
  assert.doesNotMatch(hoverText({ 'usdm-frame-a-fill': [{ properties: { DM: '' } }] }), /Drought/);
});

test('Tribal hover retries a transient roster failure and redraws the current hit', async (t) => {
  await import('../src/impact/context.ts');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'warn', () => {});
  let finishRetry;
  const retry = new Promise((resolve) => { finishRetry = resolve; });
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.match(url, /\/data\/tribal-roster\.json$/);
    requests += 1;
    if (requests === 1) throw new Error('Temporary failure');
    return retry;
  });
  const move = hoverOn({ 'bia-reservations-fill': [{ properties: { LARNAME: 'Warm Springs' } }] });

  move();
  await new Promise(setImmediate);
  assert.equal(requests, 1);
  assert.match(readoutText(), /Tribal land\|Warm Springs/);
  move(11);
  move(12);
  await new Promise(setImmediate);
  assert.equal(requests, 1, 'pointer moves during the cooldown do not retry');

  now += 10_000;
  move(13);
  await new Promise(setImmediate);
  move(14);
  move(15);
  await new Promise(setImmediate);
  assert.equal(requests, 2, 'the new pointer positions share the in-flight retry');

  const fullName = 'Confederated Tribes of the Warm Springs Reservation of Oregon';
  finishRetry(Response.json({
    areas: [{ larName: 'Warm Springs', displayName: fullName, provenance: 'safe-match' }]
  }));
  await new Promise(setImmediate);
  assert.ok(readoutText().includes(`Tribal land|${fullName}`));
});
