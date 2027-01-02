// Everything that is run before a milestone, in parts that do not wait for each other.
//
//   npm run milestone      --quick   leaves out the other browsers and the program for the desktop, which need docker
//
// One line drives browsers and one does not, so that no more than two browsers draw at once. Long runs of the bench are not in
// it: they need a computer that does nothing else. See `bench.mjs`.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ARTIFACTS, folderOf, newRun, PACKAGE, provenance, table, worstOf, writeEvidence } from './evidence.mjs';
import { keep } from './tests.mjs';

/** `docker` parts are `unsupported` where there is none. */
const QUIET = [
  { name: 'check', args: ['proof/check.mjs', '--without', 'packed'] },
  { name: 'contracts', args: ['contracts/check.mjs'] },
  { name: 'desktop', args: ['desktop/build.mjs'], docker: true },
  { name: 'desktop-journeys', args: ['desktop/test.mjs'], docker: true, after: 'desktop' },
  { name: 'release', args: ['proof/release.mjs'] },
];
const DRAWING = [
  // She has to be on time there, which she is not while other browsers draw.
  { name: 'package', args: ['proof/check.mjs', '--only', 'packed'] },
  { name: 'e2e', args: ['proof/e2e.mjs', '--browsers', '2', '--retries', '1'] },
  { name: 'browsers', args: ['tools/browsers.mjs', '--full', '--side', '1'], docker: true },
];
/** Last, because it looks at what the others have shown. */
const REPLAY = { name: 'replay', args: ['proof/replay.mjs', 'all', '--browsers', '2', '--retries', '1'] };

/** Runs all of it on the package in `folder`, and gives back what became of each part. */
export async function suite({ cwd = PACKAGE, logs, quick = false, env = {} }) {
  const docker = spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0;
  const results = [];
  const part = async ({ name, args, docker: needs, after }) => {
    const before = results.find(one => one.name === after);
    const left = needs && quick ? { outcome: 'skipped', why: '--quick' } : needs && !docker ? { outcome: 'unsupported', why: 'There is no docker.' }
      : before && before.outcome !== 'passed' ? { outcome: 'blocked', why: `It needs ${after}.` } : null;
    const began = performance.now();
    const log = join(logs, `${name}.txt`);
    const code = left ? null : await keep(log, process.execPath, args, { cwd, env: { ARTIFACTS, ...env } });
    results.push({ name, ...left ?? { outcome: code === 0 ? 'passed' : 'failed', log: `logs/${name}.txt` }, ms: Math.round(performance.now() - began) });
    console.log(`${results.at(-1).outcome}  ${name}, ${Math.round(results.at(-1).ms / 1000)} s`);
  };
  const line = async (parts) => { for (const one of parts) await part(one); };
  await Promise.all([line(QUIET), line(DRAWING)]);
  await part(REPLAY);
  return results;
}
export const tell = checks => console.log(`\n${table([['part', 'outcome', 'seconds', 'why'], ...checks.map(({ name, outcome, ms = 0, why = '' }) => [name, outcome, Math.round(ms / 1000), why])])}\n`);

if (import.meta.main) {
  const { values: { quick } } = parseArgs({ options: { quick: { type: 'boolean', default: false } } });
  const made = await provenance();
  const run = newRun(made);
  const folder = folderOf('milestone', run);
  const logs = join(folder, 'logs');
  if (!existsSync(logs)) mkdirSync(logs);
  const checks = await suite({ logs, quick });
  const outcome = worstOf(checks.map(one => one.outcome));
  writeEvidence('milestone', run, made, { title: 'Everything before a milestone', outcome, partial: quick, checks });
  tell(checks);
  console.log(folder);
  process.exitCode = ['failed', 'blocked'].includes(outcome) ? 1 : 0;
}
