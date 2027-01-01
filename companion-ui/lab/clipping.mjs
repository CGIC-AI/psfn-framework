// node lab/clipping.mjs <result.json> <model> [motions] [physics=on] [every=0.3]   Plays the motions of the running lab without drawing
// them and measures in millimetres how deep hands, arms and hair lie in her. Give an older result as BEFORE to see both.
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const [file, model, wanted, ...options] = process.argv.slice(2);
if (!file || !model) throw new Error('Needs a file for the result and a model.');
const origin = process.env.LAB_ORIGIN ?? 'http://127.0.0.1:18431';
const { motions } = await (await fetch(`${origin}/companion-ui/lab-avatar/manifest.json`)).json();
const ids = wanted && wanted !== 'all' ? wanted.split(',') : motions.map(({ id }) => id);
const pages = Math.min(ids.length, Number(process.env.PAGES ?? 12));
const before = process.env.BEFORE ? JSON.parse(await readFile(process.env.BEFORE, 'utf8')) : [];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/google-chrome', headless: true });
const rows = [];
try {
  await Promise.all(Array.from({ length: pages }, async (_, at) => {
    const page = await browser.newPage();
    const failed = new Promise((_, reject) => { page.on('pageerror', reject); });
    if (process.env.TIMES) page.on('console', message => { if (message.type() === 'info') console.log(message.text()); });
    const mine = ids.filter((_, index) => index % pages === at);
    const query = new URLSearchParams([['model', model], ['motions', mine.join(',')], ...options.map(option => option.split('='))]);
    await page.goto(`${origin}/companion-ui/lab/clipping.html?${query}`);
    await Promise.race([failed, page.waitForFunction(() => window.clipping, null, { timeout: 900_000, polling: 500 })]);
    rows.push(...await page.evaluate(() => window.clipping));
  }));
} finally { await browser.close(); }
rows.sort((a, b) => b.depth - a.depth);
await writeFile(file, JSON.stringify(rows));
const mm = metres => (metres * 1000).toFixed(0).padStart(4);
for (const kind of new Set(rows.map(row => row.kind))) {
  const these = rows.filter(row => row.kind === kind);
  const sum = (list, pick) => list.reduce((total, row) => total + pick(row), 0) / (list.length || 1);
  const older = before.filter(row => row.kind === kind);
  const line = list => `deepest ${mm(Math.max(...list.map(row => row.depth)))} mm, usual deepest ${mm(sum(list, row => row.mean))} mm, ${(sum(list, row => row.share) * 100).toFixed(1)} % of it inside`;
  console.log(`\n${kind}: ${line(these)}${older.length ? `\n  before: ${line(older)}` : ''}`);
  for (const row of these.slice(0, Number(process.env.SHOW ?? 12))) {
    const old = older.find(one => one.motion === row.motion);
    console.log(`  ${mm(row.depth)}${old ? ` (${mm(old.depth).trim()})` : ''} mean ${mm(row.mean)}  ${row.motion} at ${row.time.toFixed(2)} s, ${row.bone} [${row.place.map(one => one.toFixed(2))}]`);
  }
}
