import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.includes('/src/util/') && /^\.\/[a-z-]+$/.test(specifier)) {
    return next(`${specifier}.ts`, context);
  }
  return next(specifier, context);
} });
const { pointInPolygonGeometry, representativePoint } = await import('../src/util/point-in-polygon.ts');
const { geometryBboxAcrossAntimeridian } = await import('../src/util/antimeridian.ts');

/**
 * Audit 4 finding 2: a briefing with no click read its point sources at the
 * bbox centre, which can sit outside the place (Lake Michigan for Michigan,
 * Virginia for Maryland). representativePoint must land inside the shape.
 */
const assertInside = (geometry, label) => {
  const bbox = geometryBboxAcrossAntimeridian(geometry);
  const centre = { lng: (bbox[0] + bbox[2]) / 2, lat: (bbox[1] + bbox[3]) / 2 };
  assert.equal(pointInPolygonGeometry(centre.lng, centre.lat, geometry), false, `${label}: box centre is outside`);
  const point = representativePoint(geometry, bbox);
  assert.ok(pointInPolygonGeometry(point.lng, point.lat, geometry), `${label}: ${JSON.stringify(point)} is inside`);
};

test('a crescent whose box centre is in its hollow gets a point inside it', () => {
  const arc = (radius, from, to, steps) => Array.from({ length: steps + 1 }, (_, i) => {
    const angle = ((from + ((to - from) * i) / steps) * Math.PI) / 180;
    return [-120 + radius * Math.cos(angle), 45 + radius * Math.sin(angle)];
  });
  const ring = [...arc(1, 40, 320, 28), ...arc(0.6, 320, 40, 28)];
  ring.push(ring[0]);
  assertInside({ type: 'Polygon', coordinates: [ring] }, 'crescent');
});

test('a convex shape keeps its box centre', () => {
  const square = { type: 'Polygon', coordinates: [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]] };
  assert.deepEqual(representativePoint(square, [0, 0, 2, 2]), { lng: 1, lat: 1 });
});

test('a thin polygon still gets a point inside it when its box centre misses', () => {
  const narrow = 1e-10;
  const ring = [[0, 0], [2, 0], [2, narrow], [narrow, narrow], [narrow, 2], [0, 2], [0, 0]];
  assertInside({ type: 'Polygon', coordinates: [ring] }, 'thin L-shaped polygon');
});

test('Maryland, Michigan, Florida and Hawaii from the bundled states get a point inside', () => {
  const states = JSON.parse(readFileSync(new URL('../public/data/us-states.geojson', import.meta.url), 'utf8'));
  for (const code of ['MD', 'MI', 'FL', 'HI']) {
    const feature = states.features.find((f) => f.properties?.STUSPS === code);
    assert.ok(feature, `${code} is in the bundled file`);
    assertInside(feature.geometry, code);
  }
});

test('a missing helper or absent interior leaves Hawaii unselected and shows the appropriate failure', async (t) => {
  const states = JSON.parse(readFileSync(new URL('../public/data/us-states.geojson', import.meta.url), 'utf8'));
  const hawaii = states.features.find((feature) => feature.properties?.STUSPS === 'HI');
  assert.ok(hawaii);
  const withoutInterior = {
    ...hawaii,
    geometry: { type: 'Polygon', coordinates: [[[-158, 20], [-157, 21], [-156, 22], [-158, 20]]] }
  };
  const unexpected = '() => assert.fail("No selection, framing, or briefing is possible without an interior point")';
  const stubs = {
    '../util/fetch': `export const US_STATES_SHARED_KEY = 'states';
      export const fetchSharedJsonWithBudget = async () => ({ features: [${JSON.stringify(withoutInterior)}] });`,
    '../impact/context': `export const buildBoundaryContext = ${unexpected};`,
    '../ui/impact-panel': `export const openImpactPanel = ${unexpected};
      export const openImpactPanelUnavailable = ${unexpected};
      export const isCurrentBriefingIntent = () => true;`,
    '../ui/mobile-sheet': 'export const isSheetActive = () => false; export const sheetCameraInset = () => 0; export const sheetCameraSideInset = () => 0;',
    '../ui/edge-column': 'export const edgeColumnInset = () => 0;',
    '../ui/overlay': 'export const showToast = (message) => messages.push(message); export const messages = [];',
    './place-emphasis': `export const clearEmphasis = ${unexpected};`,
    './place-selection': `export const setPlaceSelection = ${unexpected};`
  };
  let failImport = true;
  const stubUrl = (source) => `data:text/javascript,${encodeURIComponent(`import assert from 'node:assert/strict'; ${source}`)}`;
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/src/state/deep-link.ts')) {
      if (specifier === '../util/point-in-polygon' && failImport) throw new Error('point helper chunk failed');
      if (Object.hasOwn(stubs, specifier)) return { url: stubUrl(stubs[specifier]), shortCircuit: true };
      if (specifier.startsWith('.')) return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  } });
  t.after(() => hook.deregister());
  const warn = t.mock.method(console, 'warn', () => {});
  const { messages } = await import(stubUrl(stubs['../ui/overlay']));
  const { openStateBriefing } = await import('../src/state/deep-link.ts');
  const map = { fitBounds: () => assert.fail('Unexpected camera fit') };
  await openStateBriefing(map, 'HI', { fit: true, open: false });
  await openStateBriefing(map, 'HI', { fit: true });
  const expected = [
    'The State could not be selected right now. Try again in a moment.',
    'The impact briefing could not locate a point inside the state.'
  ];
  assert.deepEqual(messages, expected);
  failImport = false;
  await openStateBriefing(map, 'HI', { fit: true, open: false });
  await openStateBriefing(map, 'HI', { fit: true });
  assert.deepEqual(messages.slice(expected.length), expected);
  assert.deepEqual(warn.mock.calls.map(({ arguments: [, error] }) => error.message), [
    'point helper chunk failed',
    'point helper chunk failed',
    'No interior point in the State boundary.',
    'No interior point in the State boundary.'
  ]);
});
