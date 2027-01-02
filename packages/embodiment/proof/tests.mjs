// Runs tests by file and title, and knows when one of them is missing or was left out.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { INTERFACE, PACKAGE } from './evidence.mjs';

const VITEST = join(INTERFACE, 'node_modules/vitest/vitest.mjs');
const PLAYWRIGHT = join(INTERFACE, 'node_modules/@playwright/test/cli.js');
/** Where the tests of each kind lie, and which configuration they run with. */
export const KINDS = {
  engine: { folder: join(INTERFACE, 'src/lib/embodiment'), root: INTERFACE, config: join(INTERFACE, 'vitest.config.ts') },
  app: { folder: join(PACKAGE, 'app/src'), config: join(PACKAGE, 'app/vitest.config.ts') },
  contracts: { folder: join(PACKAGE, 'contracts'), config: join(PACKAGE, 'contracts/vitest.config.ts') },
  numbers: { folder: join(PACKAGE, 'proof/numbers'), config: join(PACKAGE, 'proof/numbers/vitest.config.ts') },
  node: { folder: PACKAGE },
  browser: { folder: join(INTERFACE, 'e2e'), browser: true },
};
export const fileOf = ({ kind, file }) => join(KINDS[kind].folder, file);

/** What stands in a title for something that differs from one variant to the next. */
const VARIANT = /%[sdifjo]|\$\{[^}]*\}/u;
const escaped = text => text.replaceAll(/[.*+?^${}()|[\]\\/]/gu, '\\$&');
const patternOf = title => title.split(VARIANT).map(escaped).join('.+');
/** Whether a title in a report is the one that was named, or a variant of it. */
export const fits = (named, found) => new RegExp(`^${patternOf(named)}$`, 'u').test(found);
/** Whether the file has a test of this name, without running anything. */
export function exists(test) {
  const file = fileOf(test);
  // In a file a quote within a title has a backslash before it.
  return existsSync(file) && readFileSync(file, 'utf8').replaceAll(/\\(['"`])/gu, '$1').includes(test.title);
}

/** Starts a program, keeps what it says in a file, and gives back how it ended. */
export function keep(log, command, args, { cwd = PACKAGE, env = {} } = {}) {
  return new Promise((done) => {
    // Straight into the file, so that it can be read meanwhile, and after a run that was cut off.
    const out = openSync(log, 'w');
    const end = (code) => { closeSync(out); done(code); };
    spawn(command, args, { cwd, env: { ...process.env, FORCE_COLOR: '0', ...env }, stdio: ['ignore', out, out] })
      .once('error', (error) => { writeSync(out, String(error)); end(1); }).once('exit', (code) => { end(code ?? 1); });
  });
}

const line = text => text?.replaceAll(/\u001b\[[0-9;]*m/gu, '').split('\n').find(one => one.trim() !== '')?.slice(0, 400) ?? '';
function readVitest(report) {
  return report.testResults.flatMap(({ name, assertionResults }) => assertionResults.map(({ title, status, duration, failureMessages }) => (
    { file: resolve(name), title, outcome: status, ms: Math.round(duration ?? 0), ...failureMessages.length > 0 && { why: line(failureMessages[0]) } })));
}
function readPlaywright(report) {
  const found = [];
  const walk = ({ suites = [], specs = [] }) => {
    suites.forEach(walk);
    for (const { title, file, tests } of specs) for (const { results, projectName } of tests) {
      const last = results.at(-1);
      found.push({
        file: join(KINDS.browser.folder, file), title, outcome: last?.status ?? 'skipped', ms: last?.duration ?? 0, tries: Math.max(1, results.length), ...projectName && { browser: projectName },
        ...last?.error && { why: line(last.error.message) }, traces: last?.attachments.flatMap(({ name, path }) => (path && ['trace', 'screenshot'].includes(name) ? [path] : [])) ?? [],
      });
    }
  };
  walk(report);
  return found;
}

const readNode = report => report.split('\n').filter(Boolean).map(text => JSON.parse(text)).map(({ why, ...one }) => ({ ...one, ...why && { why: line(why) } }));

// Some tools put sockets into the folder for temporary files, and the name of a socket has to be short.
export const TEMPORARY = { TMPDIR: process.env.TMPDIR?.length > 40 ? '/tmp' : tmpdir() };
/** Runs journeys in a browser, on pages that are built. Gives back what became of each, or null when none could be started. */
export async function browse(name, args, folder) {
  const report = join(folder, 'logs', `${name}.json`);
  await keep(join(folder, 'logs', `${name}.txt`), process.execPath, [PLAYWRIGHT, 'test', '--config', join(INTERFACE, 'playwright.config.ts'), ...args, '--reporter', 'json'],
    { cwd: INTERFACE, env: { ...TEMPORARY, BUILT: '1', PLAYWRIGHT_OUTPUT: join(folder, 'traces', name), PLAYWRIGHT_JSON_OUTPUT_NAME: report } });
  return existsSync(report) ? readPlaywright(JSON.parse(readFileSync(report, 'utf8'))) : null;
}

/**
 * Runs the named tests of one kind, and of one file where that is a browser. Gives back every test that the report knows, or
 * null when there is no report, because nothing could be started. `folder` takes logs, numbers and traces.
 */
async function runTogether(kind, tests, folder, attempt) {
  const { root, config, browser } = KINDS[kind];
  const name = `${browser ? basename(tests[0].file, '.spec.ts') : kind}${attempt > 1 ? `-again-${attempt - 1}` : ''}`;
  const report = join(folder, 'logs', `${name}.json`);
  const files = [...new Set(tests.map(fileOf))];
  const titles = `(?:${[...new Set(tests.map(({ title }) => patternOf(title)))].join('|')})$`;
  const env = { ...TEMPORARY, PROOF_OUT: join(folder, 'numbers') };
  if (browser) return browse(name, [...files, '-g', titles], folder);
  if (kind === 'node') {
    const reporter = ['--test-reporter', join(PACKAGE, 'proof/reporter.mjs'), '--test-reporter-destination', report];
    await keep(join(folder, 'logs', `${name}.txt`), process.execPath, ['--test', ...reporter, '--test-name-pattern', `/^${titles.slice(0, -1)}$/u`, ...files], { env });
  } else {
    await keep(join(folder, 'logs', `${name}.txt`), process.execPath, [VITEST, 'run', ...root ? ['--root', root] : [], '--config', config, ...files, '-t', titles, '--reporter', 'json', '--outputFile', report], { cwd: INTERFACE, env });
  }
  if (!existsSync(report)) return null;
  const text = readFileSync(report, 'utf8');
  return kind === 'node' ? readNode(text) : readVitest(JSON.parse(text));
}

/** What became of one named test. One that is not there, or that its own file leaves out, has failed. */
export function verdict({ kind, file, title, count = 1 }, report) {
  if (report === null) return { outcome: 'blocked', why: 'The tests could not be started.', variants: 0, ms: 0, traces: [] };
  const mine = report.filter(one => one.file === fileOf({ kind, file }) && fits(title, one.title));
  const ran = mine.filter(({ outcome }) => !['skipped', 'pending', 'todo', 'disabled'].includes(outcome));
  const bad = ran.filter(({ outcome }) => outcome !== 'passed');
  const why = ran.length < count ? (mine.length > ran.length ? 'It was left out by its own file.' : mine.length === 0 ? 'There is no such test.' : `Only ${ran.length} of ${count} variants ran.`) : bad[0]?.why ?? (bad.length > 0 ? bad[0].outcome : null);
  return { outcome: why === null ? 'passed' : 'failed', ...why !== null && { why }, variants: ran.length, ms: mine.reduce((sum, { ms }) => sum + ms, 0), traces: bad.flatMap(({ traces = [] }) => traces) };
}

export const keyOf = ({ kind, file, title }) => `${kind} ${file} ${title}`;
/** Runs all of the tests, those without a browser first, and again what has failed if `retries` says so. Every attempt is kept. */
export async function runTests(tests, { folder, browsers = 2, retries = 0, tell = () => undefined }) {
  for (const name of ['logs', 'numbers', 'traces']) mkdirSync(join(folder, name), { recursive: true });
  const attempts = new Map([...new Map(tests.map(test => [keyOf(test), test]))].map(([key, test]) => [key, { test, tries: [] }]));
  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    const open = [...attempts.values()].filter(({ tries }) => tries.at(-1)?.outcome !== 'passed').map(({ test }) => test);
    const groups = Map.groupBy(open, ({ kind, file }) => (KINDS[kind].browser ? `${kind} ${file}` : kind));
    const go = async ([group, members]) => {
      const began = performance.now();
      const report = await runTogether(members[0].kind, members, folder, attempt);
      for (const test of members) attempts.get(keyOf(test)).tries.push(verdict(test, report));
      tell(`${group}: ${members.filter(test => attempts.get(keyOf(test)).tries.at(-1).outcome === 'passed').length} of ${members.length} passed, ${Math.round((performance.now() - began) / 1000)} s`);
    };
    const [fast, slow] = [[...groups].filter(([, [{ kind }]]) => !KINDS[kind].browser), [...groups].filter(([, [{ kind }]]) => KINDS[kind].browser)];
    const turn = async (queue) => { for (let one = queue.shift(); one; one = queue.shift()) await go(one); };
    // Side by side: what needs no browser one after the other, and a few browsers.
    await Promise.all([turn(fast), ...Array.from({ length: browsers }, () => turn(slow))]);
  }
  return new Map([...attempts].map(([key, { tries }]) => [key, tries]));
}
