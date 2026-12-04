import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { equivalentPagesCommits, PAGES_IGNORED_PATHS, samePagesInputs } from '../scripts/lib/pages-inputs.mjs';

const workflow = (name) => parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
const validate = workflow('validate');
const full = "${{ needs.scope.outputs.mode == 'full' }}";

test('Validate keeps privacy and scope checks unconditional and requires all selected results', () => {
  // The default three pull request types, and ready_for_review for the full run.
  assert.deepEqual(validate.on.pull_request, { types: ['opened', 'synchronize', 'reopened', 'ready_for_review'] });
  const scope = validate.jobs.scope;
  assert.equal(scope.if, undefined);
  assert.equal(scope.steps[0].with['fetch-depth'], 2);
  for (const command of ['node .github/scripts/validation-scope.mjs', 'node --test .github/scripts/validation-scope.test.mjs', 'node scripts/check-public-tree.mjs']) {
    assert.equal(scope.steps.find((step) => step.run === command)?.if, undefined);
    assert(scope.steps.some((step) => step.run === command), command);
  }
  const final = validate.jobs.validate;
  assert.equal(final.name, 'Validate');
  assert.equal(final.if, '${{ !cancelled() }}');
  assert.deepEqual(final.needs, ['gate', 'landscape', 'scope', 'browser']);
  const result = final.steps.find((step) => step.run === 'node .github/scripts/validation-scope.mjs --verify');
  assert.equal(result.env.JOB_RESULTS, '${{ toJSON(needs) }}');
  assert.equal(result.if, undefined);
});

test('proxy-only validation has no application, terrain, landscape or browser work', () => {
  const gate = validate.jobs.gate;
  assert.equal(gate.if, "${{ needs.scope.outputs.mode == 'full' || needs.scope.outputs.mode == 'proxy' }}");
  for (const command of ['npm ci', 'npm exec tsc -- --version', 'npm run gate', 'npm --prefix workers/terrain ci', 'npm --prefix workers/terrain run typecheck', 'npm --prefix workers/terrain audit']) {
    assert.equal(gate.steps.find((step) => step.run === command)?.if, full, command);
  }
  for (const command of ['npm --prefix workers/proxy ci', 'npm --prefix workers/proxy run typecheck', 'npm --prefix workers/proxy audit']) {
    const step = gate.steps.find((entry) => entry.run === command);
    assert(step, command);
    assert.equal(step.if, undefined);
  }
  const focused = gate.steps.find((step) => step.run === 'node --test tests/worker-client-contract.test.mjs tests/worker-receipts.test.mjs');
  assert.equal(focused.if, "${{ needs.scope.outputs.mode == 'proxy' }}");
  assert.equal(validate.jobs.landscape.if, full);
  assert.equal(validate.jobs.landscape['runs-on'], 'windows-latest');
  assert.equal(validate.jobs.browser.if, "${{ needs.scope.outputs.mode == 'full' || needs.scope.outputs.mode == 'targeted' }}");
  assert.equal(validate.jobs.browser.with.specs, "${{ inputs.specs || '' }}");
  assert.match(validate['run-name'], /Targeted browser run.*not a landing run/);
});

