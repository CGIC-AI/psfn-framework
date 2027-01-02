// Goes through golden paths (G01 to G15) and tasks (M0-01 to M7-03), and writes for each what came of it.
//
//   npm run replay -- G04 [M2-01 …] | all | tasks      --list         only says what belongs to them, and whether it is there
//   --retries 1    what has failed once more, which the evidence says    --no-browser   leaves out what needs one, as `skipped`
//   --browsers 2   so many at once
import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ARTIFACTS, evidenceOf, folderOf, from, newRun, provenance, requireThere, table, worstOf, writeEvidence } from './evidence.mjs';
import { SCENARIOS, TASKS } from './scenarios.mjs';
import { exists, fileOf, keyOf, KINDS, runTests } from './tests.mjs';

const SEED = 7;
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const ITEMS = [...SCENARIOS, ...TASKS];

/** What the words on the command line stand for. */
export function chosen(words) {
  const ids = words.flatMap(word => (word === 'all' ? ITEMS : word === 'golden' ? SCENARIOS : word === 'tasks' ? TASKS : [{ id: word.toUpperCase() }]).map(({ id }) => id));
  return [...new Set(ids)].map((id) => {
    const item = ITEMS.find(one => one.id === id);
    if (!item) throw new Error(`There is no ${id}. There are G01 to G15, M0-01 to M7-03, golden, tasks and all.`);
    return item;
  });
}
/** A task is only as good as the golden paths that it is part of. */
export const checksOf = ({ checks, covers = [] }) => [...checks, ...covers.flatMap(id => SCENARIOS.find(one => one.id === id).checks.map(check => ({ ...check, name: `${id}: ${check.name}` })))];

/** What is shown elsewhere counts only when it was shown with these very sources, and in full. */
export function elsewhere(id, sources, root = ARTIFACTS) {
  const [newest] = evidenceOf(id, root).filter(({ source, partial }) => source.sources === sources && !partial);
  return newest ? { outcome: newest.outcome, evidence: `${id}/${newest.run}/evidence.json` } : { outcome: 'skipped', why: `Nothing in ${id}/ shows this for these sources in full.` };
}

/** What became of one check, from every attempt at its tests. */
export function judge(check, attempts, { sources, browser = true, root }) {
  if (check.device) return { name: check.name, outcome: 'pending-device', needs: check.device };
  if (check.evidence) return { name: check.name, ...elsewhere(check.evidence, sources, root) };
  const shown = check.tests.map((test) => {
    const tries = attempts.get(keyOf(test));
    const id = { test: `${test.kind}: ${test.file}`, title: test.title };
    if (!tries) return { ...id, outcome: 'skipped', why: browser ? 'It was not run.' : 'It needs a browser, and this run has none.' };
    const { traces, ...last } = tries.at(-1);
    return { ...id, ...last, retries: tries.length - 1, ...tries.length > 1 && { before: tries.slice(0, -1).map(({ outcome, why }) => ({ outcome, why })) } };
  });
  return { name: check.name, outcome: worstOf(shown.map(({ outcome }) => outcome)), tests: shown };
}

/** The numbers that the tests of a golden path have written, and the smallest trace of what went wrong. */
export function numbersOf(id, folder) {
  const files = readdirSync(folder).filter(file => file.startsWith(`${id}-`));
  const traces = files.filter(file => file.endsWith('.trace.json')).map(file => join(folder, file)).sort((a, b) => statSync(a).size - statSync(b).size);
  for (const larger of traces.slice(1)) unlinkSync(larger);
  return { numbers: files.filter(file => file.endsWith('.metrics.json')).map(file => json(join(folder, file))), trace: traces[0] };
}

/** With what the journeys look: what their files say about window and quality. */
function views(tests) {
  const files = [...new Set(tests.filter(({ kind }) => KINDS[kind].browser).map(fileOf))];
  const texts = files.map(file => readFileSync(file, 'utf8')).join('\n');
  const sizes = [...texts.matchAll(/width: (\d{3,4}), height: (\d{3,4})/gu)].map(([, width, height]) => `${width}x${height}`);
  const profiles = [...texts.matchAll(/quality: '(light|high|ultra)'/gu)].map(([, name]) => ({ light: 'low', high: 'standard', ultra: 'high' })[name]);
  return files.length > 0 ? { viewports: [...new Set(['1280x720', ...sizes])], profiles: [...new Set(profiles)] } : { viewports: [], profiles: [] };
}
async function drawnWith() {
  const { chromium } = requireThere('@playwright/test');
  const browser = await chromium.launch({ args: ['--disable-gpu'] });
  try {
    const page = await browser.newPage();
    const gpu = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      const names = gl?.getExtension('WEBGL_debug_renderer_info');
      return gl ? String(gl.getParameter(names ? names.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : 'none';
    });
    return { name: `Chromium ${browser.version()}`, gpu };
  } finally { await browser.close(); }
}

