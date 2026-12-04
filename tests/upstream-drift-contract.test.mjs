import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './pure-lane-inventory.test.mjs';
import {
  ARCGIS_FIELD_PROBES,
  DRIFT_TIERS,
  EXPECTED_WORKER_REVISION,
  OUT_FIELDS_SENDERS_COVERED_ELSEWHERE,
  RETIRED_ALERT_PRODUCTS,
  buildFieldProbeEntries,
  buildProductProbeEntry,
  check,
  checkFieldSchema,
  checkProductNames,
  classifyDriftResults,
  extractOutFields,
  extractUrls,
  missingFields,
  readWorkerRevision,
  soilDriftInputState,
  sourceTierForKey,
} from '../scripts/check-upstream-drift.mjs';

test('extracts single- and double-quoted endpoints with explicit tiers', () => {
  const entries = extractUrls(`
    workerProxy: 'https://worker.example.test',
    usgsVegdriWeeklyWms: "https://candidate.example.test/wms",
    cdmDroughtAreasZipRoot:
      'https://build.example.test/archive',
  `);

  assert.deepEqual(entries, [
    {
      key: 'workerProxy',
      url: 'https://worker.example.test',
      tier: DRIFT_TIERS.RUNTIME,
    },
    {
      key: 'usgsVegdriWeeklyWms',
      url: 'https://candidate.example.test/wms',
      tier: DRIFT_TIERS.CANDIDATE,
    },
    {
      key: 'cdmDroughtAreasZipRoot',
      url: 'https://build.example.test/archive',
      tier: DRIFT_TIERS.BUILD,
    },
  ]);
});

test('defaults new source keys to runtime protection', () => {
  assert.equal(sourceTierForKey('newlyAddedEndpoint'), DRIFT_TIERS.RUNTIME);
});

test('readWorkerRevision returns the exact WORKER_REVISION constant in the Worker source', async () => {
  const source = await readFile(
    new URL('../workers/proxy/src/index.ts', import.meta.url),
    'utf8',
  );
  const revision = readWorkerRevision(source);
  // Confirm the returned value is really present as a WORKER_REVISION
  // assignment in source, not merely the first string the regex touched.
  assert.match(
    source,
    new RegExp(`const\\s+WORKER_REVISION\\s*=\\s*["']${revision}["']`),
  );
});

test('readWorkerRevision returns a date-prefixed string', async () => {
  const source = await readFile(
    new URL('../workers/proxy/src/index.ts', import.meta.url),
    'utf8',
  );
  const revision = readWorkerRevision(source);
  assert.match(
    revision,
    /^\d{4}-\d{2}-\d{2}-/,
    `expected a YYYY-MM-DD-prefixed revision, got ${JSON.stringify(revision)}`,
  );
});

test('readWorkerRevision throws when the constant is removed from source', () => {
  const withoutConstant = `
    const USER_AGENT = "DDM-Proxy/0.1.0 (+https://example.test)";
    const UPSTREAM_TIMEOUT_MS = 12_000;
  `;
  assert.throws(
    () => readWorkerRevision(withoutConstant),
    /WORKER_REVISION constant not found/,
  );
});

test('readWorkerRevision throws on an empty source file', () => {
  assert.throws(
    () => readWorkerRevision(''),
    /WORKER_REVISION constant not found/,
  );
});

test('readWorkerRevision throws on an ambiguous, repeated constant', () => {
  const doubled = `
    const WORKER_REVISION = "2026-01-01-a";
    const WORKER_REVISION = "2026-01-02-b";
  `;
  assert.throws(
    () => readWorkerRevision(doubled),
    /matched 2 times/,
  );
});

test('EXPECTED_WORKER_REVISION is truly wired to readWorkerRevision(), not a hardcoded literal', async () => {
  // Reverting the EXPECTED_WORKER_REVISION assignment in
  // check-upstream-drift.mjs back to a hand-pinned string literal would
  // leave every readWorkerRevision() test above green while silently
  // reintroducing the exact live-vs-live tautology this slice removes.
  // Assert the constant equals a fresh, independent extraction from the
  // Worker source read directly from disk here, so that regression fails
  // loudly instead of passing unnoticed.
  const source = await readFile(
    new URL('../workers/proxy/src/index.ts', import.meta.url),
    'utf8',
  );
  assert.equal(EXPECTED_WORKER_REVISION, readWorkerRevision(source));
});

