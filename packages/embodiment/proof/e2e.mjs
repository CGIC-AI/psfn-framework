// The journeys of a person through the built app, the stage and the world, in Chromium.
//
//   npm run test:e2e      --only app   some of them    --browsers 2   so many at once    --retries 1   once more what has failed, which the evidence says
//
// Pages are built and served on this computer. Of what fails a trace and a picture stay in `artifacts/e2e/<run>/traces`.
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { folderOf, from, inTurns, newRun, provenance, table, worstOf, writeEvidence } from './evidence.mjs';
import { browse, KINDS } from './tests.mjs';

/** The fixed pictures are the same only where the same software draws them, so `tools/browsers.mjs` has them in its image. */
const ELSEWHERE = 'embodiment-pictures.spec.ts';
/** The app has most journeys, so they go in parts. */
const SHARDS = { 'embodiment-app.spec.ts': 3, 'embodiment-stage.spec.ts': 2 };

const partsOf = only => readdirSync(KINDS.browser.folder).filter(file => /^embod(?:iment|ied)-.*\.spec\.ts$/u.test(file) && file !== ELSEWHERE && (!only || file.includes(only))).flatMap((file) => {
  const count = SHARDS[file] ?? 1;
  return Array.from({ length: count }, (_, at) => ({ name: `${file.replace('.spec.ts', '')}${count > 1 ? `-${at + 1}` : ''}`, args: [file, ...count > 1 ? ['--fully-parallel', '--workers', '1', '--shard', `${at + 1}/${count}`] : []] }));
});
/** One that its own file leaves out has not passed. */
const stateOf = outcome => (outcome === 'passed' ? 'passed' : outcome === 'skipped' ? 'skipped' : 'failed');

export async function journeys({ only, browsers = 2, retries = 0, tell = console.log } = {}) {
  const made = await provenance();
  const run = newRun(made);
  const folder = folderOf('e2e', run);
  for (const name of ['logs', 'traces']) mkdirSync(join(folder, name), { recursive: true });
  const checks = [];
  await inTurns(partsOf(only).map(({ name, args }) => async () => {
    const began = performance.now();
    const tests = await browse(name, [...args, '--retries', String(retries)], folder);
    checks.push(...tests?.map(({ title, outcome, ms, why, traces, tries }) => ({ name: title, in: name, outcome: stateOf(outcome), ms, retries: tries - 1, ...why && { why }, ...traces.length > 0 && { traces: traces.map(file => from(folder, file)) } }))
      ?? [{ name, outcome: 'blocked', why: 'The journeys could not be started.' }]);
    tell(`${name}: ${tests?.filter(({ outcome }) => outcome === 'passed').length ?? 0} of ${tests?.length ?? '?'} passed, ${Math.round((performance.now() - began) / 1000)} s`);
  }), browsers);
  const outcome = worstOf(checks.map(one => one.outcome));
  writeEvidence('e2e', run, made, { title: 'The journeys in Chromium', outcome, partial: only !== undefined, checks, retries: checks.reduce((sum, { retries: again = 0 }) => sum + again, 0) });
  return { outcome, checks, folder };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { only: { type: 'string' }, browsers: { type: 'string', default: '2' }, retries: { type: 'string', default: '0' } } });
  const { outcome, checks, folder } = await journeys({ only: values.only, browsers: Number(values.browsers), retries: Number(values.retries) });
  const open = checks.filter(one => one.outcome !== 'passed' || one.retries > 0);
  if (open.length > 0) console.log(table([['journey', 'outcome', 'again', 'why'], ...open.map(one => [one.name, one.outcome, one.retries ?? 0, one.why ?? ''])]));
  console.log(`${checks.length - open.length} of ${checks.length} passed at the first try. ${folder}`);
  process.exitCode = outcome === 'passed' ? 0 : 1;
}