test('a draft pull request runs the fast tier and says so; ready, a plain dispatch and the schedule run the full tier', () => {
  const fast = "github.event.pull_request.draft || inputs.tier == 'fast'";
  // A targeted dispatch is never fast (its collect job lists files without the grep).
  assert.equal(validate.jobs.browser.with.tier, `\${{ inputs.specs == '' && (${fast}) && 'fast' || 'full' }}`);
  const tier = validate.on.workflow_dispatch.inputs.tier;
  assert.deepEqual([tier.type, tier.options, tier.default], ['choice', ['full', 'fast'], 'full']);
  // The run name: targeted first, then fast, else GitHub's own.
  assert.ok(validate['run-name'].includes(`|| ((${fast}) && format('Fast run on {0}, not a landing run', github.head_ref || github.ref_name))`));
  const say = validate.jobs.validate.steps.find((step) => step.name === 'Say that this is a fast run');
  assert.equal(say.if, `\${{ inputs.specs == '' && needs.scope.outputs.mode == 'full' && (${fast}) }}`);
  assert.match(say.run, /::notice::Fast run: .*Not a landing run/);
  // The step that decides the result stays the last one, unconditional.
  assert.equal(validate.jobs.validate.steps.at(-1).run, 'node .github/scripts/validation-scope.mjs --verify');
  // Unchanged: one concurrency group per ref, a targeted run apart, superseded runs cancelled.
  assert.deepEqual(validate.concurrency, { group: "validate-${{ github.ref }}${{ inputs.specs != '' && '-targeted' || '' }}", 'cancel-in-progress': true });
  assert.deepEqual(validate.permissions, { contents: 'read' });
  // The schedule calls the browser suite with no inputs, and its tier falls back to full.
  const suite = workflow('browser-suite');
  assert.deepEqual(suite.on.schedule, [{ cron: '13 15 * * 1' }]);
  assert.equal(suite.on.workflow_call.inputs.tier.default, 'full');
  assert.equal(suite.jobs.plan.steps.find((step) => step.id === 'plan').env.TIER, "${{ inputs.tier || 'full' }}");
});

