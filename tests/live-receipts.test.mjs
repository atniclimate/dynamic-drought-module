import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';

import {
  EXPECTED_BOOT_LAYERS,
  LIVE_COMPARE_GRACE_MS,
  LIVE_INFLIGHT_STUCK_MS,
  TERMINAL_STATUSES,
  evaluateAssets,
  evaluateEmbedCorner,
  evaluateLayers,
  evaluateRange,
  readRangeResponse,
  evaluateStamp,
  evaluateVerificationReceipt,
  expectedNonces,
  extractStamp,
  parseArgs,
  previousLayerStatuses,
  receiptOk,
  renderSummary,
  resolveLiveExpectation,
  selectLiveBuild,
} from '../scripts/lib/live-receipts.mjs';

test('workflow verdict requires a completed receipt from the selected proof and build', () => {
  const expected = { mode: 'deep', base: 'https://example.com/', sha: 'abc', nonce: '42', exitCode: '1', propagated: 'true' };
  const receipt = {
    mode: 'deep', base: expected.base, expectSha: 'abc', expectNonce: '42',
    assetStamp: { sha: 'abc', nonce: '42' },
    checks: [{ name: 'boot:root', ok: false }], failed: ['boot:root'], diverged: false,
  };
  assert.deepEqual(evaluateVerificationReceipt(receipt, expected), { valid: true, verdict: 'product', observedNonce: '42' });
  for (const assetStamp of [null, { sha: 'abc', nonce: '41' }, { sha: 'old', nonce: '42' }]) {
    const noBootStamp = { ...receipt, assetStamp, boots: [{ sha: null, nonce: null }] };
    assert.equal(evaluateVerificationReceipt(noBootStamp, expected).verdict, 'fail');
  }
  const bootStamp = { ...receipt, assetStamp: null, boots: [{ sha: 'abc', nonce: '42' }] };
  assert.deepEqual(evaluateVerificationReceipt(bootStamp, { ...expected, propagated: 'false' }),
    { valid: true, verdict: 'product', observedNonce: '42' });
  for (const bad of [null, {}, { ...receipt, mode: 'light' }, { ...receipt, expectSha: 'old' },
    { ...receipt, expectNonce: '41' }, { ...receipt, base: 'https://other.example/' },
    { ...receipt, checks: [] }, { ...receipt, checks: [null] }, { ...receipt, failed: [] },
    { ...receipt, diverged: true }]) {
    assert.deepEqual(evaluateVerificationReceipt(bad, expected), { valid: false, verdict: 'fail' });
  }
  for (const exitCode of ['', '0', '2', '137']) {
    assert.deepEqual(evaluateVerificationReceipt(receipt, { ...expected, exitCode }), { valid: false, verdict: 'fail' });
  }
  const passed = { ...receipt, checks: [{ name: 'boot:root', ok: true }], failed: [] };
  assert.deepEqual(evaluateVerificationReceipt(passed, { ...expected, exitCode: '0' }),
    { valid: true, verdict: 'pass', observedNonce: '42' });
  const divergent = { ...receipt, checks: [{ name: 'stamp:root', ok: false }], failed: ['stamp:root'], diverged: true };
  assert.deepEqual(evaluateVerificationReceipt(divergent, expected), { valid: true, verdict: 'fail', observedNonce: '42' });
  const wrongNonce = { ...divergent, assetStamp: { sha: 'abc', nonce: '41' } };
  assert.deepEqual(evaluateVerificationReceipt(wrongNonce, expected), { valid: true, verdict: 'fail' });
});

test('workflow runs its receipt classifier and fails a crash despite a successful stamp poll', () => {
  const steps = parse(readFileSync(new URL('../.github/workflows/verify-live.yml', import.meta.url), 'utf8')).jobs.verify.steps;
  const classify = steps.find((step) => step.id === 'verify');
  const source = classify.run.match(/<<'NODE'\n([\s\S]*?)\nNODE/)[1];
  const policy = steps.find((step) => step.id === 'policy');
  assert(steps.indexOf(policy) < steps.findIndex((step) => step.id === 'align'));
  assert.match(policy.run, /git show "\$GITHUB_WORKFLOW_SHA:scripts\/lib\/live-receipts\.mjs"/);
  assert.match(policy.run, /git show "\$GITHUB_WORKFLOW_SHA:scripts\/verify-live\.mjs"/);
  assert.match(steps.find((step) => step.id === 'align').run, /DDM_LIVE_PUBLIC_DATA=\$GITHUB_WORKSPACE\/public\/data/);
  for (const id of ['light', 'deep']) {
    assert.match(steps.find((step) => step.id === id).run, /node \.ddm-live-proof\/verify-live\.mjs/);
  }
  assert.match(steps.find((step) => step.id === 'pages').run, /url="\$\{url%\/\}\/"/);
  const dir = mkdtempSync(join(tmpdir(), 'ddm-live-verdict-'));
  const receipt = {
    mode: 'deep', base: 'https://example.com/', expectSha: 'abc', expectNonce: '42,43',
    assetStamp: { sha: 'abc', nonce: '42' },
    checks: [{ name: 'boot:root', ok: false }], failed: ['boot:root'], diverged: false,
  };
  try {
    copyFileSync(new URL('../scripts/lib/live-receipts.mjs', import.meta.url), join(dir, 'ddm-live-receipts.mjs'));
    for (const [body, exitCode, verdict, mode = 'deep'] of [
      ['not json', '1', 'fail'], [JSON.stringify({ ...receipt, mode: 'light' }), '1', 'fail'],
      [JSON.stringify(receipt), '1', 'product'],
      [JSON.stringify({ ...receipt, checks: [{ name: 'boot:root', ok: true }], failed: [] }), '0', 'pass'],
      [JSON.stringify({ ...receipt, mode: 'light', checks: [{ name: 'stamp:assets', ok: true }], failed: [] }), '0', 'pass', 'light'],
    ]) {
      writeFileSync(join(dir, 'live-receipt.json'), body);
      const output = join(dir, 'output');
      const envOutput = join(dir, 'env');
      writeFileSync(output, '');
      writeFileSync(envOutput, '');
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output, RUNNER_TEMP: dir,
          DEEP_OUTCOME: mode === 'deep' ? 'success' : 'skipped',
          DEEP_EXIT: mode === 'deep' ? exitCode : '', LIGHT_EXIT: mode === 'light' ? exitCode : '1',
          BASE_URL: receipt.base, DEPLOY_SHA: 'abc', DEPLOY_RUN_NONCES: '42,43', DEPLOY_RUN_ID: '43',
          GITHUB_ENV: envOutput, RUN_URL_PREFIX: 'https://github.example/owner/repo/actions/runs' },
      });
      assert.ifError(run.error);
      assert.equal(run.status, 0, run.stderr);
      const outputs = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split('=')));
      assert.equal(outputs.verdict, verdict);
      assert.equal(outputs.mode, mode);
      const deployment = readFileSync(envOutput, 'utf8');
      assert.equal(deployment, verdict === 'fail' ? ''
        : 'OBSERVED_DEPLOY_RUN_ID=42\nOBSERVED_DEPLOY_RUN_URL=https://github.example/owner/repo/actions/runs/42\n');
      const context = { cancelled: () => false, steps: {
        named: { outcome: 'success' }, expect: { outputs: { verdict: 'verify' } },
        verify: { outcome: 'success', outputs }, fresh: { outputs: { current: 'true' } },
        poll: { outputs: { propagated: 'true' } },
      } };
      for (const [name, enabled] of [
        ['Fail the run when verification is incomplete or the live bytes diverge', verdict === 'fail'],
        ['Record a product finding without failing the run', verdict === 'product'],
        ['Close the divergence issue on a verified build', verdict === 'pass' && mode === 'deep'],
      ]) {
        const condition = steps.find((step) => step.name === name).if.slice(3, -2).trim();
        assert.equal(runInNewContext(condition, context), enabled, `${name}: ${mode} ${verdict}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('divergence issue recognizes unexpected browser nonces for the expected commit', async () => {
  const steps = parse(readFileSync(new URL('../.github/workflows/verify-live.yml', import.meta.url), 'utf8')).jobs.verify.steps;
  const { with: { script } } = steps.find((step) => step.name === 'Open or update the divergence issue');
  const context = { repo: { owner: 'owner', repo: 'repo' }, serverUrl: 'https://github.example', runId: 10 };
  for (const [boot, expectedNonces, wrongNonce] of [
    [{ sha: 'abc', nonce: '41' }, '42, 43', true],
    [{ sha: 'abc', nonce: '43' }, '42, 43', false],
    [{ sha: 'old', nonce: '41' }, '42, 43', false],
    [{ sha: 'abc', nonce: null }, '42, 43', false],
    [{ sha: 'abc', nonce: '41' }, '', false],
    [{ sha: 'abc', nonce: 'dev' }, '', true],
  ]) {
    const receipt = { assetStamp: { sha: 'abc', nonce: '42' }, boots: [boot], failed: ['stamp:root'] };
    const issues = [];
    const github = {
      paginate: async () => [],
      rest: { issues: { create: async (issue) => issues.push(issue) } },
    };
    const fs = { readFileSync: (path) => path === 'live-receipt.json' ? JSON.stringify(receipt) : 'proof report' };
    await runInNewContext(`(async () => { ${script} })()`, {
      require: () => fs,
      process: { env: { RECEIPT_VALID: 'true', VERIFY_VERDICT: 'fail', DEPLOY_SHA: 'abc', DEPLOY_RUN_NONCES: expectedNonces } },
      github,
      context,
    });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].labels[0], 'deploy-divergence');
    const heading = wrongNonce ? 'Live verification found an unexpected deployment nonce for the expected commit'
      : 'Live build verification failed';
    assert(issues[0].body.startsWith(`<!-- ddm-verify-live -->\n## ${heading}\n`));
    assert.match(issues[0].body, /Failed checks: `stamp:root`/);
    assert.match(issues[0].body, /proof report/);
  }
});