// The Worker source as last revised: sha256 of workers/proxy/src/index.ts
// with CRLF read as LF. Two behaviour changes once shipped under one
// revision string, so /healthz could not tell those Workers apart.
// shortcut: any edit (comments too) needs a re-pin; an editor could re-pin the hash alone, so review that the revision moved with it.
const WORKER_SOURCE_PIN = {
  revision: '2026-12-04-proxy-reliability-v9',
  sha256: '65136abb05e6f7effae5f2e9c76407db39458f70a7aab87a881ada378f5ad08a',
};

test('an edit to the Worker source changes WORKER_REVISION in the same commit', async () => {
  const source = (await readFile(new URL('../workers/proxy/src/index.ts', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  const current = { revision: readWorkerRevision(source), sha256: createHash('sha256').update(source).digest('hex') };
  assert.deepEqual(
    current,
    WORKER_SOURCE_PIN,
    current.revision === WORKER_SOURCE_PIN.revision
      ? 'workers/proxy/src/index.ts changed under the same WORKER_REVISION: give it a new revision, then pin both values here'
      : 'WORKER_REVISION moved: pin the new revision and the source hash here',
  );
});

test('recognizes only complete, bound soil drift inputs', () => {
  const normalize = (value) => value.replaceAll('\\', '/');
  const stateFor = (paths) =>
    soilDriftInputState('/repo', (value) => paths.has(normalize(value)));
  const committedRoot =
    '/repo/scripts/landscape/intermediates/soil/FY2025/';
  const overflowRoot =
    '/repo/scripts/.cache/soil/intermediates-overflow/FY2025/';
  const dataNames = [
    'histogram-l3.json',
    'histogram-l4.json',
    'sda-rows.json',
  ];

  assert.equal(stateFor(new Set()), 'missing');
  assert.equal(
    stateFor(new Set(dataNames.map((name) => committedRoot + name))),
    'committed',
  );
  assert.equal(
    stateFor(
      new Set([
        ...dataNames.map((name) => overflowRoot + name),
        overflowRoot + 'INPUT-BINDING.json',
      ]),
    ),
    'overflow',
  );
  assert.equal(
    stateFor(new Set(dataNames.map((name) => overflowRoot + name))),
    'missing',
  );
});

test('candidate failures are warnings while runtime and build failures block', () => {
  const classified = classifyDriftResults([
    { key: 'workerProxy', tier: DRIFT_TIERS.RUNTIME, ok: false },
    { key: 'landscapeSoilVintage', tier: DRIFT_TIERS.BUILD, ok: false },
    { key: 'usgsQuickdriWeeklyWms', tier: DRIFT_TIERS.CANDIDATE, ok: false },
    {
      key: 'landscapeNlcdPinnedTime',
      tier: DRIFT_TIERS.BUILD,
      ok: true,
      warning: 'new vintage',
    },
    {
      key: 'landscapeSoilVintage',
      tier: DRIFT_TIERS.BUILD,
      ok: true,
      skipped: true,
      warning: 'bound inputs absent',
    },
  ]);

  assert.deepEqual(classified.runtimeFailures.map(({ key }) => key), [
    'workerProxy',
  ]);
  assert.deepEqual(classified.buildFailures.map(({ key }) => key), [
    'landscapeSoilVintage',
  ]);
  assert.deepEqual(classified.candidateFailures.map(({ key }) => key), [
    'usgsQuickdriWeeklyWms',
  ]);
  assert.deepEqual(classified.blockingFailures.map(({ key }) => key), [
    'workerProxy',
    'landscapeSoilVintage',
  ]);
  assert.deepEqual(classified.warnings.map(({ key }) => key), [
    'landscapeNlcdPinnedTime',
  ]);
  assert.deepEqual(classified.skipped.map(({ key }) => key), [
    'landscapeSoilVintage',
  ]);
});

test('the Wildfire 3D ground\'s NOAA STAR land-cover template, kept out of the catalog chunk, is still extracted and probed at the runtime tier', async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
  const entries = extractUrls(await read('../src/config/dryness-ground.ts'));
  assert.deepEqual(entries.map(({ key, tier }) => ({ key, tier })),
    [{ key: 'starLandCoverTileTemplate', tier: DRIFT_TIERS.RUNTIME }]);
  // The probe substitutes {z}, {x} and {y}; nothing else is templated.
  assert.equal(entries[0].url,
    'https://www.star.nesdis.noaa.gov/smcd/emb/vci/VH/image_mapTile.php?type=ancillary//IGBPlandtype&Z={z}&X={x}&Y={y}');
  // The monitor reads that file with the catalog, and the catalog does not carry the key a second time.
  assert.match(await read('../scripts/check-upstream-drift.mjs'), /readFile\(DRYNESS_GROUND_URLS_PATH, 'utf8'\)/);
  assert.ok(!extractUrls(await read('../src/config/urls.ts')).some(({ key }) => key === 'starLandCoverTileTemplate'));
});

test('the live fuel moisture list, kept out of the catalog chunk, is the one address of its file that is extracted and probed', async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
  const entries = extractUrls(await read('../src/config/live-fuel-moisture.ts'));
  // The reading links in that file (the publisher's viewer, the paper, the terms) are not data endpoints and are not probed.
  assert.deepEqual(entries.map(({ key, tier, url }) => ({ key, tier, url })),
    [{ key: 'lfmcManifest', tier: DRIFT_TIERS.RUNTIME, url: 'https://valpamp.github.io/eosial-lfmc-data/manifest.json' }]);
  assert.match(await read('../scripts/check-upstream-drift.mjs'), /readFile\(LIVE_FUEL_MOISTURE_URLS_PATH, 'utf8'\)/);
  assert.ok(!extractUrls(await read('../src/config/urls.ts')).some(({ key }) => key === 'lfmcManifest'));
});

test('the current URL registry keeps representative lifecycle tiers distinct', async () => {
  const source = await readFile(
    new URL('../src/config/urls.ts', import.meta.url),
    'utf8',
  );
  const entries = extractUrls(source);
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));

  assert.equal(byKey.get('workerProxy')?.tier, DRIFT_TIERS.RUNTIME);
  assert.equal(byKey.get('nifcFires')?.tier, DRIFT_TIERS.RUNTIME);
  assert.equal(
    byKey.get('cdmDroughtAreasZipRoot')?.tier,
    DRIFT_TIERS.BUILD,
  );
  assert.equal(
    byKey.get('usgsVegdriWeeklyWms')?.tier,
    DRIFT_TIERS.CANDIDATE,
  );
  assert.equal(new Set(entries.map(({ key }) => key)).size, entries.length);
});