test('Pages has one main-only publisher, isolated concurrency, freshness and minimal permissions', () => {
  const deploy = workflow('deploy');
  assert.deepEqual(deploy.on.push.branches, ['main']);
  assert.deepEqual(deploy.on.push['paths-ignore'], PAGES_IGNORED_PATHS);
  assert.deepEqual(deploy.permissions, { contents: 'read' });
  assert.equal(deploy.concurrency, undefined);
  assert.deepEqual(deploy.jobs.deploy.concurrency, { group: 'ddm-pages-publish', queue: 'max' });
  assert.deepEqual(Object.keys(deploy.jobs), ['build', 'deploy']);
  for (const job of Object.values(deploy.jobs)) assert.equal(job.if, "${{ github.ref == 'refs/heads/main' }}");
  assert.deepEqual(deploy.jobs.build.permissions, { contents: 'read', pages: 'read' });
  assert.deepEqual(deploy.jobs.deploy.permissions, { contents: 'read', pages: 'write', 'id-token': 'write' });
  assert.deepEqual(deploy.jobs.deploy.needs, ['build']);
  const steps = deploy.jobs.deploy.steps;
  assert.equal(steps[0].with['fetch-depth'], 0);
  const freshness = 'node scripts/check-pages-freshness.mjs';
  const publishSteps = steps.filter((step) => step.run === freshness || step.uses?.startsWith('actions/deploy-pages@'));
  assert.deepEqual(publishSteps.map((step) => step.run || step.id), [freshness, 'deployment', freshness, 'deployment_retry']);
  assert.equal(publishSteps[2].if, publishSteps[3].if);
  const publishers = readdirSync(new URL('../.github/workflows/', import.meta.url)).filter((file) => {
    return /uses: actions\/deploy-pages@/.test(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8'));
  });
  assert.deepEqual(publishers, ['deploy.yml']);
});

test('Pages freshness follows first-parent publishable inputs through a docs-only tail', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'ddm-pages-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Pages fixture');
  git('config', 'user.email', 'pages-fixture@example.invalid');
  const commit = (files, content) => {
    for (const file of files) {
      const path = join(cwd, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
    git('add', '--', ...files);
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', content);
    return git('rev-parse', 'HEAD');
  };

  const live = commit(['index.html'], 'first build');
  const docs = commit(['README.md', 'docs/sub/guide.md', 'planning/data.json', 'tests/README.md', '.github/ISSUE_TEMPLATE/bug.yml'], 'ignored');
  assert.deepEqual(equivalentPagesCommits(docs, cwd), [docs, live]);
  assert.equal(samePagesInputs(live, docs, cwd), true);

  git('switch', '-qc', 'feature');
  const side = commit(['public/data/README.md'], 'shipped docs');
  git('switch', '-q', 'main');
  git('-c', 'commit.gpgsign=false', 'merge', '-q', '--no-ff', 'feature', '-m', 'merge shipped docs');
  const merged = git('rev-parse', 'HEAD');
  assert.deepEqual(equivalentPagesCommits(merged, cwd), [merged]);
  assert.equal(samePagesInputs(side, merged, cwd), false);
  assert.equal(samePagesInputs(live, merged, cwd), false);

  const changed = commit(['index.html'], 'next build');
  const reverted = commit(['index.html'], 'first build');
  assert.equal(samePagesInputs(changed, reverted, cwd), false);
  assert.equal(samePagesInputs(live, reverted, cwd), false);
});

test('live proof follows deployment independently and Chromium provisioning remains bounded', () => {
  const live = workflow('verify-live');
  assert.deepEqual(live.on.workflow_run.workflows, ['Build and deploy DDM to GitHub Pages']);
  assert.match(live.jobs.verify.if, /head_branch == 'main'/);
  assert.match(live.jobs.verify.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(live.jobs.verify.if, /head_repository\.full_name == github\.repository/);
  assert.match(live.jobs.verify.if, /workflow_run\.path == '\.github\/workflows\/deploy\.yml'/);
  assert.match(live.jobs.verify.if, /workflow_run\.event == 'push'/);
  assert.match(live.jobs.verify.if, /workflow_run\.event == 'workflow_dispatch'/);
  assert.deepEqual(live.jobs.verify.concurrency, { group: 'verify-live-main', queue: 'max' });
  const steps = live.jobs.verify.steps;
  assert.equal(steps[0].with.ref, '${{ github.sha }}');
  assert(steps.findIndex((step) => step.id === 'policy') < steps.findIndex((step) => step.id === 'align'));
  assert.match(steps.find((step) => step.id === 'verify').run, /evaluateVerificationReceipt/);
  const action = parse(readFileSync(new URL('../.github/actions/playwright-chromium/action.yml', import.meta.url), 'utf8'));
  assert(action.runs.steps.some((step) => step.run === 'timeout 600 bash ./.github/actions/playwright-chromium/install-deps.sh'));
  assert.equal(action.runs.steps.find((step) => step.uses?.startsWith('actions/cache/save@')).if, "steps.playwright-cache.outputs.cache-hit != 'true' && github.ref == 'refs/heads/main'");
});

test('live compares recheck only a uniquely observed alternative SHA and nonce from the resolved builds', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'ddm-live-compare-retry-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const steps = workflow('verify-live').jobs.verify.steps;
  const target = steps.find((step) => step.id === 'retry-target');
  const retry = steps.find((step) => step.id === 'retry');
  assert.match(target.if, /github\.event_name != 'workflow_run'/);
  assert.equal(target.env.LIVE_BUILDS, '${{ steps.expect.outputs.builds }}');
  assert.match(retry.run, /--expect-sha "\$RETRY_SHA"/);
  assert.match(retry.run, /--expect-nonce "\$RETRY_NONCE"/);
  const program = target.run.split('\n').slice(1, -2).join('\n');
  const sha = 'a'.repeat(40);
  const otherSha = 'b'.repeat(40);
  const pinned = { sha, nonce: '41' };
  const eligible = { sha: otherSha, nonce: '42' };
  const builds = [{ sha, nonces: ['41'] }, { sha: otherSha, nonces: ['42', '43'] }];
  const base = 'https://example.test/';
  const failed = ['stamp:embed'];
  const receipt = { mode: 'deep', base, expectSha: sha, expectNonce: '41', diverged: true,
    failed, checks: [{ name: failed[0], ok: false }], assetStamp: pinned };
  const cases = [
    { boots: [pinned, eligible], output: `sha=${otherSha}\nnonce=42\nmode=deep\n` },
    { boots: [eligible, { sha, nonce: '42' }] },
    { boots: [{ sha: 'c'.repeat(40), nonce: '42' }] },
    { boots: [{ sha: otherSha, nonce: '99' }] },
    { boots: [eligible, { sha: otherSha, nonce: '43' }] },
    { boots: [pinned] },
    { boots: [eligible], exit: '0' },
  ];
  const lib = readFileSync(new URL('../scripts/lib/live-receipts.mjs', import.meta.url));
  writeFileSync(join(cwd, 'ddm-live-receipts.mjs'), lib);
  for (const { boots, output = '', exit = '1' } of cases) {
    writeFileSync(join(cwd, 'live-receipt.json'), JSON.stringify({ ...receipt, boots }));
    writeFileSync(join(cwd, 'output'), '');
    execFileSync(process.execPath, ['--input-type=module', '-e', program], {
      cwd, windowsHide: true, timeout: 10_000,
      env: { ...process.env, RUNNER_TEMP: cwd, BASE_URL: base, DEPLOY_SHA: sha,
        DEPLOY_RUN_NONCES: '41', LIVE_BUILDS: JSON.stringify(builds), DEEP_EXIT: exit,
        DEEP_OUTCOME: 'success', GITHUB_OUTPUT: 'output' },
    });
    assert.equal(readFileSync(join(cwd, 'output'), 'utf8'), output);
  }
  const original = JSON.stringify({ ...receipt, boots: [eligible] });
  writeFileSync(join(cwd, 'live-receipt.json'), original);
  mkdirSync(join(cwd, '.ddm-live-proof'));
  writeFileSync(join(cwd, '.ddm-live-proof', 'verify-live.mjs'), `
    import { writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const value = (key) => args[args.indexOf(key) + 1];
    writeFileSync(value('--out'), JSON.stringify({ sha: value('--expect-sha'), nonce: value('--expect-nonce') }));
  `);
  const bash = process.platform === 'win32'
    ? join(execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim(), '../../../bin/bash.exe')
    : 'bash';
  writeFileSync(join(cwd, 'output'), '');
  execFileSync(bash, ['-c', retry.run], {
    cwd, windowsHide: true, timeout: 10_000,
    env: { ...process.env, BASE_URL: base, PREVIOUS_RECEIPT: '', RETRY_SHA: otherSha,
      RETRY_NONCE: '42', RETRY_MODE: 'deep', RUN_URL_PREFIX: `${base}runs`,
      GITHUB_ENV: 'environment', GITHUB_STEP_SUMMARY: 'summary', GITHUB_OUTPUT: 'output' },
  });
  assert.equal(readFileSync(join(cwd, 'initial-live-receipt.json'), 'utf8'), original);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'live-receipt.json'), 'utf8')), eligible);
  assert.match(readFileSync(join(cwd, 'environment'), 'utf8'), new RegExp(`^DEPLOY_SHA=${otherSha}$`, 'm'));
  assert.equal(readFileSync(join(cwd, 'output'), 'utf8'), 'exit_code=0\n');
});

