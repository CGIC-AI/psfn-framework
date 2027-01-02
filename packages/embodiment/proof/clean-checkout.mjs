// Shows that a commit works for somebody who has nothing but the repository: a checkout of its own, packages from the lockfiles, and
// then everything that `suite.mjs` runs before a milestone.
//
//   npm run clean-checkout -- [commit]     --quick   without what needs docker     --keep   leaves the checkout in place
//   --with-changes   also takes what no commit has yet. That tries this script out, and shows nothing about the commit
//
// The checkout is a clone that only reads from this one, in the folder for temporary files: no branch, worktree or setting here changes,
// and nothing that lies around here can help it. Logs and evidence lie in `artifacts/clean-checkout/<run>/`.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { folderOf, newRun, provenance, REPOSITORY, worstOf, writeEvidence } from './evidence.mjs';
import { suite, tell } from './suite.mjs';
import { keep } from './tests.mjs';

const { values: { quick, keep: stays, 'with-changes': changes }, positionals: [asked = 'HEAD'] } = parseArgs({
  allowPositionals: true, options: { quick: { type: 'boolean', default: false }, keep: { type: 'boolean', default: false }, 'with-changes': { type: 'boolean', default: false } },
});
const here = (...args) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: REPOSITORY, encoding: 'utf8', maxBuffer: 1 << 28 });
const commit = here('rev-parse', '--verify', `${asked}^{commit}`).trim();
const made = await provenance();
const run = newRun({ ...made, source: { commit } });
const folder = folderOf('clean-checkout', run);
const logs = join(folder, 'logs');
mkdirSync(logs);
// A short name, because some tools put sockets below it.
const checkout = mkdtempSync(join(process.env.TMPDIR?.length > 40 ? '/tmp' : tmpdir(), 'clean-'));
const checks = [];
/** Goes on only as long as everything before has worked. */
async function step(name, command, args, cwd = checkout) {
  if (checks.some(({ outcome }) => outcome !== 'passed')) { checks.push({ name, outcome: 'blocked', why: 'Something before it has failed.' }); return; }
  const began = performance.now();
  const code = await keep(join(logs, `${name}.txt`), command, args, { cwd });
  checks.push({ name, outcome: code === 0 ? 'passed' : 'failed', ms: Math.round(performance.now() - began), log: `logs/${name}.txt` });
  console.log(`${checks.at(-1).outcome}  ${name}`);
}

function bringChanges() {
  const files = (...kind) => here('ls-files', '-z', '--exclude-standard', ...kind).split('\0').filter(Boolean);
  for (const file of files('-m', '-o')) {
    if (!existsSync(join(REPOSITORY, file))) { rmSync(join(checkout, file), { force: true }); continue; }
    mkdirSync(dirname(join(checkout, file)), { recursive: true });
    copyFileSync(join(REPOSITORY, file), join(checkout, file));
  }
}

let source = { commit };
try {
  await step('clone', 'git', ['clone', '--quiet', '--shared', '--no-checkout', REPOSITORY, checkout], REPOSITORY);
  await step('checkout', 'git', ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', commit]);
  if (changes) bringChanges();
  // One after the other: both write into the same cache of npm.
  await step('packages', 'npm', ['ci', '--no-audit', '--no-fund']);
  await step('packages-of-companion-ui', 'npm', ['ci', '--no-audit', '--no-fund'], join(checkout, 'companion-ui'));
  await step('chromium', process.execPath, [join(checkout, 'companion-ui/node_modules/@playwright/test/cli.js'), 'install', 'chromium']);
  if (checks.every(({ outcome }) => outcome === 'passed')) {
    const theirs = await import(join(checkout, 'packages/embodiment/proof/evidence.mjs'));
    ({ source } = await theirs.provenance());
    checks.push(...await suite({ cwd: join(checkout, 'packages/embodiment'), logs, quick }));
  } else checks.push({ name: 'suite', outcome: 'blocked', why: 'Something before it has failed.' });
} finally {
  const outcome = worstOf(checks.map(one => one.outcome));
  writeEvidence('clean-checkout', run, { ...made, source }, { title: 'From a checkout of its own', outcome, partial: quick || changes, withChanges: changes, checks });
  // Only what this run has made itself.
  if (!stays) rmSync(checkout, { recursive: true, force: true });
  tell(checks);
  console.log(`${commit.slice(0, 12)}${changes ? ' with changes' : ''}: ${outcome}. ${folder}${stays ? `\nThe checkout: ${checkout}` : ''}`);
  process.exitCode = ['failed', 'blocked'].includes(outcome) ? 1 : 0;
}