test('extractOutFields reads literal lists, joined arrays, named string constants, and imported names', () => {
  const source = `
    import { NIFC_OUT_FIELDS } from '../config/wildfire-presentation';
    const PLANTS_OUT_FIELDS = 'Plant_Name,Total_MW';
    const LOCAL_FIELDS = ['DM', 'MapDate'] as const;
    params.set('a', '1');
    const q = new URLSearchParams({ where: '1=1', outFields: 'LARID,LARNAME', f: 'geojson' });
    const r = new URLSearchParams({ outFields: NIFC_OUT_FIELDS.join(','), f: 'geojson' });
    const s = new URLSearchParams({ outFields: PLANTS_OUT_FIELDS });
    const t = new URLSearchParams({ outFields: LOCAL_FIELDS.join(',') });
    const u = new URLSearchParams({ outFields: '*' });
    const v = new URLSearchParams({ outFields: \`\${codeField},name,areasqkm,states\` });
    const outFields = isLevel4
      ? 'US_L4CODE,US_L4NAME,US_L3CODE,US_L3NAME'
      : 'US_L3CODE,US_L3NAME';
    const w = new URLSearchParams({ where, outFields, f: 'geojson' });
    const outFields =
      layer === 7
        ? 'A,B'
        : 'C';
  `;
  const found = extractOutFields(source);
  assert.deepEqual(found.map((f) => f.fields), [
    ['LARID', 'LARNAME'],
    null,
    ['Plant_Name', 'Total_MW'],
    ['DM', 'MapDate'],
    ['name', 'areasqkm', 'states'],
    ['US_L4CODE', 'US_L4NAME', 'US_L3CODE', 'US_L3NAME'],
    ['US_L3CODE', 'US_L3NAME'],
    ['A', 'B'],
    ['C'],
  ]);
  assert.deepEqual(found.map((f) => f.via), [
    'literal', 'NIFC_OUT_FIELDS', 'PLANTS_OUT_FIELDS', 'LOCAL_FIELDS', 'template', 'ternary:isLevel4', 'ternary:!(isLevel4)', 'ternary:layer === 7', 'ternary:!(layer === 7)',
  ]);
  assert.deepEqual(found[7].fields, ['A', 'B']);
  assert.deepEqual(found[8].fields, ['C']);
  assert.equal(extractOutFields('interface Q { outFields: string }\nfunction f(outFields: string) {}').length, 0);
  assert.equal(found[1].importedFrom, '../config/wildfire-presentation');
  assert.equal(found[0].importedFrom, null);
  assert.deepEqual(found[4].dynamic, ['codeField']);
  assert.deepEqual(found[0].dynamic, []);
});