test('a later same-commit deployment first observed by a boot supersedes the earlier proof', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'ddm-live-successor-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const sha = 'a'.repeat(40);
  writeFileSync(join(cwd, 'live-receipt.json'), JSON.stringify({
    assetStamp: { sha, nonce: '41' }, boots: [{ sha, nonce: '41' }, { sha, nonce: '42' }],
  }));
  const step = workflow('verify-live').jobs.verify.steps.find((item) => item.id === 'fresh');
  const script = step.run.replaceAll('${{ github.repository }}', 'owner/repo');
  const bash = process.platform === 'win32'
    ? join(execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim(), '../../../bin/bash.exe')
    : 'bash';
  const mock = `
    gh() {
      case "$2" in
        */branches/main) echo "$DEPLOY_SHA" ;;
        */actions/runs/42) echo "$RUN_JSON" ;;
        *) return 1 ;;
      esac
    }
    # Native Windows jq writes CRLF, while the workflow runs on Linux.
    jq() { command jq "$@" | tr -d '\\r'; return "\${PIPESTATUS[0]}"; }
  `;
  for (const [updated, current] of [['2026-10-01T10:00:00Z', 'true'], ['2026-10-01T12:00:00Z', 'false']]) {
    const run = { workflow_id: 5, head_sha: sha, head_branch: 'main', head_repository: { full_name: 'owner/repo' },
      event: 'workflow_dispatch', conclusion: 'success', updated_at: updated };
    writeFileSync(join(cwd, 'output'), '');
    execFileSync(bash, ['-c', mock + script], {
      cwd, windowsHide: true, timeout: 10_000,
      env: { ...process.env, GITHUB_REPOSITORY: 'owner/repo', DEPLOY_SHA: sha, DEPLOY_RUN_ID: '41',
        TRIGGER_WORKFLOW_ID: '5', TRIGGER_FINISHED: '2026-10-01T11:00:00Z', RUN_JSON: JSON.stringify(run), GITHUB_OUTPUT: 'output' },
    });
    assert.match(readFileSync(join(cwd, 'output'), 'utf8'), new RegExp(`^current=${current}$`, 'm'));
  }
});

