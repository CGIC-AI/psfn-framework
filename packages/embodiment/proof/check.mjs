// Everything that has to hold before a change goes anywhere: what may load what, style, types, contracts, tests and builds.
//
//   npm run check      --only contracts   the parts with this word in their name, or with one of several between commas
//   --without packed   all but those, and with `engine` all but what the gates of companion-ui run anyway
//
// The parts run side by side. Logs and evidence lie in `artifacts/check/<run>/`.
import { mkdirSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { folderOf, freePort, INTERFACE, inTurns, newRun, PACKAGE, provenance, table, worstOf, writeEvidence } from './evidence.mjs';
import { keep, TEMPORARY } from './tests.mjs';

const tool = (folder, path) => join(folder, 'node_modules', path);
const [ESLINT, TSC, VITEST, VITE] = ['eslint/bin/eslint.js', 'typescript/bin/tsc', 'vitest/vitest.mjs', 'vite/bin/vite.js'].map(path => tool(INTERFACE, path));

/** What runs `alone` lets her act in a browser that draws in software, where she needs the processor to be on time. `engine` parts are about the stage in companion-ui, whose own gates run them too. Which folder may load which is a test of the stage. */
const partsIn = folder => [
  { name: 'style of companion-ui', engine: true, args: [ESLINT, '.'], cwd: INTERFACE },
  { name: 'types of companion-ui', engine: true, args: [TSC, '--noEmit'], cwd: INTERFACE },
  { name: 'tests and boundaries of the stage', engine: true, args: [VITEST, 'run', 'src/lib/embodiment', '--maxWorkers', '8'], cwd: INTERFACE },
  { name: 'style of the package', args: [ESLINT, '--config', join(INTERFACE, 'eslint.config.js'), '.'] },
  { name: 'contracts and types of the package', args: ['contracts/check.mjs'] },
  { name: 'tests of the app', args: [VITEST, 'run', '--config', 'app/vitest.config.ts'] },
  { name: 'golden paths in numbers', args: [VITEST, 'run', '--config', 'proof/numbers/vitest.config.ts'] },
  { name: 'every task has its place in the ledger', args: ['proof/summary.mjs', '--check'] },
  { name: 'tests of sample, tools, peer and proof', args: ['--test', 'sample/*.test.mjs', 'tools/*.test.mjs', 'peer/*.test.mjs', 'experiments/*.test.mjs', 'proof/*.test.mjs'] },
  { name: 'the app is built', args: [VITE, 'build', '--config', 'app/vite.config.ts', '--outDir', join(folder, 'app'), '--emptyOutDir'] },
  { name: 'the package is packed and works elsewhere', args: ['verify.mjs'], port: true, alone: true },
];

export async function check({ without = [], only = null } = {}) {
  const made = await provenance();
  const run = newRun(made);
  const folder = folderOf('check', run);
  mkdirSync(join(folder, 'logs'), { recursive: true });
  const named = name => only === null || only.some(word => name.includes(word));
  const all = partsIn(folder);
  const parts = all.filter(({ name, engine }) => named(name) && !without.some(word => (word === 'engine' ? engine : name.includes(word))));
  const PORT = String(await freePort(18485));
  const checks = [];
  const tasks = wanted => wanted.map(({ name, args, cwd = PACKAGE, port }) => async () => {
    const began = performance.now();
    const log = join('logs', `${name.replaceAll(/\W+/gu, '-')}.txt`);
    const code = await keep(join(folder, log), process.execPath, args, { cwd, env: { ...TEMPORARY, ...port && { PORT } } });
    checks.push({ name, outcome: code === 0 ? 'passed' : 'failed', ms: Math.round(performance.now() - began), log });
    console.log(`${code === 0 ? 'passed' : 'FAILED'}  ${name}, ${Math.round((performance.now() - began) / 1000)} s`);
  });
  await inTurns(tasks(parts.filter(({ alone }) => !alone)), Math.max(2, Math.min(5, Math.floor(cpus().length / 4))));
  await inTurns(tasks(parts.filter(({ alone }) => alone)), 1);
  const skipped = all.filter(one => !parts.includes(one)).map(({ name }) => ({ name, outcome: 'skipped' }));
  const outcome = worstOf(checks.map(one => one.outcome));
  writeEvidence('check', run, made, { title: 'Everything without journeys', outcome, partial: skipped.length > 0, checks: [...checks, ...skipped] });
  return { outcome, checks: [...checks, ...skipped], folder };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { without: { type: 'string' }, only: { type: 'string' } } });
  const { outcome, checks, folder } = await check({ without: values.without?.split(',') ?? [], only: values.only?.split(',') ?? null });
  console.log(`\n${table([['part', 'outcome', 'log'], ...checks.map(one => [one.name, one.outcome, one.log ?? ''])])}\n\n${folder}`);
  process.exitCode = outcome === 'passed' ? 0 : 1;
}
