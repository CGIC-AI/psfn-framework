import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inFront, judge, quantiles } from './bench/judge.mjs';
import { INTERFACE, PACKAGE, provenance, REPOSITORY, STATES, worstOf } from './evidence.mjs';
import { chosen, checksOf, judge as judgeCheck, numbersOf } from './replay.mjs';
import { SCENARIOS, TASKS } from './scenarios.mjs';
import { entryOf } from './summary.mjs';
import { exists, keyOf, verdict } from './tests.mjs';

const json = file => JSON.parse(readFileSync(file, 'utf8'));

test('a whole is as good as its worst part, and nothing at all is no success', () => {
  for (const state of STATES.slice(0, -1)) assert.equal(worstOf(['passed', state, 'passed']), state);
  assert.equal(worstOf(['skipped', 'failed', 'pending-device']), 'failed');
  assert.equal(worstOf(['passed', 'passed']), 'passed');
  assert.equal(worstOf([]), 'skipped');
});

test('every golden path and every task of the plan is there, and each test that they name as well', () => {
  const two = number => String(number).padStart(2, '0');
  assert.deepEqual(SCENARIOS.map(({ id }) => id), Array.from({ length: 15 }, (_, at) => `G${two(at + 1)}`));
  assert.deepEqual(TASKS.map(({ id }) => id), Object.entries({ M0: 3, M1: 4, M2: 3, M3: 4, M4: 3, M5: 3, M6: 3, M7: 3 }).flatMap(([id, count]) => Array.from({ length: count }, (_, at) => `${id}-${two(at + 1)}`)));
  const named = [...SCENARIOS, ...TASKS].flatMap(({ checks }) => checks).flatMap(({ tests = [] }) => tests);
  assert.deepEqual(named.filter(one => !exists(one)).map(keyOf), []);
  assert.deepEqual(TASKS.flatMap(({ covers }) => covers).filter(id => !SCENARIOS.some(one => one.id === id)), []);
  for (const item of [...SCENARIOS, ...TASKS]) assert.ok(checksOf(item).length > 0, item.id);
  assert.deepEqual(chosen(['g04', 'G04']).map(({ id }) => id), ['G04']);
  assert.throws(() => chosen(['G16']), /no G16/u);
});

test('a test that is gone, left out by its own file, or in too few variants has failed', () => {
  const named = { kind: 'numbers', file: 'posing.test.ts', title: 'a hand, at %i Hz', count: 2 };
  const file = join(PACKAGE, 'proof/numbers/posing.test.ts');
  const at = (title, outcome = 'passed') => ({ file, title, outcome, ms: 1 });
  assert.equal(verdict(named, [at('a hand, at 30 Hz'), at('a hand, at 60 Hz')]).outcome, 'passed');
  for (const [report, why] of [
    [[], /no such test/u], [[at('a hand, at 30 Hz')], /1 of 2/u], [[at('a hand, at 30 Hz'), at('a hand, at 60 Hz', 'skipped')], /left out/u],
    [[at('a hand, at 30 Hz'), { ...at('a hand, at 60 Hz', 'failed'), why: 'too far' }], /too far/u], [[at('a hand, at 30 Hz'), { ...at('a hand, at 60 Hz'), file: 'elsewhere' }], /1 of 2/u],
  ]) {
    const { outcome, why: said } = verdict(named, report);
    assert.equal(outcome, 'failed');
    assert.match(said, why);
  }
  assert.equal(verdict(named, null).outcome, 'blocked');
});

test('a check keeps every attempt, and what was not run or needs a device has not passed', () => {
  const one = { kind: 'engine', file: 'a.test.ts', title: 'a' };
  const from = attempts => judgeCheck({ name: 'it', tests: [one] }, new Map(attempts ? [[keyOf(one), attempts]] : []), { sources: 's' });
  const again = from([{ outcome: 'failed', why: 'late', traces: [] }, { outcome: 'passed', traces: [] }]);
  assert.equal(again.outcome, 'passed');
  assert.deepEqual([again.tests[0].retries, again.tests[0].before], [1, [{ outcome: 'failed', why: 'late' }]]);
  assert.equal(from(null).outcome, 'skipped');
  assert.equal(judgeCheck({ name: 'it', device: 'a phone' }, new Map(), { sources: 's' }).outcome, 'pending-device');
});