test('missingFields matches names exactly and reports case-only near misses separately', () => {
  const pjson = { fields: [{ name: 'LARID' }, { name: 'LarName' }, { name: 'GISACRES' }] };
  assert.deepEqual(missingFields(['LARID', 'LARNAME', 'REGION'], pjson), {
    missing: ['LARNAME', 'REGION'],
    caseOnly: ['LARNAME'],
  });
  assert.deepEqual(missingFields(['LARID'], {}), { missing: ['LARID'], caseOnly: [] });
});

test('checkFieldSchema turns a pjson body into a tripwire miss or a present note', () => {
  const body = JSON.stringify({ fields: [{ name: 'DM' }, { name: 'MapDate' }] });
  assert.deepEqual(checkFieldSchema(['DM', 'MapDate'], body), { miss: null, note: '2/2 requested fields present' });
  assert.match(checkFieldSchema(['DM', 'mapdate'], body).miss, /missing fields: mapdate \(case-only: mapdate\)/);
  assert.match(checkFieldSchema(['DM'], '{"error":{"code":400,"message":"Invalid URL"}}').miss, /ArcGIS error 400/);
  assert.match(checkFieldSchema(['DM'], '<html>').miss, /not JSON/);
  assert.match(checkFieldSchema(['DM'], '{"name":"x"}').miss, /no fields array/);
});

