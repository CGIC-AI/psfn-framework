// Measures the built app's own stage while she lives through the same minute again and again, and judges it.
//
//   npm run bench -- --profile low|standard|high     --quick   one hurried minute: says whether it works, and never qualifies
//   --warm 120 --soak 900   in seconds               --window  a window on the screen of this computer instead of none
//   --viewport 1280x720     --pixel-ratio 1          --judge file.json   judges what the page has saved on another device
//   --serve    only serves the page on this computer, for a device that is connected to it (adb reverse tcp:PORT tcp:PORT)
//
//
// CHROME names the browser, because it draws on a graphics card and only the person at this computer knows which one may be used.
// Without a window Chrome draws on the graphics card and hands pictures on by its own timer of 60 a second, and it waits for a
// picture that is late. That is a steady rate under real back-pressure, and no proof of what a screen shows. Each run first looks
// at an empty page: where that does not keep the rate, the result is `blocked` and not a number.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { judge } from './bench/judge.mjs';
import { ARTIFACTS, folderOf, freePort, newRun, provenance, requireThere, table, worstOf, writeEvidence } from './evidence.mjs';

const QUALITY = { low: 'light', standard: 'high', high: 'ultra' };
const QUICK = { warm: 2, soak: 30 };
/** What stands behind CHROME may let one browser after the other use the card. */
const TURN_MS = 1_800_000;
const GPU = ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=gl-egl', '--enable-precise-memory-info'];

/** The page is built once for the same sources. */
async function built(digest) {
  const { build } = await import(requireThere.resolve('vite').replace(/index\.cjs$/u, 'dist/node/index.js'));
  const folder = join(ARTIFACTS, 'bench-page', digest.slice(0, 16));
  if (!existsSync(join(folder, 'index.html'))) await build({ configFile: join(import.meta.dirname, 'bench/vite.config.ts'), logLevel: 'error', build: { outDir: folder, emptyOutDir: true } });
  return folder;
}
async function served(folder) {
  const { preview } = await import(requireThere.resolve('vite').replace(/index\.cjs$/u, 'dist/node/index.js'));
  const port = await freePort();
  const server = await preview({ configFile: join(import.meta.dirname, 'bench/vite.config.ts'), logLevel: 'error', build: { outDir: folder }, preview: { host: '127.0.0.1', port, strictPort: true } });
  return { address: `http://127.0.0.1:${port}/`, close: () => server.close() };
}

async function measure(address, { profile, warm, soak, hurried, window, width, height, pixelRatio }) {
  const { chromium } = requireThere('@playwright/test');
  const browser = await chromium.launch({ executablePath: process.env.CHROME, headless: !window, args: GPU, timeout: TURN_MS });
  let crashed = null;
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: pixelRatio });
    page.on('crash', () => { crashed = 'The page crashed.'; });
    const cdp = await page.context().newCDPSession(page);
    await page.exposeFunction('collect', () => cdp.send('HeapProfiler.collectGarbage'));
    await page.goto(`${address}?${new URLSearchParams({ quality: QUALITY[profile], warm, soak, hurried: hurried ? '1' : '0' })}`);
    const gpu = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      const names = gl?.getExtension('WEBGL_debug_renderer_info');
      return gl ? String(gl.getParameter(names ? names.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : 'none';
    });
    await page.getByRole('button', { name: 'Start' }).click();
    console.log(`${gpu}. It takes ${Math.ceil((warm + soak) / 60)} min and a little.`);
    const end = await page.waitForFunction(() => window.measured ?? window.ended, undefined, { timeout: (warm + soak + 240) * 1000, polling: 500 });
    const result = await end.jsonValue();
    if (typeof result === 'string') throw new Error(result);
    await page.reload();
    const reopened = await page.evaluate(() => window.bench.saved());
    return { result, reopened, crashed, browser: `Chrome ${browser.version()}`, gpu };
  } catch (error) {
    throw new Error(crashed ?? (error instanceof Error ? error.message.split('\n')[0] : String(error)));
  } finally { await browser.close(); }
}