export async function replay(items, { retries = 0, browsers = 2, browser = true, tell = console.log } = {}) {
  const began = performance.now();
  const checks = new Map(items.map(item => [item.id, checksOf(item)]));
  const wanted = [...checks.values()].flat().flatMap(({ tests = [] }) => tests).filter(({ kind }) => browser || !KINDS[kind].browser);
  const made = await provenance();
  const run = newRun(made);
  const folder = folderOf('replay', run);
  const surface = browser && wanted.some(({ kind }) => KINDS[kind].browser) ? await drawnWith().catch(error => ({ name: 'none', gpu: 'none', why: String(error).slice(0, 200) })) : null;
  const attempts = await runTests(wanted, { folder, browsers, retries, tell });
  const results = items.map(({ id, title, covers }) => {
    const judged = checks.get(id).map(check => judge(check, attempts, { sources: made.source.sources, browser }));
    const mine = checks.get(id).flatMap(({ tests = [] }) => tests);
    const { numbers, trace } = numbersOf(id, join(folder, 'numbers'));
    const outcome = worstOf(judged.map(({ outcome: one }) => one));
    const own = join(ARTIFACTS, id, run);
    const tries = mine.flatMap(test => attempts.get(keyOf(test)) ?? []);
    const traces = [...new Set([...trace ? [trace] : [], ...tries.flatMap(({ traces: files }) => files)])].map(file => from(own, file));
    writeEvidence(id, run, made, {
      title, ...covers && { covers }, ...!browser && { partial: true }, outcome, seed: SEED, browser: surface, ...views(mine),
      ms: mine.reduce((sum, test) => sum + (attempts.get(keyOf(test))?.at(-1).ms ?? 0), 0),
      retries: judged.flatMap(({ tests = [] }) => tests).reduce((sum, { retries: again = 0 }) => sum + again, 0),
      checks: judged, open: judged.filter(({ outcome: one }) => one !== 'passed').map(({ name, outcome: one }) => `${one}: ${name}`),
      numbers, logs: from(own, join(folder, 'logs')), traces,
    });
    return { id, title, outcome, judged };
  });
  writeFileSync(join(folder, 'summary.json'), `${JSON.stringify({ run, seconds: Math.round((performance.now() - began) / 1000), outcomes: Object.fromEntries(results.map(({ id, outcome }) => [id, outcome])) }, null, 1)}\n`);
  return { run, results, folder };
}

const say = (items) => {
  const rows = items.flatMap(item => item.checks.flatMap(({ name, tests: some, device, evidence }) => (some
    ? some.map(test => [item.id, name, exists(test) ? 'there' : 'MISSING', `${test.kind}: ${test.file}: ${test.title}`])
    : [[item.id, name, device ? 'pending-device' : 'elsewhere', device ?? evidence]])));
  console.log(table([['', 'check', '', 'shown by'], ...rows]));
  return rows.some(([,, state]) => state === 'MISSING') ? 1 : 0;
};

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, allowNegative: true, options: { list: { type: 'boolean' }, retries: { type: 'string', default: '0' }, browsers: { type: 'string', default: '2' }, browser: { type: 'boolean', default: true } } });
  if (positionals.length === 0) { console.error('Which one? For example: npm run replay -- G04'); process.exit(2); }
  const items = chosen(positionals);
  if (values.list) process.exit(say(items));
  const { results, folder } = await replay(items, { retries: Number(values.retries), browsers: Number(values.browsers), browser: values.browser });
  // What a task has from a golden path is told once, there, where that one is run as well.
  const told = new Set(results.map(({ id }) => `${id}: `));
  for (const { id, judged } of results) for (const { name, outcome, tests = [], why, needs } of judged) if (outcome !== 'passed' && !told.has(name.slice(0, 5))) console.log(`${id}  ${outcome}  ${name}${needs ? ` (${needs})` : ''}${why ? ` (${why})` : ''}${tests.filter(one => one.outcome !== 'passed').map(({ title, why: reason }) => `\n       ${title}: ${reason}`).join('')}`);
  console.log(table([['', 'outcome', 'checks passed', ''], ...results.map(({ id, title, outcome, judged }) => [id, outcome, `${judged.filter(one => one.outcome === 'passed').length} of ${judged.length}`, title])]));
  console.log(`Evidence: ${folder}`);
  // Only what was tried and went wrong is an error. What waits for a device says so, and is no success either.
  process.exitCode = results.some(({ outcome }) => ['failed', 'blocked'].includes(outcome)) ? 1 : 0;
}