const previousBase = 'https://example.test/';
const passingDeep = {
  base: previousBase, mode: 'deep', failed: [], diverged: false,
  checks: Object.keys(EXPECTED_BOOT_LAYERS).map((name) => ({ name: `layers:${name}`, ok: true })),
  boots: Object.keys(EXPECTED_BOOT_LAYERS).map((name) => ({
    name, layers: [{ key: 'states', status: 'ready' }],
  })),
};

test('only a passing same-site deep receipt supplies an earlier layer baseline', () => {
  assert.deepEqual(previousLayerStatuses(passingDeep, previousBase).get('root'), { states: 'ready' });
  for (const invalid of [
    null, { ...passingDeep, mode: 'light', boots: [] },
    { ...passingDeep, base: 'https://other.test/' },
    { ...passingDeep, failed: ['layers:root'] },
    { ...passingDeep, checks: [{ name: 'layers:root', ok: false }] },
    { ...passingDeep, boots: passingDeep.boots.slice(1) },
    { ...passingDeep, boots: [{ name: 'root', layers: [] }, ...passingDeep.boots.slice(1)] },
    { ...passingDeep, boots: [{ name: 'root', layers: [{ key: 'states', status: 'loading' }] }, ...passingDeep.boots.slice(1)] },
  ]) {
    assert.equal(previousLayerStatuses(invalid, previousBase), null);
  }
});

test('baseline lookup skips current, expired, light, failed and missing final receipts', (t) => {
  const steps = parse(readFileSync(new URL('../.github/workflows/verify-live.yml', import.meta.url), 'utf8')).jobs.verify.steps;
  const step = steps.find(({ id }) => id === 'previous');
  const dir = mkdtempSync(join(tmpdir(), 'ddm-live-baseline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.ddm-live-proof', 'lib'), { recursive: true });
  copyFileSync(new URL('../scripts/lib/live-receipts.mjs', import.meta.url), join(dir, '.ddm-live-proof', 'lib', 'live-receipts.mjs'));
  writeFileSync(join(dir, 'good.json'), JSON.stringify(passingDeep));
  writeFileSync(join(dir, 'light.json'), JSON.stringify({ ...passingDeep, mode: 'light', boots: [] }));
  writeFileSync(join(dir, 'failed.json'), JSON.stringify({ ...passingDeep, failed: ['layers:root'] }));
  const bash = process.platform === 'win32'
    ? join(spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).stdout.trim(), '../../../bin/bash.exe')
    : 'bash';
  const fake = `
    timeout() { shift; "$@"; }
    gh() {
      case "$1 $2" in
        'run list') printf '%s\\n' 99 98 97 96 95 94 ;;
        'api '*)
          if [[ "$2" == *'&page=1' ]]; then printf '%s\\n' 99 97 96 95;
          else printf '%s\\n' 94; fi ;;
        'run download')
          echo "$3" >> downloads
          mkdir -p "$7"
          case "$3" in
            97) cp light.json "$7/live-receipt.json" ;;
            96) cp failed.json "$7/live-receipt.json" ;;
            95) cp good.json "$7/initial-live-receipt.json" ;;
            94) if [[ "$FOUND_BASELINE" == true ]]; then cp good.json "$7/live-receipt.json"; fi ;;
            *) return 1 ;;
          esac ;;
      esac
    }
  `;
  for (const found of [true, false]) {
    writeFileSync(join(dir, 'output'), '');
    writeFileSync(join(dir, 'downloads'), '');
    const result = spawnSync(bash, ['-c', `${fake}\n${step.run}`], {
      cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 60_000,
      env: { ...process.env, GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '99',
        RUNNER_TEMP: '.', GITHUB_OUTPUT: 'output', BASE_URL: previousBase, FOUND_BASELINE: String(found) },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(dir, 'downloads'), 'utf8'), '97\n96\n95\n94\n');
    const output = readFileSync(join(dir, 'output'), 'utf8');
    if (found) assert.match(output, /^path=.*\/94\/live-receipt\.json\n$/);
    else assert.equal(output, 'path=\n');
  }
});