test('the WWA product probe checks every product a mode names against the renderer, and a renamed one fails the run', async () => {
  const urls = await readFile(new URL('../src/config/urls.ts', import.meta.url), 'utf8');
  const entry = await buildProductProbeEntry(extractUrls(urls));
  assert.equal(entry.key, 'products:nwsWwaMapServer');
  assert.match(entry.url, /\/WWA\/watch_warn_adv\/MapServer\/1\?f=json$/);
  assert.equal(entry.tier, DRIFT_TIERS.RUNTIME);
  const { HAZARD_CLUSTERS } = await import('../src/config/clusters.ts');
  const named = new Set(Object.values(HAZARD_CLUSTERS).flatMap((def) => def.alerts?.events ?? []));
  assert.deepEqual(new Set([...entry.productsExpected, ...RETIRED_ALERT_PRODUCTS]), named);
  const renderer = (names) => JSON.stringify({ drawingInfo: { renderer: { uniqueValueInfos: names.map((value) => ({ value, label: value })) } } });
  const all = entry.productsExpected.length;
  assert.deepEqual(checkProductNames(entry.productsExpected, renderer(entry.productsExpected)), { miss: null, note: `${all}/${all} requested products in the renderer` });
  assert.match(checkProductNames(['Flood Warning', 'High Wind Watch'], renderer(['Flood Warning'])).miss, /products not in the renderer: High Wind Watch$/);
  assert.match(checkProductNames(['Flood Warning'], '{"error":{"code":400,"message":"Invalid URL"}}').miss, /ArcGIS error 400/);
  assert.match(checkProductNames(['Flood Warning'], '<html>').miss, /not JSON/);
  assert.match(checkProductNames(['Flood Warning'], '{"fields":[]}').miss, /no renderer value list/);
  await assert.rejects(buildProductProbeEntry([]), /disarmed/);
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(renderer(entry.productsExpected.slice(1)), { status: 200, headers: { 'content-type': 'application/json' } });
    const result = await check(entry);
    assert.equal(result.ok, false);
    assert.match(result.detail, new RegExp(`TRIPWIRE: products not in the renderer: ${entry.productsExpected[0]}`));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the bounded NLCD coverage probe rejects HTTP 200 OGC exceptions and requires TIFF bytes', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [body, type, expected] of [
      ['<ows:ExceptionReport><ows:ExceptionText>Could not understand version:1.0.0</ows:ExceptionText></ows:ExceptionReport>', 'application/xml', false],
      ['<ows:ExceptionReport/>', 'image/tiff', false],
      ['II*\0fixture', 'image/tiff; application=geotiff', true],
      ['MM\0+fixture', 'application/octet-stream', true],
    ]) {
      globalThis.fetch = async () => new Response(body, { status: 200, headers: { 'content-type': type } });
      const result = await check({ key: 'landscapeNlcdPinnedTime', url: 'https://coverage.example.test/wcs' });
      assert.equal(result.ok, expected, type);
      assert.equal(result.tier, DRIFT_TIERS.BUILD);
      if (!expected) assert.match(result.detail, /TRIPWIRE:.*did not return TIFF bytes/);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('every ArcGIS field probe names a runtime URLS key, an existing module, and resolves its field list', async () => {
  const urls = await readFile(new URL('../src/config/urls.ts', import.meta.url), 'utf8');
  const urlEntries = extractUrls(urls);
  const keys = new Set(urlEntries.map((e) => e.key));
  for (const probe of ARCGIS_FIELD_PROBES) {
    assert.ok(keys.has(probe.key), `${probe.key} is not in URLS`);
    assert.equal(sourceTierForKey(probe.key), DRIFT_TIERS.RUNTIME, `${probe.key} is not a runtime source`);
    assert.ok(existsSync(new URL(`../${probe.file}`, import.meta.url)), `${probe.file} missing`);
    assert.match(probe.layer, /^(\/\d+)?$/);
  }
  const entries = await buildFieldProbeEntries(urlEntries);
  assert.equal(entries.length, ARCGIS_FIELD_PROBES.length);
  for (const entry of entries) {
    assert.match(entry.key, /^fields:/);
    assert.match(entry.url, /\?f=pjson$/);
    assert.equal(entry.tier, DRIFT_TIERS.RUNTIME);
    assert.ok(entry.fieldsExpected.length >= 2, `${entry.key} resolved ${entry.fieldsExpected.length} fields`);
    assert.ok(!entry.fieldsExpected.includes('*'));
  }
  const nifc = entries.find((e) => e.key === 'fields:nifcFires');
  assert.ok(nifc.fieldsExpected.includes('attr_IncidentSize'));
  assert.ok(!nifc.fieldsExpected.includes('attr_DailyAcres'));
  assert.equal(new Set(entries.map((e) => e.key)).size, entries.length);
  const level4 = entries.find((e) => e.key === 'fields:epaEcoregionsMapServer/7');
  const level3 = entries.find((e) => e.key === 'fields:epaEcoregionsMapServer/11');
  assert.ok(level4.fieldsExpected.includes('US_L4CODE'));
  assert.deepEqual(level3.fieldsExpected, ['US_L3CODE', 'US_L3NAME']);
  assert.deepEqual(level4.fieldsExpected, ['US_L4CODE', 'US_L4NAME', 'US_L3CODE', 'US_L3NAME']);
  const wbd = entries.find((e) => e.key === 'fields:wbdMapServer/1');
  assert.deepEqual(wbd.fieldsExpected, ['name', 'areasqkm', 'states']);
  assert.deepEqual(wbd.fieldsDynamic, ['codeField']);
  assert.deepEqual(nifc.fieldsDynamic, []);
});

test('extractOutFields keeps an unresolvable identifier as unresolved instead of dropping it', () => {
  const found = extractOutFields("const q = new URLSearchParams({ outFields: MYSTERY_FIELDS, f: 'json' });");
  assert.equal(found.length, 1);
  assert.equal(found[0].unresolved, true);
  assert.equal(found[0].fields, null);
  assert.equal(found[0].via, 'MYSTERY_FIELDS');
});

test('the agency fields used by place readings are covered by the existing layer probes', async () => {
  const urls = await readFile(new URL('../src/config/urls.ts', import.meta.url), 'utf8');
  const source = await readFile(new URL('../src/state/place-readings.ts', import.meta.url), 'utf8');
  const probes = new Map((await buildFieldProbeEntries(extractUrls(urls)))
    .map(({ key, fieldsExpected }) => [key, fieldsExpected]));
  const senders = extractOutFields(stripComments(source));
  assert.deepEqual(senders.map(({ via }) => via), ['codeField', 'literal', 'literal', 'NIFC_FIRE_FIELDS']);
  const ecoregion = /return level === 'IV' \? '([^']+)' : '([^']+)'/.exec(source);
  assert.ok(ecoregion, 'identify the layer IV and III code fields used by ecoregionCodeField');
  const nifcSort = /orderByFields: '([^' ]+) ASC'/.exec(source);
  assert.ok(nifcSort, 'identify the NIFC paging sort field');
  for (const [key, fields] of [
    ['epaEcoregionsMapServer/7', [ecoregion[1]]],
    ['epaEcoregionsMapServer/11', [ecoregion[2]]],
    ['biaLarFeatureServer', senders[1].fields],
    ['censusAiannhMapServer/47', senders[2].fields],
    ['nifcFires', [...senders[3].fields, nifcSort[1]]],
  ]) {
    assert.deepEqual(fields.filter((field) => !probes.get(`fields:${key}`)?.includes(field)), [], key);
  }
});