test('what another command shows counts only in full and with the same sources', () => {
  const root = mkdtempSync(join(tmpdir(), 'proof-'));
  try {
    const shown = sources => judgeCheck({ name: 'it', evidence: 'bench-low' }, new Map(), { sources, root }).outcome;
    const write = (run, more) => {
      mkdirSync(join(root, 'bench-low', run), { recursive: true });
      writeFileSync(join(root, 'bench-low', run, 'evidence.json'), JSON.stringify({ schema: 'psfn.evidence/1', id: 'bench-low', run, source: { sources: 'now' }, outcome: 'passed', ...more }));
    };
    assert.equal(shown('now'), 'skipped');
    write('1', { partial: true });
    assert.equal(shown('now'), 'skipped');
    write('2', {});
    assert.equal(shown('now'), 'passed');
    assert.equal(shown('later'), 'skipped');
    write('3', { outcome: 'failed' });
    assert.equal(shown('now'), 'failed');
    assert.equal(entryOf(SCENARIOS[0], root).status, 'skipped');
  } finally { rmSync(root, { recursive: true }); }
});

test('of several traces only the smallest stays, with the numbers of every rate', () => {
  const folder = mkdtempSync(join(tmpdir(), 'proof-'));
  try {
    for (const [name, size] of [['G04-a-30.trace.json', 50], ['G04-a-90.trace.json', 5], ['G05-a-30.trace.json', 1]]) writeFileSync(join(folder, name), 'x'.repeat(size));
    for (const rate of [30, 90]) writeFileSync(join(folder, `G04-a-${rate}.metrics.json`), JSON.stringify({ rate }));
    const { numbers, trace } = numbersOf('G04', folder);
    assert.deepEqual([numbers.map(({ rate }) => rate), trace], [[30, 90], join(folder, 'G04-a-90.trace.json')]);
    assert.deepEqual([existsSync(join(folder, 'G04-a-30.trace.json')), existsSync(join(folder, 'G05-a-30.trace.json'))], [false, true]);
  } finally { rmSync(folder, { recursive: true }); }
});

test('evidence says from which sources, packages, figures and machine it is, and whose home it was made in it does not', async () => {
  const root = mkdtempSync(join(tmpdir(), 'proof-'));
  try {
    const made = await provenance();
    assert.match(made.source.commit, /^[0-9a-f]{40}$/u);
    assert.match(made.source.sources, /^[0-9a-f]{64}$/u);
    assert.equal(typeof made.source.dirty, 'boolean');
    assert.equal(Object.keys(made.locks).length, 3);
    // One that is gone would be left out without a word.
    assert.equal(Object.keys(made.fixtures).length, 6);
    assert.ok(made.device.processor && made.runtime.three);
    const script = `const { writeEvidence } = await import(${JSON.stringify(join(PACKAGE, 'proof/evidence.mjs'))}); writeEvidence('G04', 'one', {}, { why: ${JSON.stringify(`${REPOSITORY}/a.ts and ${homedir()}/b`)} });`;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ARTIFACTS: root } });
    assert.equal(json(join(root, 'G04/one/evidence.json')).why, '<repository>/a.ts and <home>/b');
  } finally { rmSync(root, { recursive: true }); }
});

const COLUMNS = ['at', 'interval', 'steps', 'dropped', 'simulationMs', 'drawMs', 'gpuMs', 'level'];
const STEADY = 1000 / 60;
/** A run with a picture every `interval` milliseconds. */
const measured = ({ interval = STEADY, soak = 900, ...more } = {}) => ({
  warm: 120, soak, hurried: false, columns: COLUMNS, hidden: [], start: { heap: 10 }, end: { heap: 12 }, counted: [{ at: 5, heap: 30 }],
  pictures: Array.from({ length: Math.floor(soak * 1000 / interval) }, (_, at) => [at * interval / 1000, interval, 1, 0, 1, 1, 2, 0]),
  level: { changes: [{ at: 0, level: 0 }], lowestSustained: 0 }, errors: [], broken: null, stuckAt: [], played: [{ at: 1, what: 'sit', done: true, seconds: 1 }], saves: [{ revision: 3, found: 3 }], revision: 3, ...more,
});
const paced = Array.from({ length: 100 }, () => STEADY);
const outcomes = (run, options = {}) => judge(run, { paced, ...options }).criteria.map(({ outcome }) => outcome);