test('parseArgs applies the live defaults and reads every flag', () => {
  assert.throws(() => parseArgs([]), /--expect-sha/, 'a receipt with no expected commit would pass any build Pages serves');
  const d = parseArgs(['--expect-sha', 'abc']);
  assert.equal(d.base, 'https://atniclimate.github.io/dynamic-drought-module/');
  assert.equal(d.settleMs, 300_000);
  assert.equal(d.ceilingMs, 45_000);
  assert.equal(d.out, 'live-receipt.json');
  assert.equal(d.summary, null);
  const a = parseArgs([
    '--base', 'http://127.0.0.1:4174', '--expect-sha', 'abc', '--expect-nonce', '42',
    '--out', 'r.json', '--summary', 's.md', '--settle-ms', '1000', '--ceiling-ms', '2000', '--interval-ms', '100',
  ]);
  assert.equal(a.base, 'http://127.0.0.1:4174/');
  assert.equal(a.expectSha, 'abc');
  assert.equal(a.expectNonce, '42');
  assert.deepEqual(a.expectNonces, ['42']);
  assert.deepEqual(parseArgs(['--expect-sha', 'abc', '--expect-nonce', '42,43']).expectNonces, ['42', '43']);
  assert.equal(a.summary, 's.md');
  assert.equal(a.settleMs, 1000);
  assert.equal(a.ceilingMs, 2000);
  assert.equal(a.intervalMs, 100);
  assert.equal(d.light, false);
  const light = parseArgs(['--light', '--expect-sha', 'abc']);
  assert.equal(light.light, true, '--light takes no value and does not eat the next flag');
  assert.equal(light.expectSha, 'abc');
  assert.throws(() => parseArgs(['--base', 'ftp://x']), /http/);
  assert.throws(() => parseArgs(['--bogus']), /unknown/i);
  assert.throws(() => parseArgs(['--expect-sha', 'abc', '--settle-ms', 'soon']), /integer/);
});

test('evaluateStamp requires the expected SHA, a non-dev nonce, and the expected nonce when given', () => {
  assert.equal(evaluateStamp({ sha: 'abc', nonce: '7' }, { sha: 'abc', nonce: '7' }).ok, true);
  assert.match(evaluateStamp({ sha: 'abc', nonce: '7' }, { sha: 'def' }).reasons[0], /sha/);
  assert.match(evaluateStamp({ sha: 'abc', nonce: 'dev' }, { sha: 'abc' }).reasons[0], /dev/);
  assert.match(evaluateStamp({ sha: 'abc', nonce: '7' }, { sha: 'abc', nonce: '8' }).reasons[0], /nonce/);
  assert.match(evaluateStamp({}, { sha: 'abc' }).reasons[0], /missing/);
  assert.equal(evaluateStamp({ sha: 'abc-dirty', nonce: '7' }, { sha: 'abc' }).ok, false);
});

test('evaluateStamp accepts any member of the published-nonce set and records the match', () => {
  const expect = { sha: 'abc', nonces: ['100', '200'] };
  const first = evaluateStamp({ sha: 'abc', nonce: '100' }, expect);
  assert.equal(first.ok, true);
  assert.equal(first.matchedNonce, '100');
  const second = evaluateStamp({ sha: 'abc', nonce: '200' }, expect);
  assert.equal(second.ok, true);
  assert.equal(second.matchedNonce, '200');
  const other = evaluateStamp({ sha: 'abc', nonce: '300' }, expect);
  assert.equal(other.ok, false);
  assert.equal(other.matchedNonce, null);
  assert.match(other.reasons[0], /nonce 300 is none of the deploy runs .*100, 200/);
  // The workflow hands the set over as one comma-separated flag value.
  assert.deepEqual(expectedNonces({ nonce: ' 100 , 200 ,' }), ['100', '200']);
  assert.deepEqual(expectedNonces({}), []);
  assert.equal(evaluateStamp({ sha: 'abc', nonce: '200' }, { sha: 'abc', nonce: '100,200' }).ok, true);
});

test('extractStamp reads the build sha and nonce out of a shipped script', () => {
  const minified = 'x.dataset.ddmBuildSha="4a78af",x.dataset.ddmBuildNonce="33246718167";';
  assert.deepEqual(extractStamp(minified), { sha: '4a78af', nonce: '33246718167' });
  const spaced = "document.documentElement.dataset.ddmBuildSha = 'abc';\ndocument.documentElement.dataset.ddmBuildNonce = 'dev';";
  assert.deepEqual(extractStamp(spaced), { sha: 'abc', nonce: 'dev' });
  assert.deepEqual(extractStamp('nothing here'), { sha: null, nonce: null });
  // A stamp that cannot be read is null, not an empty string that would
  // slide past evaluateStamp as a value.
  assert.equal(evaluateStamp(extractStamp('nothing here'), { sha: 'abc', nonces: ['1'] }).ok, false);
});

test('evaluateAssets fails on any non-200 relative asset and on an empty list', () => {
  assert.equal(evaluateAssets([{ url: 'x/a.js', status: 200 }]).ok, true);
  const r = evaluateAssets([{ url: 'x/a.js', status: 200 }, { url: 'x/b.css', status: 404 }]);
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /404 x\/b\.css/);
  assert.equal(evaluateAssets([]).ok, false);
});

test('evaluateRange requires 206 with a Content-Range from byte 0 and a body of the promised size', () => {
  const row = { name: 'a.pmtiles', status: 206, contentRange: 'bytes 0-16383/35252210', bytes: 16384, localBytes: 35252210 };
  assert.equal(evaluateRange(row).ok, true);
  assert.equal(evaluateRange({ ...row, status: 200, contentRange: null, bytes: 35252210 }).ok, false);
  assert.equal(evaluateRange({ ...row, contentRange: 'bytes 100-16483/35252210' }).ok, false);
  assert.equal(evaluateRange({ ...row, bytes: 10 }).ok, false);
  assert.equal(evaluateRange({ ...row, contentRange: 'bytes 0-0/35252210', bytes: 1 }).ok, false);
  assert.equal(evaluateRange({ ...row, contentRange: 'bytes 0-16384/35252210', bytes: 16385 }).ok, false);
});