test('snapshot refresh retries a missed Pages dispatch before resolving its issue', async (t) => {
  const steps = workflow('refresh-snapshots').jobs.refresh.steps;
  const dispatch = steps.find((step) => step.name === 'Dispatch Pages for the committed snapshot');
  const recovery = steps.find((step) => step.name === 'Recover Pages dispatch and close refresh issues');
  assert.equal(dispatch.if, "steps.snapshot.outputs.changed == 'true'");
  assert.equal(recovery.if, 'success()');
  assert.equal(recovery.env.SNAPSHOT_CHANGED, '${{ steps.snapshot.outputs.changed }}');
  assert(steps.indexOf(dispatch) < steps.indexOf(recovery));

  const context = { repo: { owner: 'owner', repo: 'repo' } };
  const incident = { number: 7, body: '<!-- ddm-snapshot-refresh -->' };
  const unrelated = [{ ...incident, number: 8, pull_request: {} }, { number: 9, body: 'Other issue' }];
  const cases = [
    { name: 'unchanged with no owned issue', changed: false, open: unrelated, expected: [] },
    { name: 'unchanged after a failed dispatch', changed: false, open: [...unrelated, incident], expected: ['dispatch', 'comment', 'close'] },
    { name: 'unchanged with another dispatch failure', changed: false, open: [incident], fail: true, expected: ['dispatch'] },
    { name: 'changed with an owned issue', changed: true, open: [incident], expected: ['dispatch', 'comment', 'close'] },
  ];
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const runDispatch = new AsyncFunction('github', 'context', dispatch.with.script);
  const runRecovery = new AsyncFunction('github', 'context', 'process', recovery.with.script);

  for (const { name, changed, open, fail, expected } of cases) {
    await t.test(name, async () => {
      const calls = [];
      const listForRepo = () => {};
      const github = {
        paginate: async (list, params) => {
          assert.equal(list, listForRepo);
          assert.deepEqual(params, { ...context.repo, state: 'open', labels: 'snapshot-refresh-failed', per_page: 100 });
          return open;
        },
        rest: {
          actions: {
            createWorkflowDispatch: async (params) => {
              calls.push('dispatch');
              assert.deepEqual(params, { ...context.repo, workflow_id: 'deploy.yml', ref: 'main' });
              if (fail) throw new Error('dispatch failed');
            },
          },
          issues: {
            listForRepo,
            createComment: async ({ issue_number }) => {
              assert.equal(issue_number, incident.number);
              calls.push('comment');
            },
            update: async (params) => {
              assert.deepEqual(params, { ...context.repo, issue_number: incident.number, state: 'closed' });
              calls.push('close');
            },
          },
        },
      };
      if (changed) await runDispatch(github, context);
      const result = runRecovery(github, context, { env: { SNAPSHOT_CHANGED: String(changed) } });
      if (fail) await assert.rejects(result, /dispatch failed/);
      else await result;
      assert.deepEqual(calls, expected);
    });
  }
});
