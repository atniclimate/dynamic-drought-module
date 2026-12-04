/**
 * A Tribal lands check that fails ends its checking state (src/ui/locate-runtime.ts
 * checkTribal). Before the fix the check's promise had no rejection handler,
 * so a thrown check left the card reading "Checking Tribal lands near you"
 * for as long as the position stood. Drives the real createLocate with the
 * browser-facing modules stubbed: the device answers one good fix, the
 * bundled outlines name one state, and the check rejects.
 *
 * It registers no Playwright tests: it runs under `node --test`.
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test, { beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';

const stubs = {
  '/styles/locate.css': 'export {};',
  '/map/locate-marker': 'export function showLocateMarker(){ return { remove(){} }; }',
  '/util/chunk-stylesheets': 'export function requireStylesheetMark(){}',
  '/state/locate-preference': `export function readLaunchPreference(){ return 'no'; }
    export function writeLaunchPreference(){ return true; }`,
  '/config/layer-groups': `export const TRIBAL_NATIONS_GROUP = { label: 'Tribal Nations', actionDescription: 'd' };`,
  '/ui/tribal-nations-action': 'export function activateTribalNationsGroup(){}',
  '/ui/impact-panel': `export function nextBriefingIntent(){ return ++globalThis.locateTest.intent; }
    export function isCurrentBriefingIntent(intent){ return intent === globalThis.locateTest.intent; }
    export function isLatestBriefingOpen(token){ return isCurrentBriefingIntent(token); }`,
  '/ui/mobile-sheet': `export function getSheetDetent(){ return 'closed'; } export function isSheetActive(){ return true; }
    export function setSheetDetent(detent){ globalThis.locateTest.raised.push(detent); }`,
  '/ui/locate-card': `export function createLocateCard(){
      return { shown: false, show(view){ this.shown = true; globalThis.__view = view; },
        hide(){ this.shown = false; globalThis.__view = null; }, hasFocus(){ return false; }, focusTitle(){} }; }`,
  '/ui/locate-place': `export function agenciesAsked(){ return []; }
    export function checkTribalLands(){ return globalThis.locateTest.check(); }
    export async function openStateBriefingFor(_map, _place, current, beforeFrame){
      if (!globalThis.locateTest.stateAvailable || !current()) return;
      beforeFrame();
      globalThis.locateTest.afterStateFold?.();
      globalThis.locateTest.opened.push('state');
      return ++globalThis.locateTest.intent;
    }
    export async function openTribalBriefingFor(_map, _hit, _words, current, beforeFrame){
      await globalThis.locateTest.beforeTribalOpen?.();
      if (!current()) return false;
      beforeFrame();
      globalThis.locateTest.afterTribalFold?.();
      globalThis.locateTest.opened.push('tribal');
      return true;
    }
    export async function resolveStates(){ return globalThis.locateTest.outlines; }
    export function tribalLayerName(){ return 'Tribal Lands'; }
    export function tribalLayerReadings(){ return []; }
    export function tribalLayersActive(){ return true; }
    export async function tribalPlaceWords(){ return globalThis.locateTest.words; }`
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    // Only the runtime's own imports are stubbed; the modules it reaches through stay real.
    const fromRuntime = String(context.parentURL).endsWith('/ui/locate-runtime.ts');
    const stub = fromRuntime && Object.entries(stubs).find(([suffix]) => specifier.endsWith(suffix.split('/').pop()));
    if (stub) return { url: `data:text/javascript,${encodeURIComponent(stub[1])}`, shortCircuit: true };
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

const element = () => ({ setAttribute() {}, removeAttribute() {}, focus() {}, closest: () => ({}), textContent: '' });
globalThis.window = globalThis;
globalThis.isSecureContext = true;
globalThis.MutationObserver = class { observe() {} };
globalThis.document = { activeElement: null, getElementById: () => element() };
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    permissions: { query: () => globalThis.locateTest.permission() },
    geolocation: {
      watchPosition(onFix) {
        globalThis.locateTest.watch(() => onFix({ coords: { longitude: -122.6, latitude: 45.5, accuracy: 20 } }));
        return 1;
      },
      clearWatch() {}
    }
  }
});
console.warn = () => {};

const { createLocate } = await import('../src/ui/locate-runtime.ts');

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const actions = (view) => view.blocks.filter((b) => b.type === 'actions').flatMap((b) => b.items);
const oregon = { kind: 'in', state: { code: 'OR', name: 'Oregon' } };
beforeEach(() => {
  globalThis.locateTest = {
    intent: 0,
    stateAvailable: true,
    outlines: oregon,
    check: () => Promise.reject(new Error('boundary read failed')),
    words: null,
    permission: async () => ({ state: 'granted' }),
    watch: queueMicrotask,
    opened: [],
    raised: []
  };
});

test('a Tribal lands check that fails ends the checking state and says the check could not be completed', async () => {
  const status = element();
  const locate = createLocate({}, element(), status);
  locate.press();
  await settle();
  const start = actions(globalThis.__view).find((a) => a.id === 'tribal');
  assert.ok(start, 'the located card offers the Tribal lands check');
  start.run();
  assert.equal(globalThis.__view.title, 'Checking Tribal lands near you');
  await settle();
  const view = globalThis.__view;
  assert.notEqual(view.title, 'Checking Tribal lands near you', 'the card leaves the checking state');
  const line = view.lines.join(' ');
  assert.match(line, /Tribal lands not checked: the check could not be completed\./);
  assert.ok(actions(view).some((a) => a.id === 'tribal' && a.label === 'Check again'), 'the check can be run again');
  assert.match(status.textContent, /could not be completed/);
  locate.press();
});

test('Locate still cancels and removes after the phone shell goes away', async () => {
  const scenario = globalThis.locateTest;
  let inShell = false;
  let watches = 0;
  let fix;
  scenario.watch = (answer) => { watches++; fix = answer; };
  const button = { ...element(), closest: () => inShell ? {} : null };
  const status = element();
  const locate = createLocate({}, button, status);

  locate.press(scenario.intent);
  locate.locateOnLaunch(scenario.intent);
  await settle();
  assert.equal(watches, 0, 'a queued press or launch cannot start outside the shell');

  inShell = true;
  locate.press(scenario.intent);
  await settle();
  assert.equal(watches, 1);
  inShell = false;
  locate.press();
  fix();
  await settle();
  assert.equal(status.textContent, 'Locate cancelled.');
  assert.deepEqual(scenario.opened, []);

  inShell = true;
  locate.press(scenario.intent);
  await settle();
  fix();
  await settle();
  assert.deepEqual(scenario.opened, ['state']);
  inShell = false;
  locate.press();
  await settle();
  assert.equal(status.textContent, 'Your position is removed from the map.');
  assert.equal(globalThis.__view, null);
});

test('a late Locate offer and a superseded launch intent cannot act after waiting', async () => {
  const scenario = globalThis.locateTest;
  let inShell = false;
  let resolvePermission;
  scenario.permission = () => new Promise((resolve) => { resolvePermission = resolve; });
  const button = { ...element(), closest: () => inShell ? {} : null };
  const status = element();
  const locate = createLocate({}, button, status);

  locate.offer();
  assert.equal(resolvePermission, undefined, 'an offer outside the shell does not read permission');
  inShell = true;
  const launchIntent = scenario.intent++;
  locate.locateOnLaunch(launchIntent);
  assert.equal(resolvePermission, undefined, 'a stale launch intent does not read permission');

  locate.offer();
  assert.equal(typeof resolvePermission, 'function');
  inShell = false;
  resolvePermission({ state: 'granted' });
  await settle();
  assert.equal(status.textContent, '', 'a late permission result cannot announce an offer outside the shell');
});

test('a newer briefing request wins while Locate waits for a GPS fix or State outlines', async () => {
  let fix;
  let resolveOutlines;
  const scenario = globalThis.locateTest;
  scenario.watch = (answer) => { fix = answer; };
  const locate = createLocate({}, element(), element());
  locate.press();
  await settle();
  scenario.intent++;
  fix();
  await settle();
  assert.deepEqual(scenario.opened, []);
  assert.equal(globalThis.__view.fold.open, true);
  locate.press();

  scenario.watch = queueMicrotask;
  scenario.outlines = new Promise((resolve) => { resolveOutlines = resolve; });
  locate.press();
  await settle();
  scenario.intent++;
  resolveOutlines(oregon);
  await settle();
  assert.deepEqual(scenario.opened, []);
  assert.equal(globalThis.__view.fold.open, true);
  locate.press();
});

test('launch Locate raises the sheet only for its own successful State briefing', async () => {
  let moveEnd;
  const map = { isMoving: () => true, once: (_event, callback) => { moveEnd = callback; } };
  const scenario = globalThis.locateTest;
  const locate = createLocate(map, element(), element());
  scenario.stateAvailable = false;
  locate.locateOnLaunch(scenario.intent);
  await settle();
  assert.equal(moveEnd, undefined);
  assert.equal(globalThis.__view.fold.open, true);
  locate.press();

  scenario.stateAvailable = true;
  locate.locateOnLaunch(scenario.intent);
  await settle();
  assert.deepEqual(scenario.opened, ['state']);
  scenario.intent++;
  moveEnd();
  assert.deepEqual(scenario.raised, []);
  locate.press();

  locate.locateOnLaunch(scenario.intent);
  await settle();
  moveEnd();
  assert.deepEqual(scenario.raised, ['full']);
  locate.press();
});

test('a State framing failure keeps the located place available for a retry', async () => {
  const scenario = globalThis.locateTest;
  scenario.afterStateFold = () => { throw new Error('state framing failed'); };
  const status = element();
  const locate = createLocate({}, element(), status);
  locate.press();
  await settle();
  assert.equal(globalThis.__view.fold.open, true);
  assert.match(globalThis.__view.lines.join(' '), /state briefing could not be opened/);
  assert.match(status.textContent, /state briefing could not be opened/);
  scenario.afterStateFold = undefined;
  actions(globalThis.__view).find((action) => action.id === 'open-OR').run();
  await settle();
  assert.deepEqual(scenario.opened, ['state']);
  assert.equal(globalThis.__view.fold.open, false);
  locate.press();
});

test('a Tribal lands check reports its result without replacing a newer briefing', async () => {
  let nameArea;
  const scenario = globalThis.locateTest;
  const hit = { name: 'Example Area', source: 'aiannh' };
  scenario.check = async () => ({ kind: 'verdict', verdict: { kind: 'inside', hit, biaLandArea: null }, toleranceM: 0 });
  scenario.words = new Promise((resolve) => { nameArea = resolve; });
  const locate = createLocate({}, element(), element());
  locate.press();
  await settle();
  globalThis.__view.fold.toggle();
  actions(globalThis.__view).find((action) => action.id === 'tribal').run();
  await settle();
  scenario.intent++;
  nameArea({ title: hit.name, areaLabel: null, caveat: '' });
  await settle();
  assert.match(globalThis.__view.title, /You are within Example Area/);
  assert.deepEqual(scenario.opened, ['state']);
  assert.equal(globalThis.__view.fold.open, true);
  locate.press();
});

test('a failed automatic Tribal briefing restores the card and keeps the boundary finding', async () => {
  const scenario = globalThis.locateTest;
  const hit = { name: 'Example Area', source: 'aiannh' };
  scenario.stateAvailable = false;
  scenario.check = async () => ({ kind: 'verdict', verdict: { kind: 'inside', hit, biaLandArea: null }, toleranceM: 0 });
  scenario.words = { title: hit.name, areaLabel: null, caveat: '' };
  scenario.afterTribalFold = () => { throw new Error('briefing framing failed'); };
  const status = element();
  const locate = createLocate({}, element(), status);
  locate.press();
  await settle();
  actions(globalThis.__view).find((action) => action.id === 'tribal').run();
  await settle();
  assert.match(globalThis.__view.title, /You are within Example Area/);
  assert.equal(globalThis.__view.fold.open, true);
  assert.match(globalThis.__view.lines.join(' '), /briefing could not be opened/);
  assert.match(status.textContent, /briefing could not be opened/);
  scenario.afterTribalFold = undefined;
  actions(globalThis.__view).find((action) => action.id === 'area').run();
  await settle();
  assert.deepEqual(scenario.opened, ['tribal']);
  assert.doesNotMatch(globalThis.__view.lines.join(' '), /briefing could not be opened/);
  locate.press();
});

test('a delayed Tribal briefing failure is reported only for the current request', async () => {
  const scenario = globalThis.locateTest;
  const hit = { name: 'Example Area', source: 'aiannh' };
  scenario.stateAvailable = false;
  scenario.check = async () => ({ kind: 'verdict', verdict: { kind: 'near', hits: [hit] }, toleranceM: 0 });
  scenario.words = { title: hit.name, areaLabel: null, caveat: '' };
  let reject;
  scenario.beforeTribalOpen = () => new Promise((_resolve, fail) => { reject = fail; });
  const status = element();
  const locate = createLocate({}, element(), status);
  locate.press();
  await settle();
  actions(globalThis.__view).find((action) => action.id === 'tribal').run();
  await settle();
  const openArea = () => actions(globalThis.__view).find((action) => action.id === 'area').run();
  openArea();
  await settle();
  const previousStatus = status.textContent;
  scenario.intent++;
  reject(new Error('briefing helper import failed'));
  await settle();
  assert.equal(status.textContent, previousStatus);
  assert.doesNotMatch(globalThis.__view.lines.join(' '), /briefing could not be opened/);

  openArea();
  await settle();
  reject(new Error('briefing helper import failed'));
  await settle();
  assert.deepEqual(scenario.opened, []);
  assert.equal(globalThis.__view.fold.open, true);
  assert.match(globalThis.__view.lines.join(' '), /briefing could not be opened/);
  assert.match(status.textContent, /briefing could not be opened/);
  locate.press();
});