test('a complete range for a short archive passes', async () => {
  const res = new Response(new Uint8Array(256), {
    status: 206, headers: { 'Content-Range': 'bytes 0-255/256' },
  });
  const row = await readRangeResponse(res, { name: 'a.pmtiles', localBytes: 256 });
  assert.equal(row.bytes, 256);
  assert.equal(evaluateRange(row).ok, true);
});

test('range probe cancels invalid responses before reading their bodies', async () => {
  for (const [status, contentRange] of [[200, null], [206, 'bytes 0-0/35252210']]) {
    let canceled = false;
    const body = new ReadableStream({
      pull() { assert.fail('invalid range body was read'); },
      cancel() { canceled = true; },
    }, { highWaterMark: 0 });
    const headers = contentRange ? { 'Content-Range': contentRange } : {};
    const res = new Response(body, { status, headers });
    const row = await readRangeResponse(res, { name: 'a.pmtiles', localBytes: 35252210 });
    assert.equal(canceled, true);
    assert.equal(row.status, status);
    assert.equal(evaluateRange(row).ok, false);
  }
});

test('range probe cancels a body that exceeds the declared span', async () => {
  let canceled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(257)); },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 });
  const res = new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 0-255/256' } });
  const row = await readRangeResponse(res, { name: 'a.pmtiles', localBytes: 256 });
  assert.equal(canceled, true);
  assert.equal(row.bytes, 257);
  assert.equal(evaluateRange(row).ok, false);
});

test('evaluateRange fails when the served archive is not the size of the checked-out one', () => {
  const stale = evaluateRange({
    name: 'hillshade-dem-pnw.pmtiles',
    status: 206,
    contentRange: 'bytes 0-16383/29000000',
    bytes: 16384,
    localBytes: 35252210,
  });
  assert.equal(stale.ok, false, 'a self-consistent range answer is not proof of identity');
  assert.match(stale.reasons[0], /served archive is 29000000 bytes, the checked-out hillshade-dem-pnw\.pmtiles is 35252210/);
  const unknown = evaluateRange({ name: 'a.pmtiles', status: 206, contentRange: 'bytes 0-16383/35252210', bytes: 16384, localBytes: null });
  assert.equal(unknown.ok, false, 'an unknown local size cannot silently pass as identity');
  assert.match(unknown.reasons[0], /checked-out size of a\.pmtiles is unknown/);
});

test('evaluateLayers passes terminal states inside the ceiling, warns on unavailable, fails on stuck or late', () => {
  assert.deepEqual([...TERMINAL_STATUSES].sort(), ['degraded', 'error', 'no-data', 'ready', 'zoom-in']);
  const ok = evaluateLayers([{ key: 'states', status: 'ready', settleMs: 900 }], 45_000);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.warnings, []);
  const warn = evaluateLayers(
    [{ key: 'states', status: 'ready', settleMs: 900 }, { key: 'nifc-fires', status: 'error', settleMs: 15_200 }],
    45_000,
  );
  assert.equal(warn.ok, true);
  assert.match(warn.warnings[0], /nifc-fires unavailable/);
  const stuck = evaluateLayers([{ key: 'aiannh', status: 'loading', settleMs: 45_000 }], 45_000);
  assert.equal(stuck.ok, false);
  assert.match(stuck.reasons[0], /aiannh .*loading/);
  const late = evaluateLayers([{ key: 'aiannh', status: 'ready', settleMs: 46_000 }], 45_000);
  assert.equal(late.ok, false);
  const none = evaluateLayers([], 45_000);
  assert.equal(none.ok, false);
  assert.match(none.reasons[0], /no layer pill carried a status/);
});

