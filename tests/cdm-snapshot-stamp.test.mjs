/**
 * The Canadian Drought Monitor is a committed monthly snapshot
 * (public/data/cdm-drought-areas.json, rebuilt only by `npm run build:cdm`),
 * not a live feed. The look of 2026-11-05 read "Current Conditions · now"
 * over "Month June 2026" in September with nothing saying the month was a
 * bundled file. The time statement must name the snapshot in the words the
 * layer's own source line already uses. Drives the shipped `activate` with
 * a fake map and the committed artifact. Browser-free.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Unzip, UnzipInflate, unzipSync, zipSync } from 'fflate';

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

const artifact = readFileSync(new URL('../public/data/cdm-drought-areas.json', import.meta.url), 'utf8');
globalThis.fetch = async () => new Response(artifact, { status: 200 });
// No legend panel and no time-bar host: the legend and the bar render nothing.
globalThis.document = { getElementById: () => null };

const { activate } = await import('../src/layers/cdm-drought.ts');
const { getTimeBarSpec, stampProduct } = await import('../src/ui/time-bar.ts');
const { LAYER_DEFS } = await import('../src/config/layers.ts');

function fakeMap() {
  const sources = new Set();
  const layers = new Set();
  return {
    getSource: (id) => (sources.has(id) ? {} : undefined),
    getLayer: (id) => (layers.has(id) ? {} : undefined),
    addSource: (id) => sources.add(id),
    addLayer: (layer) => layers.add(layer.id)
  };
}

test('the time statement names the committed monthly snapshot beside its month', async () => {
  await activate(fakeMap());
  const spec = getTimeBarSpec();
  assert.ok(spec, 'the layer installed a time statement');
  const snapshotWords = LAYER_DEFS.find((d) => d.key === 'cdm-drought').source.split(' · ').pop();
  assert.equal(snapshotWords, 'committed monthly snapshot');
  const month = JSON.parse(artifact).month;
  const [year, monthNumber] = month.split('-').map(Number);
  const monthName = new Date(Date.UTC(year, monthNumber - 1, 1)).toLocaleString('en-CA', {
    month: 'long',
    timeZone: 'UTC'
  });
  assert.match(spec.stamp.headline, new RegExp(`${monthName} ${year}`));
  assert.match(spec.stamp.headline, new RegExp(snapshotWords));
  // The Key's head names the product by the stamp's first part.
  assert.equal(stampProduct(spec.stamp), 'Canadian Drought Monitor');
});

test('the builder refuses an archive whose classes do not nest, so a dropped member never reads as no drought', () => {
  // Exercise the builder's class check without running its download or artifact writer.
  const source = readFileSync(new URL('../scripts/build-cdm-snapshot.mjs', import.meta.url), 'utf8');
  const body = source.match(/function assertClassesNest\(present\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(body, 'the builder keeps its class check in assertClassesNest');
  const check = new Function(`${body}; return assertClassesNest;`)();
  const archive = (...classes) => new Map(classes.map((c) => [c, {}]));
  assert.throws(() => check(archive()), /no D0/);
  assert.throws(() => check(archive('D1', 'D2')), /no D0/);
  assert.throws(() => check(archive('D0', 'D2', 'D3')), /D2 without D1/);
  assert.throws(() => check(archive('D0', 'D1', 'D2', 'D4')), /D4 without D3/);
  for (const ok of [['D0'], ['D0', 'D1'], ['D0', 'D1', 'D2', 'D3', 'D4']]) check(archive(...ok));
});

test('the builder bounds individual and cumulative ZIP expansion', () => {
  const source = readFileSync(new URL('../scripts/build-cdm-snapshot.mjs', import.meta.url), 'utf8');
  const body = source.match(/function expandArchive\(bytes, maxBytes = MAX_EXPANDED_BYTES\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(body, 'the builder keeps its ZIP size checks in expandArchive');
  const loadExpand = new Function('Unzip', 'UnzipInflate', 'unzipSync', `${body}; return expandArchive;`);
  const expand = loadExpand(Unzip, UnzipInflate, unzipSync);
  const readme = Buffer.from('Source notes\n'.repeat(8));
  const archive = zipSync({ 'readme.txt': readme, 'license.txt': [readme, { level: 0 }] });
  const expanded = expand(archive, 2 * readme.length);
  assert.equal(expanded.expandedBytes, 2 * readme.length);
  assert.deepEqual([...expanded.members.entries()], [
    ['readme.txt', readme],
    ['license.txt', readme]
  ]);
  assert.throws(() => expand(archive, readme.length - 1), /byte ceiling/);
  assert.throws(() => expand(archive, 2 * readme.length - 1), /byte ceiling/);

  const expandWithSizeMismatch = loadExpand(Unzip, UnzipInflate, (bytes, { filter }) =>
    unzipSync(bytes, { filter: (entry) => filter({ ...entry, originalSize: entry.originalSize - 1 }) })
  );
  assert.throws(() => expandWithSizeMismatch(archive, 2 * readme.length), /decoded ZIP member size/);
});