const ms = one => (one === null || one === 'unavailable' ? ['-', '-', '-'] : [one.p50, one.p95, one.p99]);
function tell(profile, { whole, first, last, criteria, lowestSustained, changes, resources, window }) {
  console.log(table([
    [`profile ${profile}, ms`, 'p50', 'p95', 'p99'], ['from picture to picture', ...ms(whole.interval)], ['from call to call of the page', ...ms(whole.called)], ['simulation', ...ms(whole.simulation)], ['handing it to the card', ...ms(whole.draw)], ['the card', ...ms(whole.gpu)],
    [`the first ${window} s`, ...ms(first.interval)], [`the last ${window} s`, ...ms(last.interval)],
  ]));
  const heap = resources.heap && `, memory ${['start', 'end', 'most'].map(at => `${Math.round(resources.heap[at] / 2 ** 20)}`).join(' / ')} MiB at the start, at the end and at most`;
  console.log(`${whole.pictures} of ${whole.scheduled} pictures, ${whole.leftOut} steps left out, ${Math.max(0, changes.length - 1)} changes of detail, lowest lasting level ${lowestSustained ?? 'none, the run was too short'}${heap ?? ''}`);
  for (const { name, outcome, found } of criteria) console.log(`  ${outcome.padEnd(8)} ${name}${outcome === 'passed' ? '' : `: ${JSON.stringify(found)}`}`);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    profile: { type: 'string', default: 'standard' }, warm: { type: 'string' }, soak: { type: 'string' }, quick: { type: 'boolean', default: false }, window: { type: 'boolean', default: false },
    viewport: { type: 'string', default: '1280x720' }, 'pixel-ratio': { type: 'string', default: '1' }, hz: { type: 'string', default: '60' }, judge: { type: 'string' }, serve: { type: 'boolean', default: false },
  } });
  const { profile, quick } = values;
  if (!(profile in QUALITY)) { console.error('--profile is low, standard or high.'); process.exit(2); }
  if (!process.env.CHROME && !values.judge && !values.serve) { console.error('CHROME has to name the Chrome to measure with, for example CHROME=/usr/bin/google-chrome.'); process.exit(2); }
  const made = await provenance();
  const run = newRun(made);
  const [width, height] = values.viewport.split('x').map(Number);
  const wanted = { warm: Number(values.warm ?? (quick ? QUICK.warm : 120)), soak: Number(values.soak ?? (quick ? QUICK.soak : 900)) };
  const id = `bench-${profile}`;
  try {
    let seen;
    if (values.judge) {
      const result = JSON.parse(readFileSync(values.judge, 'utf8'));
      if (result.profile !== profile) throw new Error(`This was measured with the profile ${result.profile}.`);
      seen = { result, browser: result.agent, gpu: 'not told', device: 'another one, see browser' };
    } else {
      const { address, close } = await served(await built(made.source.sources));
      try {
        if (values.serve) {
          console.log(`${address}?${new URLSearchParams({ quality: QUALITY[profile], ...wanted, hurried: quick ? '1' : '0' })}\nCtrl+C ends it.`);
          await new Promise((done) => { process.once('SIGINT', done); });
          process.exit(0);
        }
        seen = await measure(address, { profile, ...wanted, hurried: quick, window: values.window, width, height, pixelRatio: Number(values['pixel-ratio']) });
      } finally { if (!values.serve) await close(); }
    }
    const judged = judge(seen.result, { hz: Number(values.hz), paced: seen.result.paced, crashed: seen.crashed ?? null, reopened: seen.reopened });
    const outcome = worstOf(judged.criteria.map(one => one.outcome));
    const { pictures, columns, ...told } = seen.result;
    const folder = folderOf(id, run);
    writeFileSync(join(folder, 'pictures.json'), JSON.stringify({ columns, pictures }));
    writeEvidence(id, run, made, {
      title: `The bench in the profile ${profile}`, outcome, partial: !judged.long, ...judged.long ? {} : { means: 'Too short to qualify a profile. It only says whether everything works.' },
      // A measurement on another device says nothing about this computer.
      ...values.judge && { device: seen.device }, profile, quality: QUALITY[profile], warm: seen.result.warm, soak: seen.result.soak, viewport: seen.result.viewport,
      browser: { name: seen.browser, gpu: seen.gpu, shown: values.judge ? 'on a device' : values.window ? 'in a window' : 'without a window, paced by the browser at 60 pictures a second' },
      loadAfter: Math.round(loadavg()[0] * 10) / 10, seed: 'the one of the app', ...judged, played: told.played, saves: told.saves, pictures: 'pictures.json',
    });
    tell(profile, judged);
    console.log(`${outcome}${judged.long ? '' : ', too short to qualify'}. Evidence: ${join(folder, 'evidence.json')}`);
    process.exitCode = ['failed', 'blocked'].includes(outcome) ? 1 : 0;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    writeEvidence(id, run, made, { title: `The bench in the profile ${profile}`, outcome: 'failed', partial: quick, profile, why });
    console.error(`failed: ${why}`);
    process.exitCode = 1;
  }
}