test('evaluateLayers fails on a missing expected pill, a vanished pill, and a total blackout', () => {
  const rows = [
    { key: 'states', status: 'ready', settleMs: 900 },
    { key: 'aiannh', status: 'ready', settleMs: 1200 },
  ];
  assert.equal(evaluateLayers(rows, 45_000, { expectedKeys: ['states', 'aiannh'] }).ok, true);
  const missing = evaluateLayers(rows, 45_000, { expectedKeys: ['states', 'aiannh', 'hillshade'] });
  assert.equal(missing.ok, false, 'a layer that never carried a status is a failure, not an absence');
  assert.match(missing.reasons[0], /expected layer hillshade never carried a status/);
  const extra = evaluateLayers(rows, 45_000, { expectedKeys: ['states'] });
  assert.equal(extra.ok, true, 'an unexpected active layer is a warning, not a failure');
  assert.match(extra.warnings[0], /aiannh was active but is not in this boot's expected set/);
  const gone = evaluateLayers(
    [{ key: 'states', status: 'ready', settleMs: 900 }, { key: 'aiannh', status: 'ready', settleMs: 1200, disappeared: true }],
    45_000,
    { expectedKeys: ['states', 'aiannh'] },
  );
  assert.equal(gone.ok, false, 'a pill observed and then unmounted must not keep its earlier value');
  assert.match(gone.reasons[0], /aiannh was ready and then vanished/);
  const blackout = evaluateLayers(
    [{ key: 'states', status: 'error', settleMs: 900 }, { key: 'aiannh', status: 'error', settleMs: 1200 }],
    45_000,
    { expectedKeys: ['states', 'aiannh'] },
  );
  assert.equal(blackout.ok, false, 'every layer unavailable is this boot, not two upstream outages');
  assert.match(blackout.reasons[0], /every active layer is unavailable \(2 of 2\)/);
});

test('evaluateLayers fails a ready layer that is unavailable now, and only when a previous receipt exists', () => {
  const rows = [
    { key: 'states', status: 'ready', settleMs: 900 },
    { key: 'nifc-fires', status: 'error', settleMs: 15_200 },
  ];
  const options = { expectedKeys: ['states', 'nifc-fires'] };
  assert.equal(evaluateLayers(rows, 45_000, options).ok, true, 'no previous receipt, no comparison');
  const regressed = evaluateLayers(rows, 45_000, {
    ...options,
    previousStatuses: { states: 'ready', 'nifc-fires': 'ready' },
  });
  assert.equal(regressed.ok, false);
  assert.match(regressed.reasons[0], /nifc-fires was ready in the previous receipt .* unavailable now/);
  const alreadyDown = evaluateLayers(rows, 45_000, {
    ...options,
    previousStatuses: { states: 'ready', 'nifc-fires': 'error' },
  });
  assert.equal(alreadyDown.ok, true, 'an upstream that was already down stays a warning');
});

// The table in live-receipts.mjs is a copy of runtime behavior, so it is
// re-derived here from the two config files that own that behavior. A
// recipe or defaultOn change that the table does not follow fails here
// instead of letting the live proof pass with a layer missing.
test('EXPECTED_BOOT_LAYERS still matches src/config/layers.ts and src/config/clusters.ts', () => {
  const root = new URL('..', import.meta.url);
  const layersSrc = readFileSync(new URL('src/config/layers.ts', root), 'utf8');
  const clustersSrc = readFileSync(new URL('src/config/clusters.ts', root), 'utf8');

  const defs = new Map();
  const block = layersSrc.slice(layersSrc.indexOf('export const LAYER_DEFS'));
  for (const line of block.slice(0, block.indexOf('\n];')).split('\n')) {
    const key = /\{ key: '([^']+)'/.exec(line)?.[1];
    if (!key) continue;
    defs.set(key, {
      role: /role: '([^']+)'/.exec(line)?.[1] ?? null,
      defaultOn: /defaultOn: true/.test(line),
      coActivateWith: [...(/coActivateWith: \[([^\]]*)\]/.exec(line)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]),
    });
  }
  assert.ok(defs.size > 10, 'the layer definitions could not be parsed');

  const clusterBody = clustersSrc.slice(clustersSrc.indexOf('export const HAZARD_CLUSTERS'));
  const clusterObject = clusterBody.slice(0, clusterBody.indexOf('\n};'));
  const marks = [...clusterObject.matchAll(/\n {2}(\w+): \{/g)];
  const currentRecipe = new Map();
  // The live boots name no region and no framing: the default United States
  // geography, where a recipe surface composes as its stand-in
  // (`unitedStatesStandIns`, DR-270; src/state/cluster-service.ts).
  const standIns = new Map();
  for (const [i, mark] of marks.entries()) {
    const chunk = clusterObject.slice(mark.index, marks[i + 1]?.index ?? clusterObject.length);
    const list = /current: \[([^\]]*)\]/.exec(chunk)?.[1] ?? '';
    const pairs = /unitedStatesStandIns: \{([^}]*)\}/.exec(chunk)?.[1] ?? '';
    standIns.set(mark[1], new Map([...pairs.matchAll(/'([^']+)': '([^']+)'/g)].map((m) => [m[1], m[2]])));
    currentRecipe.set(mark[1], [...list.matchAll(/'([^']+)'/g)].map((m) => standIns.get(mark[1]).get(m[1]) ?? m[1]));
  }
  assert.equal(standIns.get('drought').get('nadm-drought'), 'usdm', 'the Drought stand-in could not be parsed');
  assert.deepEqual([...currentRecipe.keys()], ['drought', 'wildfire', 'heat', 'enso']);

  // composeClusterIntent: every default-on key that is not a surface, then
  // the cluster's recipe with coActivateWith partners expanded.
  const persistent = [...defs].filter(([, d]) => d.defaultOn && d.role !== 'surface').map(([key]) => key);
  const compose = (cluster) => {
    const out = [...persistent];
    for (const key of currentRecipe.get(cluster)) {
      if (!out.includes(key)) out.push(key);
      for (const partner of defs.get(key)?.coActivateWith ?? []) if (!out.includes(partner)) out.push(partner);
    }
    return out.sort();
  };
  // A bare URL is the default-on set (src/state/url.ts), its Drought surface
  // exchanged for the stand-in in the United States.
  const defaultOn = [...defs]
    .filter(([, d]) => d.defaultOn)
    .map(([key]) => standIns.get('drought').get(key) ?? key)
    .sort();

  const sorted = (keys) => [...keys].sort();
  assert.deepEqual(sorted(EXPECTED_BOOT_LAYERS.root), defaultOn);
  assert.deepEqual(sorted(EXPECTED_BOOT_LAYERS.root), compose('drought'), 'drought composes back to the default-on set');
  assert.deepEqual(sorted(EXPECTED_BOOT_LAYERS.wildfire), compose('wildfire'));
  assert.deepEqual(sorted(EXPECTED_BOOT_LAYERS.heat), compose('heat'));
  assert.deepEqual(sorted(EXPECTED_BOOT_LAYERS.enso), compose('enso'));
  assert.deepEqual(sorted(EXPECTED_BOOT_LAYERS['embed-1280']), compose('wildfire'));
  assert.deepEqual(sorted(EXPECTED_BOOT_LAYERS['embed-390']), compose('wildfire'));
  for (const [boot, keys] of Object.entries(EXPECTED_BOOT_LAYERS)) {
    // `usdm` is defined over several lines, which the one-line parse above does not read.
    for (const key of keys) {
      assert.ok(defs.has(key) || layersSrc.includes(`key: '${key}',`), `${boot} expects unknown layer ${key}`);
    }
  }
});

test('evaluateEmbedCorner proves the satellite switcher and a reachable map-information credits button', () => {
  // The row a PR 54 embed actually produces: no attribution control in the
  // DOM, so its hit is null, and the question-mark button is present and is
  // the top hit at its own center.
  const live = { satHit: 'satellite', attribHit: null, infoBtnVisible: true, infoHit: 'map-information' };
  assert.equal(evaluateEmbedCorner(live).ok, true);

  // The satellite switcher covered by the brand pill (the FE-18 regression).
  const covered = evaluateEmbedCorner({ ...live, satHit: 'brand-pill' });
  assert.equal(covered.ok, false);
  assert.match(covered.reasons.join(' '), /satellite control hit brand-pill/);

  // The credits surface gone from the embed: a license failure.
  const noCredits = evaluateEmbedCorner({ satHit: 'satellite', attribHit: null, infoBtnVisible: false });
  assert.equal(noCredits.ok, false);
  assert.match(noCredits.reasons.join(' '), /map-information button missing from the embed/);

  // Present but covered by another control: visible is not the same as reachable.
  const buried = evaluateEmbedCorner({ ...live, infoHit: 'satellite' });
  assert.equal(buried.ok, false);
  assert.match(buried.reasons.join(' '), /map-information button is covered: its own center hit satellite/);

  // A receipt written before this contract carries no infoHit at all.
  assert.equal(evaluateEmbedCorner({ satHit: 'satellite', attribHit: null, infoBtnVisible: true }).ok, false);

  // The removed attribution control coming back is itself a finding.
  const regressed = evaluateEmbedCorner({ ...live, attribHit: 'attribution' });
  assert.equal(regressed.ok, false);
  assert.match(regressed.reasons.join(' '), /removed attribution control is rendered again/);
});

