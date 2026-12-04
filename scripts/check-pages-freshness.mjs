import { execFileSync } from 'node:child_process';
import { samePagesInputs } from './lib/pages-inputs.mjs';

const main = 'refs/remotes/origin/main';
execFileSync('git', ['fetch', '--no-tags', 'origin', `+refs/heads/main:${main}`], { stdio: 'inherit' });
const head = execFileSync('git', ['rev-parse', '--verify', main], { encoding: 'utf8' }).trim();
const candidate = process.env.GITHUB_SHA;
if (!samePagesInputs(candidate, head)) {
  console.error(`::error::Main at ${head} superseded Pages candidate ${candidate}.`);
  process.exitCode = 1;
} else {
  console.log(`Pages candidate ${candidate} represents the publishable inputs of main at ${head}.`);
}
