// node tools/browsers.mjs [browser ...] [--full] [--renew] [--side N]
// Runs the browser tests in Playwright's own image, where every browser and the software that draws are of one version. The browsers
// are chromium, firefox, webkit, phone (WebKit as large as a phone, with fingers) and pictures (the fixed pictures, which only
// Chromium's own software draws); without any it takes firefox, webkit, phone and pictures. It runs what every browser has to
// show, and with --full everything else of the app, the stage and the world that Chromium goes through on every change.
// --renew takes the fixed pictures anew: look at them before you keep them. --side says how many containers run at once, usually 2.
// Needs Docker, and node_modules in companion-ui. Results lie in artifacts/browsers/<run>/, with the versions and a reason for
// everything that a browser cannot do.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { folderOf, from, INTERFACE, inTurns, newRun, provenance, REPOSITORY, table, worstOf, writeEvidence } from '../proof/evidence.mjs';
import { keep } from '../proof/tests.mjs';

const VERSION = 'v1.61.1';
const IMAGE = `psfn-embodiment-browsers:${VERSION}`;
const PRESENCE = ['embodiment-presence'];
/** Everything that is about one figure on one page, in parts of about the same length. */
const FULL = ['embodiment-app --shard=1/3', 'embodiment-app --shard=2/3', 'embodiment-app --shard=3/3', 'embodiment-stage', 'embodiment-editors', 'embodied-world', 'embodied-immersive'];
const SHARDS = 3;

const { values: { full, renew, side }, positionals } = parseArgs({ allowPositionals: true, options: { full: { type: 'boolean' }, renew: { type: 'boolean', default: false }, side: { type: 'string', default: '2' } } });
const ALL = ['firefox', 'webkit', 'phone', 'pictures'];
const KNOWN = ['chromium', ...ALL];
const browsers = positionals.length > 0 ? positionals : renew ? ['pictures'] : ALL;
const strange = browsers.filter(name => !KNOWN.includes(name));
if (strange.length > 0 || !(Number(side) > 0) || (renew && browsers.join() !== 'pictures')) {
  console.error(strange.length > 0 ? `There is no browser ${strange.join(', ')}. There are ${KNOWN.join(', ')}.` : renew ? '--renew is only for pictures.' : '--side takes a number.');
  process.exit(2);
}

const docker = (...args) => spawnSync('docker', args, { stdio: ['ignore', 'ignore', 'inherit'] }).status === 0;
/** Something that does not run says so once, and is no failure of her. */
function prepare() {
  const wanted = JSON.parse(readFileSync(join(INTERFACE, 'package.json'), 'utf8')).devDependencies['@playwright/test'];
  if (`v${wanted}` !== VERSION) return `The image has Playwright ${VERSION}, and companion-ui has ${wanted}.`;
  if (spawnSync('docker', ['version'], { stdio: 'ignore' }).status !== 0) return 'Docker does not answer.';
  return docker('build', '--quiet', '--tag', IMAGE, join(import.meta.dirname, 'browsers')) ? null : 'The image could not be built.';
}

const partsOf = browser => (browser === 'pictures' ? (renew ? ['embodiment-pictures'] : Array.from({ length: SHARDS }, (_, at) => `embodiment-pictures --shard=${at + 1}/${SHARDS}`))
  : browser === 'phone' || !full ? PRESENCE : [...PRESENCE, ...FULL])
  .map(what => ({ browser, what, name: `${browser}-${what.replaceAll(/[^a-z0-9]+/gu, '-')}` }));

const made = await provenance();
const run = newRun(made);
const folder = folderOf('browsers', run);