test('renderSummary names every check with its verdict and carries the layer rows', () => {
  const receipt = {
    base: 'https://example.test/', expectSha: 'abc', expectNonce: '7', propagationMs: 1200,
    checks: [
      { name: 'stamp:root', ok: true, reasons: [], warnings: [] },
      { name: 'range:hillshade-dem-pnw.pmtiles', ok: false, reasons: ['status 200'], warnings: [] },
    ],
    boots: [{ name: 'root', url: 'https://example.test/', bootMs: 4000, sha: 'abc', nonce: '7', errors: [], layers: [{ key: 'states', status: 'ready', settleMs: 900 }] }],
  };
  const md = renderSummary(receipt);
  assert.match(md, /stamp:root \| pass/);
  assert.match(md, /range:hillshade-dem-pnw\.pmtiles \| FAIL \| status 200/);
  assert.match(md, /\| states \| ready \| 900 \|/);
  assert.equal(receiptOk(receipt), false);
  receipt.checks[1].ok = true;
  assert.equal(receiptOk(receipt), true);
  assert.match(renderSummary(receipt), /^## Live verification: pass/);
});

/* resolveLiveExpectation: what should be live, and can that be checked now. */

const HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OLDER = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const NOW = '2026-08-29T14:15:00Z';
const minutesBefore = (n) => new Date(Date.parse(NOW) - n * 60_000).toISOString();

const scheduled = (overrides = {}) => ({
  eventName: 'schedule',
  workflowRun: null,
  headSha: HEAD,
  headCommittedAt: minutesBefore(90),
  deployRuns: [],
  now: NOW,
  ...overrides,
});

const run = (overrides) => ({
  databaseId: 1,
  headSha: HEAD,
  conclusion: 'success',
  status: 'completed',
  createdAt: minutesBefore(80),
  updatedAt: minutesBefore(70),
  ...overrides,
});

test('the grace period is 30 minutes', () => {
  assert.equal(LIVE_COMPARE_GRACE_MS, 30 * 60 * 1000);
});

test('a successful workflow_run verifies the commit and run id that deploy built', () => {
  const out = resolveLiveExpectation({
    eventName: 'workflow_run',
    workflowRun: { id: 33240334529, headSha: HEAD, conclusion: 'success' },
    headSha: OLDER,
    headCommittedAt: minutesBefore(1),
    deployRuns: [],
    now: NOW,
  });
  assert.equal(out.verdict, 'verify');
  assert.equal(out.sha, HEAD, 'the deploy run head sha wins over the current head of main');
  assert.deepEqual(out.builds, [{ sha: HEAD, nonces: ['33240334529'] }]);
  assert.equal(selectLiveBuild({ sha: HEAD, nonce: '33240334528' }, out.builds), null);
  assert.deepEqual(selectLiveBuild({ sha: HEAD, nonce: '33240334529' }, out.builds), out.builds[0]);
  assert.equal(out.nonce, '33240334529');
  assert.match(out.reason, /post-deploy proof: deploy run 33240334529/);
});

test('a workflow_run that did not succeed is a caller error, not a verdict', () => {
  assert.throws(
    () => resolveLiveExpectation({ eventName: 'workflow_run', workflowRun: { id: 5, headSha: HEAD, conclusion: 'cancelled' }, now: NOW }),
    /job condition should have skipped/,
  );
  assert.throws(() => resolveLiveExpectation({ eventName: 'workflow_run', workflowRun: null, now: NOW }), /workflow_run/);
});

test('a scheduled compare verifies main head against its successful deploy run', () => {
  const out = resolveLiveExpectation(scheduled({ deployRuns: [run({ databaseId: 4242 })] }));
  assert.equal(out.verdict, 'verify');
  assert.equal(out.sha, HEAD);
  assert.equal(out.nonce, '4242');
  assert.match(out.reason, /schedule compare: main head aaaa.* was published by deploy run 4242/);
});

test('a dispatched compare behaves like the scheduled one and names its event', () => {
  const out = resolveLiveExpectation(scheduled({ eventName: 'workflow_dispatch', deployRuns: [run({ databaseId: 7 })] }));
  assert.equal(out.verdict, 'verify');
  assert.equal(out.nonce, '7');
  assert.match(out.reason, /^workflow_dispatch compare:/);
});

test('a docs-only main tip preserves the exact older publishable SHA and nonce', () => {
  const docsTip = 'cccccccccccccccccccccccccccccccccccccccc';
  const out = resolveLiveExpectation(scheduled({
    eventName: 'workflow_dispatch',
    equivalentHeadShas: [docsTip, HEAD],
    deployRuns: [run({ databaseId: 42 }), run({ databaseId: 9, headSha: OLDER })],
  }));
  assert.equal(out.verdict, 'verify');
  assert.equal(out.sha, HEAD);
  assert.deepEqual(out.builds, [{ sha: HEAD, nonces: ['42'] }]);
});

test('equivalent dispatches keep their own nonces and can both be proved', () => {
  const docsTip = 'cccccccccccccccccccccccccccccccccccccccc';
  const out = resolveLiveExpectation(scheduled({
    equivalentHeadShas: [docsTip, HEAD],
    deployRuns: [
      run({ databaseId: 42 }),
      run({ databaseId: 43, headSha: docsTip, createdAt: minutesBefore(25) }),
    ],
  }));
  assert.equal(out.sha, docsTip);
  assert.deepEqual(selectLiveBuild({ sha: HEAD, nonce: '42' }, out.builds), { sha: HEAD, nonces: ['42'] });
  assert.deepEqual(selectLiveBuild({ sha: docsTip, nonce: '43' }, out.builds), { sha: docsTip, nonces: ['43'] });
  assert.equal(selectLiveBuild({ sha: docsTip, nonce: '42' }, out.builds), null);
  assert.equal(selectLiveBuild({ sha: HEAD, nonce: '43' }, out.builds), null);
  assert.equal(selectLiveBuild({ sha: OLDER, nonce: '42' }, out.builds), null);
});

test('a docs-only advance does not forgive a failed deployment of changed Pages inputs', () => {
  const docsTip = 'cccccccccccccccccccccccccccccccccccccccc';
  const out = resolveLiveExpectation(scheduled({
    equivalentHeadShas: [docsTip, HEAD],
    deployRuns: [run({ conclusion: 'failure' }), run({ databaseId: 9, headSha: OLDER })],
  }));
  assert.equal(out.verdict, 'undeployed');
  assert.equal(out.sha, HEAD);
});

test('when the same commit deployed successfully twice, both runs are accepted and the newest is named', () => {
  const out = resolveLiveExpectation(scheduled({
    deployRuns: [
      run({ databaseId: 100, createdAt: minutesBefore(80), updatedAt: minutesBefore(70) }),
      run({ databaseId: 200, createdAt: minutesBefore(50), updatedAt: minutesBefore(40) }),
    ],
  }));
  assert.equal(out.verdict, 'verify');
  assert.equal(out.nonce, '200');
  assert.deepEqual(out.nonces, ['100', '200'], 'creation order, oldest first');
  assert.match(out.reason, /accepting any of 100, 200/);
});

// The wrong-nonce defect the 2026-08-29 adversarial review found: R1
// published, R2 published later and is what Pages serves, then someone
// re-ran R1 and that rerun failed. Ranking by updatedAt made the stale R1
// the newest candidate, so the proof demanded R1's nonce and failed the
// correct live build. Both are now accepted and the site decides.
test('a failed rerun of an older publisher cannot outrank the run that published last', () => {
  const out = resolveLiveExpectation(scheduled({
    deployRuns: [
      run({
        databaseId: 1001,
        createdAt: minutesBefore(180),
        updatedAt: minutesBefore(2),
        attempt: 2,
        conclusion: 'failure',
        status: 'completed',
        anyAttemptSucceeded: true,
      }),
      run({ databaseId: 1002, createdAt: minutesBefore(90), updatedAt: minutesBefore(85) }),
    ],
  }));
  assert.equal(out.verdict, 'verify');
  assert.deepEqual(out.nonces, ['1001', '1002']);
  assert.equal(out.nonce, '1002', 'the run created last is the one the prose names');
  const live = evaluateStamp({ sha: HEAD, nonce: '1002' }, { sha: out.sha, nonces: out.nonces });
  assert.equal(live.ok, true, "R2's nonce is accepted");
  assert.equal(live.matchedNonce, '1002');
  assert.equal(evaluateStamp({ sha: HEAD, nonce: '1001' }, { sha: out.sha, nonces: out.nonces }).ok, true);
  assert.equal(evaluateStamp({ sha: HEAD, nonce: '999' }, { sha: out.sha, nonces: out.nonces }).ok, false);
});

// A run that is still `in_progress` may already have finished its
// deploy-pages step, so the site can be serving its nonce while the run
// list still calls it unfinished. Leaving it out of the set turned the
// site's honest answer into a failure.
test('an unfinished newer run for the same commit is an accepted nonce', () => {
  const out = resolveLiveExpectation(scheduled({
    deployRuns: [
      run({ databaseId: 2001, createdAt: minutesBefore(120), updatedAt: minutesBefore(110) }),
      run({
        databaseId: 2002,
        conclusion: null,
        status: 'in_progress',
        anyAttemptSucceeded: false,
        createdAt: minutesBefore(8),
        updatedAt: minutesBefore(8),
      }),
    ],
  }));
  assert.equal(out.verdict, 'verify');
  assert.deepEqual(out.nonces, ['2001', '2002']);
  assert.equal(out.nonce, '2001', 'the prose names a run that is known to have published');
  assert.match(out.reason, /deploy run 2002 for the same commit has not concluded/);
  const expect = { sha: out.sha, nonces: out.nonces };
  assert.equal(evaluateStamp({ sha: HEAD, nonce: '2002' }, expect).ok, true, 'the site may already serve it');
  assert.equal(evaluateStamp({ sha: HEAD, nonce: '2001' }, expect).ok, true);
  assert.equal(evaluateStamp({ sha: HEAD, nonce: '2003' }, expect).ok, false);
  // An unfinished run with NO published run behind it is still in-flight:
  // accepting its nonce there would expect a build that cannot be live.
  const alone = resolveLiveExpectation(scheduled({
    deployRuns: [run({ databaseId: 2002, conclusion: null, status: 'in_progress', anyAttemptSucceeded: false, createdAt: minutesBefore(8), updatedAt: minutesBefore(8) })],
  }));
  assert.equal(alone.verdict, 'in-flight');
  assert.deepEqual(alone.nonces, []);
});

test('a future-dated head does not stay in-flight forever', () => {
  const hours = (n) => new Date(Date.parse(NOW) + n * 3_600_000).toISOString();
  // No deploy run at all: the only clock is unusable, so the age reads as
  // zero and the compare says so instead of trusting the future date.
  const alone = resolveLiveExpectation(scheduled({ headCommittedAt: hours(48), deployRuns: [] }));
  assert.equal(alone.verdict, 'in-flight');
  assert.match(alone.warnings[0], /committer date .* is 2880 minutes in the future/);
  assert.match(alone.reason, /is 0 minutes old/);
  // With a deploy run for the head, the run clock is the whole answer: a
  // head whose only deploy failed three hours ago is a divergence no
  // matter what its committer date claims.
  const withRun = resolveLiveExpectation(scheduled({
    headCommittedAt: hours(48),
    deployRuns: [run({ databaseId: 808, conclusion: 'failure', createdAt: minutesBefore(180), updatedAt: minutesBefore(175) })],
  }));
  assert.equal(withRun.verdict, 'undeployed');
  assert.match(withRun.reason, /head for 180 minutes/);
  assert.match(withRun.reason, /warning: the committer date/);
});

// A real rerun keeps the run id and only bumps `attempt`, and gh run list
// then reports the LATEST attempt's conclusion for that one row.
test('a rerun that failed does not hide the attempt that published the same commit', () => {
  const out = resolveLiveExpectation(scheduled({
    deployRuns: [run({
      databaseId: 100,
      attempt: 2,
      conclusion: 'failure',
      status: 'completed',
      anyAttemptSucceeded: true,
      updatedAt: minutesBefore(10),
    })],
  }));
  assert.equal(out.verdict, 'verify', 'Pages is still serving what attempt 1 published');
  assert.equal(out.nonce, '100', 'the run id is the build nonce across every attempt');
});

test('a rerun still running does not hide the attempt that published the same commit', () => {
  const out = resolveLiveExpectation(scheduled({
    deployRuns: [run({
      databaseId: 100,
      attempt: 2,
      conclusion: null,
      status: 'in_progress',
      anyAttemptSucceeded: true,
      createdAt: minutesBefore(5),
      updatedAt: minutesBefore(5),
    })],
  }));
  assert.equal(out.verdict, 'verify');
  assert.equal(out.nonce, '100');
});

test('a rerun with no successful attempt is not treated as published', () => {
  const out = resolveLiveExpectation(scheduled({
    deployRuns: [run({ databaseId: 100, attempt: 3, conclusion: 'failure', anyAttemptSucceeded: false })],
  }));
  assert.equal(out.verdict, 'undeployed');
  assert.match(out.reason, /latest deploy run 100 concluded failure/);
});

test('a queued or running deploy of main head is in-flight, not a divergence', () => {
  const started = { createdAt: minutesBefore(6), updatedAt: minutesBefore(6) };
  const queued = resolveLiveExpectation(scheduled({
    deployRuns: [run({ databaseId: 900, conclusion: null, status: 'queued', ...started })],
  }));
  assert.equal(queued.verdict, 'in-flight');
  assert.equal(queued.nonce, '');
  assert.match(queued.reason, /deploy run 900 .* is queued/);
  const running = resolveLiveExpectation(scheduled({
    deployRuns: [run({ databaseId: 901, conclusion: null, status: 'in_progress', ...started })],
  }));
  assert.equal(running.verdict, 'in-flight');
  assert.match(running.reason, /is in_progress/);
});

test('a deploy stuck unfinished past the in-flight bound stops reading as in-flight', () => {
  const stuck = resolveLiveExpectation(scheduled({
    deployRuns: [run({
      databaseId: 902,
      conclusion: null,
      status: 'queued',
      createdAt: minutesBefore(75),
      updatedAt: minutesBefore(75),
    })],
  }));
  assert.equal(stuck.verdict, 'undeployed');
  assert.match(stuck.reason, /deploy run 902 has been queued for 75 minutes, past the 60 minute in-flight bound/);
  const waiting = resolveLiveExpectation(scheduled({
    deployRuns: [run({ databaseId: 903, conclusion: null, status: 'waiting', createdAt: minutesBefore(90), updatedAt: minutesBefore(90) })],
  }));
  assert.equal(waiting.verdict, 'undeployed', 'an environment protection hold is still a live build that never arrived');
  const fresh = resolveLiveExpectation(scheduled({
    deployRuns: [run({ databaseId: 904, conclusion: null, status: 'queued', createdAt: minutesBefore(4), updatedAt: minutesBefore(4) })],
  }));
  assert.equal(fresh.verdict, 'in-flight');
});

// The deploy's own envelope is longer than the head's grace: a 15 minute
// gate plus a 40 minute browser shard budget. A run 45 minutes in is late,
// not stuck, and answering both questions with 30 minutes accused it.
test('the head grace and the in-flight bound are separate envelopes', () => {
  assert.equal(LIVE_COMPARE_GRACE_MS, 30 * 60 * 1000);
  assert.equal(LIVE_INFLIGHT_STUCK_MS, 60 * 60 * 1000);
  const late = resolveLiveExpectation(scheduled({
    deployRuns: [run({ databaseId: 910, conclusion: null, status: 'in_progress', createdAt: minutesBefore(45), updatedAt: minutesBefore(45) })],
  }));
  assert.equal(late.verdict, 'in-flight', 'still inside the deploy budget the browser suite documents');
  const tightened = resolveLiveExpectation(scheduled({
    stuckMs: 20 * 60_000,
    deployRuns: [run({ databaseId: 911, conclusion: null, status: 'in_progress', createdAt: minutesBefore(45), updatedAt: minutesBefore(45) })],
  }));
  assert.equal(tightened.verdict, 'undeployed', 'the bound is an input, not a constant the caller cannot reach');
  assert.match(tightened.reason, /past the 20 minute in-flight bound/);
});

test('an unfinished deploy whose start time cannot be read is not waited on forever', () => {
  const out = resolveLiveExpectation(scheduled({
    deployRuns: [run({ databaseId: 905, conclusion: null, status: 'queued', createdAt: 'not a date', updatedAt: null })],
  }));
  assert.equal(out.verdict, 'undeployed');
  assert.match(out.reason, /deploy run 905 is queued and its start time \(not a date\) could not be read/);
});

test('a backdated head commit cannot skip the grace period its deploy is still inside', () => {
  const out = resolveLiveExpectation(scheduled({
    headCommittedAt: '2019-01-01T00:00:00Z',
    deployRuns: [run({
      databaseId: 700,
      conclusion: 'failure',
      status: 'completed',
      createdAt: minutesBefore(3),
      updatedAt: minutesBefore(2),
    })],
  }));
  assert.equal(out.verdict, 'in-flight', 'age is floored by this head\'s first deploy run');
  assert.match(out.reason, /is 3 minutes old, inside the 30 minute grace period/);
});

// Flooring by the NEWEST run would report 3 minutes here and stay green
// for as long as someone kept pressing re-run.
test('retrying a deploy does not reset the grace period the head has already spent', () => {
  const out = resolveLiveExpectation(scheduled({
    headCommittedAt: '2019-01-01T00:00:00Z',
    deployRuns: [
      run({ databaseId: 700, conclusion: 'failure', status: 'completed', createdAt: minutesBefore(200), updatedAt: minutesBefore(190) }),
      run({ databaseId: 701, conclusion: 'failure', status: 'completed', createdAt: minutesBefore(3), updatedAt: minutesBefore(2) }),
    ],
  }));
  assert.equal(out.verdict, 'undeployed', 'the head first entered a release 200 minutes ago');
  assert.match(out.reason, /head for 200 minutes; latest deploy run 701 concluded failure/);
});

test('a commit younger than the grace period with no successful deploy is in-flight', () => {
  const out = resolveLiveExpectation(scheduled({ headCommittedAt: minutesBefore(12), deployRuns: [] }));
  assert.equal(out.verdict, 'in-flight');
  assert.match(out.reason, /12 minutes old, inside the 30 minute grace period/);
  const custom = resolveLiveExpectation(scheduled({ headCommittedAt: minutesBefore(12), graceMs: 5 * 60_000 }));
  assert.equal(custom.verdict, 'undeployed', 'a shorter grace period ends sooner');
});

test('a failed deploy of main head past the grace period is an undeployed divergence', () => {
  const out = resolveLiveExpectation(scheduled({
    deployRuns: [run({ databaseId: 555, conclusion: 'failure' })],
  }));
  assert.equal(out.verdict, 'undeployed');
  assert.equal(out.sha, HEAD);
  assert.equal(out.nonce, '');
  assert.match(out.reason, /main is ahead of the live build: no successful deploy of aaaa/);
  assert.match(out.reason, /latest deploy run 555 concluded failure/);
});

test('a cancelled deploy of main head reads as undeployed and names the cancellation', () => {
  const out = resolveLiveExpectation(scheduled({
    deployRuns: [
      run({ databaseId: 556, conclusion: 'cancelled', updatedAt: minutesBefore(60) }),
      run({ databaseId: 557, conclusion: 'cancelled', updatedAt: minutesBefore(35) }),
    ],
  }));
  assert.equal(out.verdict, 'undeployed');
  assert.match(out.reason, /latest deploy run 557 concluded cancelled/);
});

test('a successful deploy of an older commit only is still a divergence for main head', () => {
  const out = resolveLiveExpectation(scheduled({
    deployRuns: [run({ databaseId: 42, headSha: OLDER })],
  }));
  assert.equal(out.verdict, 'undeployed');
  assert.match(out.reason, /no deploy run for that commit was found; the newest deploy run 42 built bbbb/);
});

test('no deploy runs at all past the grace period is a divergence that says so', () => {
  const out = resolveLiveExpectation(scheduled({ deployRuns: [] }));
  assert.equal(out.verdict, 'undeployed');
  assert.match(out.reason, /no deploy run for main was found at all/);
});

test('resolveLiveExpectation rejects inputs it cannot judge', () => {
  assert.throws(() => resolveLiveExpectation({}), /eventName is required/);
  assert.throws(() => resolveLiveExpectation({ eventName: 'push' }), /unsupported event push/);
  assert.throws(() => resolveLiveExpectation(scheduled({ headSha: '' })), /headSha is required/);
  assert.throws(() => resolveLiveExpectation(scheduled({ now: 'soon' })), /now is not a parseable timestamp/);
  assert.throws(() => resolveLiveExpectation(scheduled({ headCommittedAt: null })), /headCommittedAt is not a parseable/);
});
