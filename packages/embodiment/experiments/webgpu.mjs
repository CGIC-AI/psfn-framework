// Draws the sample with WebGPU and with WebGL 2 in the same poses, and compares. Started by run.mjs; the page is webgpu/main.ts.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer as createSocket } from 'node:net';
import { join, resolve } from 'node:path';
import { poseOf } from '../tools/fit/poses.mjs';

const HERE = import.meta.dirname;
const INTERFACE = resolve(HERE, '../../../companion-ui');
const requireThere = createRequire(join(INTERFACE, 'package.json'));
const WEBGL = ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=gl'];
/** Ways to get WebGPU out of Chrome on Linux. The first one that gives a real graphics card is used. */
const ANY = ['--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu'];
const WEBGPU = [
  [...ANY, '--enable-features=Vulkan'],
  [...ANY, '--enable-features=Vulkan', '--disable-gpu-compositing'],
  [...ANY, '--enable-features=Vulkan', '--use-angle=vulkan'],
  [...ANY, '--use-angle=gl'],
];

/** Somebody else's page or service keeps its port. */
const free = port => new Promise((done) => { const socket = createSocket().once('error', () => { done(false); }).once('listening', () => { socket.close(() => { done(true); }); }).listen(port, '127.0.0.1'); });
export async function portFrom(first, last) {
  for (let port = first; port <= last; port += 1) if (await free(port)) return port;
  throw new Error('No port is free.');
}

const spread = (values) => { const sorted = values.toSorted((one, other) => one - other); const at = share => Math.round(sorted[Math.floor((sorted.length - 1) * share)] * 1000) / 1000; return { least: at(0), p50: at(0.5), p95: at(0.95) }; };
const round = value => Math.round(value * 1e5) / 1e5;

