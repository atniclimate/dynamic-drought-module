import { execFileSync } from 'node:child_process';

// The push filter in deploy.yml deliberately ignores only these paths.
export const PAGES_IGNORED_PATHS = Object.freeze([
  '*.md', 'tests/README.md', 'docs/**', 'planning/**', '.github/ISSUE_TEMPLATE/**',
]);

const publishablePaths = ['.', ...PAGES_IGNORED_PATHS.map((path) => `:(exclude,glob,top)${path}`)];

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

export function equivalentPagesCommits(head, cwd) {
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error('A full main commit SHA is required');
  const latest = git(['log', '-1', '--first-parent', '--format=%H', head, '--', ...publishablePaths], cwd);
  if (!latest) throw new Error(`No publishable Pages inputs found in ${head}`);
  const ignoredTail = git(['rev-list', '--first-parent', `${latest}..${head}`], cwd);
  return ignoredTail ? [...ignoredTail.split('\n'), latest] : [latest];
}

export function samePagesInputs(candidate, head, cwd) {
  return equivalentPagesCommits(head, cwd).includes(candidate);
}