/** The files of the repository lie in the image where they lie here, so that reports name them alike. */
async function start({ browser, what, name }) {
  const out = join(folder, name);
  mkdirSync(out, { recursive: true });
  // Docker would make the folder itself, and then it would belong to root.
  const cache = join(INTERFACE, 'node_modules/.vite');
  mkdirSync(cache, { recursive: true });
  const environment = { BROWSERS: browser, BUILT: '1', PLAYWRIGHT_OUTPUT: '/out/traces', PLAYWRIGHT_JSON_OUTPUT_NAME: '/out/report.json', FORCE_COLOR: '0' };
  const code = await keep(join(out, 'log.txt'), 'docker', [
    'run', '--rm', '--init', '--ipc=host', '--cpus=6', `--user=${process.getuid()}:${process.getgid()}`, `--name=psfn-${run.toLowerCase()}-${name}`,
    ...Object.entries(environment).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    '--volume', `${out}:/out`, '--volume', `${REPOSITORY}:${REPOSITORY}`, '--mount', `type=tmpfs,destination=${cache},tmpfs-mode=1777`, '--workdir', INTERFACE,
    IMAGE, 'node', 'node_modules/@playwright/test/cli.js', 'test', ...what.split(' '), '--fully-parallel', '--workers=1', '--reporter=list,json',
    // She counts in real time, and a machine that draws by software and is busy may be too slow once. A picture is the same every time.
    ...browser === 'pictures' ? [] : ['--retries=1'], ...renew ? ['--update-snapshots=all'] : [],
  ]);
  const report = join(out, 'report.json');
  const tests = existsSync(report) ? read(JSON.parse(readFileSync(report, 'utf8')), out) : [];
  // A run that ended badly although each of its tests passed has lost something on the way.
  const state = tests.length === 0 ? 'blocked' : worstOf([...tests.map(one => one.outcome).filter(one => one !== 'unsupported'), ...code === 0 || tests.some(one => one.outcome === 'failed') ? [] : ['failed']]);
  const count = outcome => tests.filter(one => one.outcome === outcome).length;
  console.log(`${name}: ${count('passed')} of ${tests.length} passed${count('unsupported') > 0 ? `, ${count('unsupported')} unsupported` : ''}${tests.some(one => one.tries) ? `, ${tests.filter(one => one.tries).length} tried again` : ''}${state === 'passed' ? '' : `, ${state}`}`);
  return { browser, tests, state, log: from(folder, join(out, 'log.txt')), ...state === 'blocked' && { why: 'The tests could not be started.' } };
}

const wordsOf = error => (error?.message ?? '').replaceAll(/\u001b\[[0-9;]*m/gu, '').slice(0, 600);
const UNSUPPORTED = /^unsupported: /u;
/** What became of every test. One that a browser cannot do says why, and is neither passed nor failed. */
function read(report, out) {
  const found = [];
  const walk = ({ suites = [], specs = [] }, above = []) => {
    for (const suite of suites) walk(suite, suite.title === suite.file ? above : [...above, suite.title]);
    for (const { title, file, tests } of specs) for (const { results, annotations } of tests) {
      const last = results.at(-1);
      const notes = [...annotations, ...last?.annotations ?? []];
      const reason = notes.find(({ type, description }) => type === 'skip' && UNSUPPORTED.test(description ?? ''))?.description.replace(UNSUPPORTED, '');
      const outcome = last?.status === 'passed' ? 'passed' : last && last.status !== 'skipped' ? 'failed' : reason ? 'unsupported' : 'skipped';
      found.push({
        test: [...above, title].join(' › '), file, outcome, ms: last?.duration ?? 0, ...results.length > 1 && { tries: results.length, before: wordsOf(results[0].error) }, ...reason && { why: reason },
        ...last?.error && { why: wordsOf(last.error) },
        ...Object.fromEntries(['browser', 'drawn by', 'emulated'].flatMap((type) => { const note = notes.find(one => one.type === type)?.description; return note ? [[type, type === 'browser' ? JSON.parse(note) : note]] : []; })),
        ...last?.status === 'failed' && { traces: last.attachments.flatMap(({ path }) => (path ? [from(folder, path.replace(/^\/out/u, out))] : [])) },
      });
    }
  };
  walk(report);
  return found;
}

const why = prepare();
const results = [];
if (why) console.error(why);
else await inTurns(browsers.flatMap(partsOf).map(part => async () => { results.push(await start(part)); }), Number(side));
const checks = browsers.map((browser) => {
  const mine = results.filter(one => one.browser === browser);
  const tests = mine.flatMap(one => one.tests);
  return {
    id: browser, outcome: why ? 'blocked' : worstOf(mine.map(one => one.state)), ...why && { why },
    ...tests.find(one => one.browser)?.browser, ...tests.find(one => one['drawn by']) && { renderer: tests.find(one => one['drawn by'])['drawn by'] },
    retries: tests.filter(one => one.tries).length, unsupported: tests.filter(one => one.outcome === 'unsupported').map(({ test, why: reason }) => ({ test, why: reason })), tests, logs: mine.map(one => one.log),
  };
});
const outcome = worstOf(checks.map(one => one.outcome));
/** Only a run of everything in every one of them counts for the evidence of a milestone. */
const partial = !full || renew || ALL.some(name => !browsers.includes(name));
writeEvidence('browsers', run, made, {
  title: 'The app in the other browsers', outcome, partial, image: IMAGE, scope: full ? 'full' : 'presence',
  means: 'Drawn by software, and a phone is only a size with fingers here. This says what works, not how fast, and nothing about a real phone or another system. WebKit calls every machine an Apple GPU.', checks,
});
console.log(`\n${table([['browser', 'version', 'result', 'passed', 'unsupported'], ...checks.map(one => [one.id, one.version ?? '', one.outcome, one.tests.filter(test => test.outcome === 'passed').length, one.unsupported.length])])}\n\n${from(process.cwd(), join(folder, 'evidence.json'))}`);
process.exit(outcome === 'passed' ? 0 : 1);