export async function webgpu({ folder, sample, quick, runs }) {
  const executablePath = process.env.CHROME;
  if (!executablePath) throw new Error('CHROME has to name the Chrome whose graphics card may be used.');
  const { chromium } = requireThere('@playwright/test');
  const { createServer } = await import(requireThere.resolve('vite').replace(/index\.cjs$/u, 'dist/node/index.js'));
  const pictures = join(folder, 'pictures');
  mkdirSync(pictures, { recursive: true });
  const server = await createServer({
    configFile: false, root: join(HERE, 'webgpu'), appType: 'mpa', logLevel: 'error', cacheDir: join(folder, '.vite'), optimizeDeps: { noDiscovery: true },
    build: { target: 'es2022' },
    plugins: [{
      name: 'sample',
      resolveId(id, importer) { return /^(?:three|@pixiv)(?:\/|$)/u.test(id) && !importer?.startsWith(INTERFACE) ? this.resolve(id, join(INTERFACE, 'package.json'), { skipSelf: true }) : null; },
      configureServer({ middlewares }) { middlewares.use('/sample', (request, response) => { response.end(readFileSync(join(sample, new URL(request.url, 'http://localhost').pathname))); }); },
    }],
    server: { host: '127.0.0.1', port: await portFrom(18470, 18499), strictPort: true, hmr: false, watch: null, headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' }, fs: { allow: [resolve(HERE, '../../..')] } },
  });
  await server.listen();
  const url = server.resolvedUrls.local[0];
  const open = async (args) => {
    const browser = await chromium.launch({ executablePath, args });
    const page = await browser.newPage({ viewport: { width: 512, height: 640 } });
    const said = [];
    // A page without an icon is not worth a word.
    page.on('console', message => { if (!message.location().url.endsWith('favicon.ico') && ['error', 'warning'].includes(message.type())) said.push(message.text().split('\n')[0].slice(0, 200)); });
    page.on('pageerror', error => { said.push(String(error).split('\n')[0].slice(0, 200)); });
    await page.goto(url);
    await page.waitForFunction(() => 'parity' in window);
    const ask = (name, ...given) => page.evaluate(([what, values]) => window.parity[what](...values), [name, given]);
    return { browser, ask, said, version: browser.version() };
  };
  try {
    // Without any of the flags: does the page still show her?
    const plain = await open([...WEBGL, '--disable-features=WebGPU', '--disable-blink-features=WebGPU']);
    const without = await plain.ask('open', 'webgpu', 'sample');
    await plain.browser.close();

    const tried = [];
    let found = null;
    for (const args of WEBGPU) {
      const one = await open(args);
      const answer = await one.ask('open', 'webgpu', 'sample').catch(error => ({ used: 'none', why: String(error).split('\n')[0].slice(0, 200) }));
      tried.push({ args, used: answer.used, why: answer.why, card: answer.facts?.card ?? null, canvasShows: answer.facts?.canvasShows ?? null });
      // A processor that plays graphics card says something about pictures and nothing about time.
      if (answer.used === 'webgpu' && (!answer.facts.card.isFallbackAdapter || args === WEBGPU.at(-1))) { found = { ...one, args }; break; }
      await one.browser.close();
    }
    const result = { fallback: { withoutWebgpu: { used: without.used, why: without.why } }, tried, views: [], materials: {}, cost: {}, opened: {}, said: [] };
    if (!found) return { ...result, browser: plain.version };
    const { ask } = found;
    result.browser = found.version;
    const broken = await ask('open', 'webgpu', 'sample', true);
    result.fallback.brokenOnTheWay = { used: broken.used, why: broken.why };

    const views = {
      stand: { pose: poseOf('stand'), faces: {}, close: false, from: 0 }, side: { pose: poseOf('twist'), faces: {}, close: false, from: 75 }, squat: { pose: poseOf('squat'), faces: {}, close: false, from: 20 },
      back: { pose: poseOf('overhead'), faces: {}, close: false, from: 180 }, face: { pose: poseOf('stand'), faces: {}, close: true, from: 0 },
      happy: { pose: poseOf('stand'), faces: { happy: 1 }, close: true, from: 0 }, speaks: { pose: poseOf('stand'), faces: { aa: 1, blink: 1 }, close: true, from: 25 },
      flat: { pose: poseOf('stand'), faces: {}, close: true, from: 0, flat: true },
    };
    const write = (name, url) => { writeFileSync(join(pictures, `${name}.png`), Buffer.from(url.split(',')[1], 'base64')); };
    for (const look of ['sample', 'cartoon']) {
      const names = Object.keys(views).slice(0, quick ? 1 : undefined);
      for (const wanted of ['webgl', 'webgpu']) {
        const { used, why, milliseconds, facts } = await ask('open', wanted, look);
        result.opened[`${look}, ${wanted}`] = { used, why, milliseconds: round(milliseconds), card: facts.card };
        result.materials[`${look}, ${wanted}`] = await ask('materials');
        for (const name of names) write(`${look}-${name}-${wanted}`, await ask('draw', views[name], `${look}-${name}-${wanted}`));
        // The same once more with what was there already: how much two pictures of one kind differ.
        if (wanted === 'webgl') { await ask('open', 'webgl', look); for (const name of names) await ask('draw', views[name], `${look}-${name}-again`); }
        result.said.push(...(await ask('errors')).map(text => `${look}, ${wanted}: ${text.split('\n')[0].slice(0, 200)}`));
      }
      for (const name of names) {
        const { image, ...numbers } = await ask('differ', `${look}-${name}-webgl`, `${look}-${name}-webgpu`);
        write(`${look}-${name}-difference`, image);
        const face = name === 'happy' || name === 'speaks';
        const changes = face ? { webgl: await ask('differ', `${look}-face-webgl`, `${look}-${name}-webgl`), webgpu: await ask('differ', `${look}-face-webgpu`, `${look}-${name}-webgpu`) } : null;
        result.views.push({
          look, view: name, mean: round(numbers.mean), over8: round(numbers.over8), over32: round(numbers.over32), worst: numbers.worst,
          twiceTheSame: round((await ask('differ', `${look}-${name}-webgl`, `${look}-${name}-again`)).mean),
          ...changes && name === 'happy' && { expression: { webgl: round(changes.webgl.over8), webgpu: round(changes.webgpu.over8) } },
        });
      }
    }
    for (const look of ['sample', 'cartoon']) for (const wanted of ['webgl', 'webgpu']) {
      const [page, done] = [[], []];
      for (let run = 0; run < runs; run += 1) {
        await ask('open', wanted, look);
        await ask('draw', views.stand, 'time');
        const times = await ask('time', quick ? 30 : 400);
        page.push(...times.page);
        done.push(...times.done);
      }
      result.cost[`${look}, ${wanted}`] = { page: spread(page), done: spread(done) };
    }
    result.said.push(...found.said);
    result.said = [...new Set(result.said)];
    await found.browser.close();
    return result;
  } finally {
    await server.close();
  }
}