test('buildFieldProbeEntries throws on an unresolvable list instead of skipping it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ddm-drift-'));
  const first = ARCGIS_FIELD_PROBES[0];
  await mkdir(join(root, first.file, '..'), { recursive: true });
  await writeFile(join(root, first.file), "const p = new URLSearchParams({ outFields: MYSTERY_FIELDS });\n");
  const urlEntries = ARCGIS_FIELD_PROBES.map((p) => ({ key: p.key, url: `https://example.test/${p.key}`, tier: DRIFT_TIERS.RUNTIME }));
  await assert.rejects(() => buildFieldProbeEntries(urlEntries, root), /neither a local constant nor an import/);
  await rm(root, { recursive: true, force: true });
});

// Pinned, alphabetically sorted (DDM-P15-T08). An added or removed outFields
// sender must name itself here, so the walk below fails on the exact file
// rather than a floor number a coincidental new sender could satisfy
// quietly. Derived 2026-09-12 by running the stripped walk once: 21 files,
// the same 21 the raw-text grep found, none of them comment-only.
const OUT_FIELDS_SENDERS = [
  'src/config/place-catalog.ts',
  'src/config/station-registry.ts',
  'src/config/urls.ts',
  'src/impact/sources.ts',
  'src/impact/water-supply.ts',
  'src/layers/aiannh.ts',
  'src/layers/bc-drought.ts',
  'src/layers/bia-reservations.ts',
  'src/layers/cpc-seasonal-read.ts',
  'src/layers/drought.ts',
  'src/layers/heatrisk.ts',
  'src/layers/hms-smoke.ts',
  'src/layers/nifc-fires.ts',
  'src/layers/nws-alerts.ts',
  'src/layers/power-3d.ts',
  'src/layers/public-lands.ts',
  'src/layers/spc-fire-weather.ts',
  'src/layers/tribal-streets.ts',
  'src/layers/tropical-read.ts',
  'src/layers/usdm.ts',
  'src/map/satellite.ts',
  'src/state/display-snapshot.ts',
  'src/state/place-readings.ts',
  'src/state/watershed-geometry.ts',
  'src/ui/heatrisk-sequence.ts',
  'src/ui/island/place-studio.tsx',
  'src/ui/search-controller.ts',
  'src/util/bcws-perimeter-read.ts',
];

test('every src file that sends outFields is probed or explicitly accounted for', async () => {
  const root = new URL('../', import.meta.url);
  const probed = new Set(ARCGIS_FIELD_PROBES.map((p) => p.file));
  const accounted = new Set([...probed, ...Object.keys(OUT_FIELDS_SENDERS_COVERED_ELSEWHERE)]);
  const senders = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (
        /\.(ts|tsx)$/.test(entry.name) &&
        /\boutFields\b/.test(stripComments(await readFile(path, 'utf8')))
      ) {
        senders.push(relative(fileURLToPath(root), path).replaceAll('\\', '/'));
      }
    }
  }
  await walk(fileURLToPath(new URL('src/', root)));
  senders.sort();
  assert.deepEqual(
    senders,
    OUT_FIELDS_SENDERS,
    'the outFields sender set moved; name the added or removed file in OUT_FIELDS_SENDERS'
  );
  const missing = senders.filter((file) => !accounted.has(file));
  assert.deepEqual(missing, [], 'outFields senders with neither a probe row nor a recorded reason');
  for (const file of Object.keys(OUT_FIELDS_SENDERS_COVERED_ELSEWHERE)) {
    assert.ok(senders.includes(file), `${file} is listed as covered elsewhere but no longer sends outFields`);
  }
});
