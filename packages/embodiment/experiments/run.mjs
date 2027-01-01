// npm run experiment -- <cloth|tissue|limbs|webgpu|all> [folder] [--quick]
// Compares ways to move and to draw the sample figure, and writes one JSON file for each experiment into the folder, `results` by
// default. Costs are measured in three runs, each in a process of its own. Not part of the package: nothing that ships imports it.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cpus, loadavg, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { webgpu } from './webgpu.mjs';

const HERE = import.meta.dirname;
const INTERFACE = resolve(HERE, '../../../companion-ui');
const SAMPLE = resolve(HERE, '../sample');
const SOLVER = join(INTERFACE, 'src/lib/embodiment/physics/solver.wasm');
const SEED = 7;
const RUNS = 3;
const NAMES = ['cloth', 'tissue', 'limbs', 'webgpu'];
const requireThere = createRequire(join(INTERFACE, 'package.json'));
const run = promisify(execFile);

const [name = '', ...rest] = process.argv.slice(2);
const quick = rest.includes('--quick');
const folder = resolve(rest.find(one => !one.startsWith('--')) ?? join(HERE, 'results'));
if (name !== 'all' && !NAMES.includes(name)) throw new Error(`Usage: node experiments/run.mjs <${NAMES.join('|')}|all> [folder] [--quick]`);
mkdirSync(folder, { recursive: true });
const scratch = mkdtempSync(join(tmpdir(), 'experiments-'));

const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const versionOf = name => JSON.parse(readFileSync(join(INTERFACE, 'node_modules', name, 'package.json'), 'utf8')).version;
/** What the numbers depend on. Nothing here says whose machine it is. */
const made = () => ({
  on: new Date().toISOString().slice(0, 10), quick, seed: SEED, runs: RUNS,
  machine: { processor: cpus()[0].model, threads: cpus().length, system: `${process.platform} ${release()}` },
  versions: { node: process.versions.node, v8: process.versions.v8, ...Object.fromEntries(['three', '@pixiv/three-vrm', '@dimforge/rapier3d-compat'].map(name => [name, versionOf(name)])) },
  files: { figure: digest(join(SAMPLE, 'figure.vrm')), solver: digest(SOLVER), rapier: digest(requireThere.resolve('@dimforge/rapier3d-compat')) },
});

async function bundle(entry, out, options) {
  const { build } = requireThere('esbuild');
  // What both sides import has to be the same three.js, and it lies with the interface.
  await build({ entryPoints: [join(HERE, entry)], outfile: out, bundle: true, format: 'esm', target: 'es2022', nodePaths: [join(INTERFACE, 'node_modules')], logLevel: 'error', ...options });
}

const median = values => values.toSorted((one, other) => one - other)[Math.floor(values.length / 2)];
/** Of several runs: the least typical cost, which the other work on the machine disturbed least, and the median of each number. */
const merged = spreads => ({ least: Math.min(...spreads.map(({ p50 }) => p50)), p50: median(spreads.map(({ p50 }) => p50)), p95: median(spreads.map(({ p95 }) => p95)) });

/** Everything once, and then the costs of what is worth comparing twice more. */
async function compared(name) {
  const main = join(scratch, 'main.mjs');
  await bundle('main.ts', main, { platform: 'node' });
  const load = [];
  const once = async (only) => {
    load.push(Math.round(loadavg()[0] * 10) / 10);
    const { stdout } = await run(process.execPath, [main, name, SAMPLE, SOLVER, String(SEED), quick ? 'quick' : 'full', ...only ? [JSON.stringify(only)] : []], { maxBuffer: 1 << 28 });
    return JSON.parse(stdout);
  };
  const first = await once();
  const foreign = first.results.filter(({ name }) => name.startsWith('Rapier'));
  const nearest = foreign.toSorted((one, other) => one.excess - other.excess)[0];
  const again = first.results.filter(one => !foreign.includes(one) || one === nearest || one === foreign[0]).map(({ name }) => name);
  const others = [];
  for (let count = 1; count < (quick ? 1 : RUNS); count += 1) others.push(await once(again));
  for (const result of first.results) {
    const all = [result, ...others.flatMap(({ results }) => results.filter(({ name }) => name === result.name))].map(({ cost }) => cost);
    result.cost = { runs: all.length, ...Object.fromEntries(Object.entries(result.cost).map(([part, value]) => [part, typeof value === 'object' && value ? merged(all.map(cost => cost[part])) : Number.isFinite(value) ? median(all.map(cost => cost[part])) : null])) };
  }
  return { ...first, nearestOfRapier: nearest?.name, load };
}

/** What a step costs in a browser on a processor slowed down as far as each profile says, and which sets are left to it. */
async function onProfiles(result) {
  const { chromium } = requireThere('@playwright/test');
  const page = join(scratch, 'page.js');
  await bundle('limbs-page.ts', page, { platform: 'browser', format: 'iife' });
  const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
  const profiles = {};
  try {
    for (const [profile, { slower, budget }] of Object.entries(result.profiles)) {
      const tab = await browser.newPage();
      await tab.addScriptTag({ path: page });
      const session = await tab.context().newCDPSession(tab);
      await session.send('Emulation.setCPUThrottlingRate', { rate: slower });
      const runs = [];
      for (let count = 0; count < (quick ? 1 : RUNS); count += 1) runs.push(await tab.evaluate(recorded => window.costs(recorded), result.recorded));
      // A slowed page stands still in turns, so only the mean says what a step costs there.
      const mean = Object.fromEntries(Object.keys(runs[0]).map(set => [set, Math.round(median(runs.map(one => one[set].mean)) * 1000) / 1000]));
      const stable = result.results.filter(({ misses, name }) => name !== 'nothing' && misses.every(miss => miss === 'costP95') && mean[name] <= budget);
      // The low profile keeps to the pose and to springs whatever it could do.
      profiles[profile] = { slower, budget, mean, stable: stable.map(({ name }) => name), largest: profile === 'low' ? 'nothing, by decision' : stable.toSorted((one, other) => other.points - one.points)[0]?.name ?? null };
      await tab.close();
    }
  } finally { await browser.close(); }
  return profiles;
}

for (const one of name === 'all' ? NAMES : [name]) {
  const provenance = made();
  let result;
  if (one === 'webgpu') {
    const load = Math.round(loadavg()[0] * 10) / 10;
    result = { ...await webgpu({ folder: scratch, sample: SAMPLE, quick, runs: quick ? 1 : RUNS }), load: [load] };
    console.log(`The pictures are in ${join(scratch, 'pictures')}.`);
  } else {
    result = await compared(one);
    if (one === 'limbs') {
      const profiles = await onProfiles(result);
      const { recorded: _, ...told } = result;
      result = { ...told, profiles };
    }
  }
  writeFileSync(join(folder, `${one}.json`), `${JSON.stringify({ experiment: one, ...provenance, ...result }, null, 1)}\n`);
  console.log(`${one}: written.`);
}
