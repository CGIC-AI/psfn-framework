// Writes down in the repository what the evidence in `artifacts/` says: one page for each milestone with its tasks, one for the golden
// paths, and the same for machines in `ledger.json`. Nobody edits these by hand.
//
//   npm run evidence      --check   only says whether every task and golden path has its place there
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ARTIFACTS, evidenceOf, REPOSITORY, worstOf } from './evidence.mjs';
import { elsewhere } from './replay.mjs';
import { SCENARIOS, TASKS } from './scenarios.mjs';

const PAGES = join(REPOSITORY, 'docs/evidence');
const MILESTONES = { M0: 'Foundation', M1: 'Presence without a network', M2: 'Poses', M3: 'Actions and controllers', M4: 'Things and forces', M5: 'Clothes', M6: 'Worlds', M7: 'Devices and distribution' };
/** In words for a page. Only the first is a success. */
const WORDS = { passed: 'passed', failed: 'failed', blocked: 'blocked', skipped: 'not run yet', unsupported: 'not possible on this host', 'pending-device': 'waits for a device' };

/** What the newest full run says of one of them. What another command shows is looked up again, because it may have come later. */
export function entryOf({ id, title, covers }, root = ARTIFACTS) {
  const [newest] = evidenceOf(id, root).filter(({ partial }) => !partial);
  const entry = { id, title, ...covers && { scenarios: covers }, evidence: `artifacts/${id}/<run>/evidence.json` };
  if (!newest) return { ...entry, status: 'skipped', open: ['skipped: nobody has run it yet'] };
  const byName = new Map(evidenceNames(id).map(([name, what]) => [name, what]));
  const checks = newest.checks.map(check => (byName.has(check.name) ? { ...check, ...elsewhere(byName.get(check.name), newest.source.sources, root) } : check));
  return {
    ...entry, status: worstOf(checks.map(({ outcome }) => outcome)), run: newest.run, commit: newest.source.commit, dirty: newest.source.dirty, sources: newest.source.sources,
    passed: checks.filter(({ outcome }) => outcome === 'passed').length, checks: checks.length, retries: newest.retries,
    open: checks.filter(({ outcome }) => outcome !== 'passed').map(({ name, outcome, needs, why }) => `${outcome}: ${name}${needs ? ` (${needs})` : why && outcome !== 'skipped' ? ` (${why})` : ''}`),
  };
}
/** The checks of one of them that another command shows, by the names that they have in its evidence. */
function evidenceNames(id) {
  const own = (item, before = '') => item.checks.flatMap(({ name, evidence }) => (evidence ? [[`${before}${name}`, evidence]] : []));
  const item = [...SCENARIOS, ...TASKS].find(one => one.id === id);
  return [...own(item), ...(item.covers ?? []).flatMap(one => own(SCENARIOS.find(scenario => scenario.id === one), `${one}: `))];
}

const NOTE = '<!-- Written by `npm run evidence` in packages/embodiment from the evidence of the last full run. Do not edit. -->';
/** A golden path may say why it is open once, and a task that it belongs to then only names it. */
function section({ id, title, scenarios, status, run, commit, dirty, passed, checks, retries, open }) {
  const own = open.filter(text => !/^[\w-]+: G\d\d: /u.test(text));
  const through = [...new Set(open.flatMap(text => /^[\w-]+: (G\d\d): /u.exec(text)?.[1] ?? []))];
  return [
    `## ${id} · ${title}`, '',
    `**${WORDS[status]}**${checks ? ` · ${passed} of ${checks} checks passed` : ''}${retries ? ` · ${retries} tried again` : ''}`, '',
    ...scenarios?.length ? [`Golden paths: ${scenarios.join(', ')}.`, ''] : [],
    ...own.length > 0 ? ['Open:', '', ...own.map((text) => { const at = text.indexOf(': '); return `- ${text.slice(at + 2)}: ${WORDS[text.slice(0, at)]}`; }), ''] : [],
    ...through.length > 0 ? [`Open in the golden paths ${through.join(', ')}. See [there](golden-paths.md).`, ''] : [],
    `Evidence: \`artifacts/${id}/${run ?? '<run>'}/evidence.json\`${commit ? `, commit \`${commit.slice(0, 12)}\`${dirty ? ' with changes that were not committed yet' : ''}` : ''}.`, '',
  ];
}
const page = (title, words, entries) => `${[`# ${title}`, '', NOTE, '', words, '', ...entries.flatMap(section)].join('\n').trimEnd()}\n`;

export function pages(root = ARTIFACTS) {
  const [golden, tasks] = [SCENARIOS, TASKS].map(items => items.map(item => entryOf(item, root)));
  const how = 'Every check names the tests that show it in `packages/embodiment/proof/scenarios.mjs`. A check that was not run, or that needs a device, never counts as passed.';
  return {
    'golden-paths.md': page('Golden paths', `\`npm run replay -- G04\` in \`packages/embodiment\` goes through one of them again. ${how}`, golden),
    ...Object.fromEntries(Object.entries(MILESTONES).map(([id, title]) => [`${id}.md`, page(`${id} · ${title}`, `\`npm run replay -- ${id}-01\` in \`packages/embodiment\` goes through a task again. ${how}`, tasks.filter(task => task.id.startsWith(id)))])),
    'ledger.json': `${JSON.stringify({ schema: 'psfn.evidence-ledger/1', states: Object.keys(WORDS), scenarios: golden, tasks }, null, 1)}\n`,
  };
}

if (import.meta.main) {
  const { values: { check } } = parseArgs({ options: { check: { type: 'boolean', default: false } } });
  const ids = [...SCENARIOS, ...TASKS].map(({ id }) => id);
  if (check) {
    const { scenarios, tasks } = JSON.parse(readFileSync(join(PAGES, 'ledger.json'), 'utf8'));
    const missing = ids.filter(id => ![...scenarios, ...tasks].some(one => one.id === id));
    console.log(missing.length > 0 ? `Not in the ledger: ${missing.join(', ')}. Run npm run evidence.` : `All ${ids.length} have their place.`);
    process.exit(missing.length > 0 ? 1 : 0);
  }
  mkdirSync(PAGES, { recursive: true });
  const written = pages();
  for (const [file, text] of Object.entries(written)) writeFileSync(join(PAGES, file), text);
  const { scenarios, tasks } = JSON.parse(written['ledger.json']);
  for (const { id, status, title } of [...scenarios, ...tasks]) console.log(`${id.padEnd(6)} ${WORDS[status].padEnd(26)} ${title}`);
}