test('the bench passes a steady run and names whatever a bad one does', () => {
  const good = judge(measured(), { paced, reopened: { revision: 3 } });
  assert.ok(good.long);
  assert.deepEqual([...new Set(good.criteria.map(({ outcome }) => outcome))], ['passed']);
  assert.deepEqual([good.resources.heap, good.window, good.compositor], [{ start: 10, end: 12, most: 30 }, 300, 'unavailable']);
  const [PACE, SHARE, TIME, CRASH, HELD, ENDED, SAVED] = [0, 1, 2, 3, 4, 5, 6];
  const bad = (run, options) => outcomes(run, options).flatMap((outcome, at) => (outcome === 'passed' ? [] : [at]));
  assert.deepEqual(bad(measured({ interval: 21 })), [SHARE, TIME]);
  assert.deepEqual(bad(measured(), { crashed: 'gone' }), [CRASH]);
  assert.deepEqual(bad(measured({ stuckAt: [60] })), [HELD]);
  assert.deepEqual(bad(measured({ played: [{ at: 1, what: 'sit', done: false, seconds: 9 }] })), [ENDED]);
  assert.deepEqual(bad(measured({ saves: [{ revision: 3, found: 2 }] })), [SAVED]);
  assert.deepEqual(bad(measured(), { reopened: { revision: 2 } }), [SAVED]);
  // A browser that does not keep the rate itself shows nothing about the stage.
  assert.deepEqual(bad(measured(), { paced: paced.map(() => 0.1) }), [PACE, SHARE, TIME]);
  assert.equal(judge(measured({ soak: 60 }), { paced }).long, false);
});

test('the time in which nobody looked is taken out and written down', () => {
  const run = measured({ soak: 90 });
  const away = { from: 30, to: 60 };
  const pictures = run.pictures.filter(([at]) => at < 30 || at > 60);
  const back = pictures.findIndex(([at]) => at > 60);
  pictures[back] = [pictures[back][0], 30_000, 1, 0, 1, 1, 2, 0];
  const { whole, excluded } = judge({ ...run, pictures, hidden: [away] }, { paced });
  assert.deepEqual(excluded, [{ from: 30, seconds: 30 }]);
  assert.ok(whole.share > 0.99 && whole.interval.most < 17);
  assert.equal(inFront([{ at: 61, interval: 30_000 }, { at: 62, interval: 16 }], [away]).length, 1);
  assert.deepEqual(quantiles(Array.from({ length: 100 }, (_, at) => at + 1)), { p50: 50, p95: 95, p99: 99, most: 100 });
});

test('the package asks for exactly the versions that the lockfile has', () => {
  const { peerDependencies } = json(join(PACKAGE, 'package.json'));
  const { packages } = json(join(INTERFACE, 'package-lock.json'));
  assert.deepEqual(peerDependencies, Object.fromEntries(Object.keys(peerDependencies).map(name => [name, packages[`node_modules/${name}`].version])));
  for (const name of Object.keys(peerDependencies)) assert.equal(json(join(INTERFACE, 'node_modules', name, 'package.json')).version, peerDependencies[name]);
});

test('every command of the plan is there, and nothing of a run comes into the repository', () => {
  const { scripts, files } = json(join(PACKAGE, 'package.json'));
  for (const name of ['dev', 'contracts:check', 'check', 'test:e2e', 'replay', 'peer', 'bench', 'desktop:build']) assert.ok(scripts[name], name);
  assert.ok(files.every(file => !file.startsWith('proof')));
  assert.match(readFileSync(join(REPOSITORY, '.gitignore'), 'utf8'), /^\/artifacts\/$/mu);
});
