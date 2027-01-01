// node browser.mjs [port]   Speech and the controller in a real browser: builds a page, serves it together with the controller,
// and measures on the picture when the mouth moves. Needs the packages of the repository and of companion-ui.
// CHROME=/usr/bin/google-chrome uses that browser with its graphics card. KEEP=folder leaves pictures there.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { direct } from './director.mjs';
import { readLine } from './line.mjs';
import { openRude } from './rude.mjs';
import { openPeer } from './server.mjs';

const HERE = import.meta.dirname;
const SAMPLE = resolve(HERE, '../sample');
const requireThere = createRequire(resolve(HERE, '../../../companion-ui/package.json'));
const { chromium } = requireThere('@playwright/test');
const vite = await import(requireThere.resolve('vite').replace(/index\.cjs$/u, 'dist/node/index.js'));
const PORT = Number(process.argv[2] ?? 18455);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const ALL = { commands: true, text: true, contact: false };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };

const claim = (holds, words) => {
  if (!holds) throw new Error(`Not true: ${words}`);
  console.log(`  ok  ${words}`);
};
async function until(holds, words, ms = 20_000) {
  for (const last = performance.now() + ms; performance.now() < last; await wait(10)) if (await holds()) return;
  throw new Error(`Never happened: ${words}`);
}
const sorted = values => values.map(value => Math.abs(value)).sort((a, b) => a - b);
const p95 = values => sorted(values)[Math.ceil(values.length * 0.95) - 1];
const round = value => Number(value.toFixed(1));

const built = mkdtempSync(join(tmpdir(), 'speech-check-'));
const http = createServer((request, response) => {
  const { pathname } = new URL(request.url, ORIGIN);
  const [root, name] = pathname.startsWith('/sample/') ? [SAMPLE, pathname.slice(7)] : [built, pathname === '/' ? '/browser.html' : pathname];
  const path = resolve(root, `.${name}`);
  try {
    if (!path.startsWith(root + sep)) throw new Error('outside');
    const file = readFileSync(path);
    response.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' }).end(file);
  } catch { response.writeHead(404).end(); }
});
let browser;
let peer;
try {
  await vite.build({ root: HERE, configFile: false, logLevel: 'error', base: './', build: { outDir: built, emptyOutDir: true, target: 'es2022', chunkSizeWarningLimit: 2000, rollupOptions: { input: join(HERE, 'browser.html') } } });
  await new Promise((done, fail) => { http.once('error', fail); http.listen(PORT, '127.0.0.1', done); });
  let session = null;
  peer = await openPeer({ server: http, origins: [ORIGIN], onSession(opened) { session = opened; } });
  const admitted = async (page) => {
    session = null;
    await page.evaluate(([address, token, allows]) => window.check.link.connect({ address, token, allows }), [`ws://127.0.0.1:${PORT}/`, peer.issue(), ALL]);
    await until(() => session !== null, 'the controller is let in');
    return session;
  };
  const shot = async (page, name) => { if (process.env.KEEP) await page.locator('canvas').screenshot({ path: join(process.env.KEEP, `${name}.png`) }); };

  const { CHROME } = process.env;
  browser = await chromium.launch(CHROME
    ? { executablePath: CHROME, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=gl-egl'] }
    : { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 800, height: 760 } });
  const said = [];
  page.on('console', message => said.push(message.text()));
  page.on('pageerror', error => said.push(String(error)));
  await page.goto(ORIGIN);
  await page.evaluate(() => window.check.load('/sample/figure.vrm', [{ id: 'wave', kind: 'gesture', gesture: 'wave', file: '/sample/motions/wave.vrma' }]));

  await wait(1000);
  await shot(page, 'figure');
  console.log('The loudspeaker');
  const pieces = await page.evaluate(() => window.check.pieces());
  claim(pieces.playing < 1e-4, `pieces meet without a flaw (largest error ${pieces.playing.toExponential(1)})`);
  claim(pieces.silence === 0 && pieces.after === 0, 'nothing of a stopped line is heard after 15 ms and a render block, nor later');
  claim(pieces.next < 1e-4, 'the next line begins at full loudness');
  claim(pieces.jump < 0.08, `the fade has no click (largest step ${pieces.jump.toFixed(3)}, in the sound itself 0.058)`);

  console.log('Before the sound is on');
  const quiet = await admitted(page);
  claim(quiet.ready.capabilities.say.join() === 'caption', 'sound is not offered');
  claim((await quiet.ask('say', { text: 'Hello.', mode: 'sound' })).reason === 'audioUnavailable', 'sound is refused');
  await page.click('button');
  await until(() => quiet.ready.capabilities.say.includes('sound'), 'the controller hears that there is sound now');
  claim(true, 'the controller hears by itself that there is sound now');
  await wait(300);
  console.log('      clock', JSON.stringify(await page.evaluate(() => window.check.clock())));

  console.log('From the cue to the mouth, over a socket');
  const count = 20;
  const cues = Array.from({ length: count }, (_, at) => 14_400 + at * 12_000 + at * 173);
  const silence = new Int16Array(cues.at(-1) + 12_000);
  const marks = cues.flatMap(at => [{ at, vowel: 'aa', weight: 1 }, { at: at + 2400, vowel: 'aa', weight: 0 }]);
  const timing = page.evaluate(samples => window.check.timing(samples), cues);
  await page.waitForSelector('body[data-timing=ready]', { timeout: 60_000 });
  const ended = await quiet.say({ text: 'Silence with marks.', samples: silence, cues: marks });
  const { half, full, noise, longest, frames } = await timing;
  claim(ended.status === 'succeeded', 'the line was heard to its end');
  console.log(`      half open ${half.map(round).join(' ')}`);
  console.log(`      open      ${full.map(round).join(' ')}`);
  console.log(`      ${frames} pictures, longest ${round(longest)} ms, noise ${noise.toFixed(3)}`);
  claim(half.length === count && p95(half) <= 80 && p95(full) <= 80, `p95 of the error over ${count} cues: half open ${round(p95(half))} ms, open ${round(p95(full))} ms (limit 80; simulated, without loudspeaker and screen)`);

  console.log('The spoken line');
  const line = readLine();
  void page.evaluate(() => { window.check.stage.setStill(true); });
  const spoken = quiet.say(line);
  await until(async () => (await page.evaluate(() => window.check.state()))?.phase === 'playing', 'the line plays');
  for (const [name, sample] of [['ee', 5000], ['oh', 11_000], ['pause', 17_000], ['ih', 43_000], ['ou', 50_400]]) {
    await until(async () => (await page.evaluate(() => window.check.state()))?.sample >= sample, name);
    await shot(page, `spoken-${name}`);
  }
  claim((await spoken).status === 'succeeded', 'it is heard to its end');
  await page.evaluate(() => { window.check.stage.setStill(false); });

  const wide = { text: 'Ah.', samples: new Int16Array(48_000), cues: Array.from({ length: 24 }, (_, at) => ({ at: at * 2000, vowel: 'aa', weight: 1 })) };
  const interrupt = async (count) => {
    const seen = page.evaluate(pictures => window.check.interrupt(pictures), count);
    await page.waitForSelector('body[data-timing=ready]');
    return { seen, line: quiet.say(wide) };
  };
  console.log('Interrupted with the mouth wide open');
  const plain = await interrupt(30);
  const closing = await plain.seen;
  console.log(`      how far open: ${closing.slice(0, 10).map(({ ms, much }) => `${much} at ${ms}`).join(', ')}`);
  claim(closing.find(({ much }) => much <= 0.08)?.ms <= 100 && closing.at(-1).much <= 0.08, 'the lips are closed again within 100 ms, as before the line');
  claim((await plain.line).reason === 'interrupted', 'the line ends as interrupted');

  console.log('Interrupted while she smiles, and at once another line');
  void quiet.ask('express', { name: 'joy', weight: 0.5, durationMs: 15_000 });
  await wait(1500);
  const smiling = await interrupt(12);
  const cut = smiling.line.then(result => ({ result, again: quiet.say(line) }));
  console.log(`      difference to the smile before: ${(await smiling.seen).map(({ ms, much }) => `${much} at ${ms}`).join(', ')}`);
  const { result, again } = await cut;
  claim(result.reason === 'interrupted', 'the first line ends as interrupted');
  await until(async () => (await page.evaluate(() => window.check.state()))?.phase === 'playing', 'the second line plays');
  await shot(page, 'again-smiling');
  claim((await again).status === 'succeeded', 'the second line is heard to its end');

  console.log('Lost in the middle of a line');
  const lost = quiet.say(line);
  await until(async () => (await page.evaluate(() => window.check.state()))?.phase === 'playing', 'the line plays');
  await peer.close();
  claim((await lost).reason === 'disconnected', 'the controller knows');
  await until(() => page.evaluate(() => window.check.link.phase === 'off' && window.check.results.at(-1).endsWith('cancelled disconnected')), 'the page knows');
  claim((await page.evaluate(() => window.check.state())).phase === 'failed', 'no sound goes on');
  peer = await openPeer({ server: http, origins: [ORIGIN], onSession(opened) { session = opened; } });
  const fresh = await admitted(page);
  claim(fresh.ready.state.active.length === 0 && fresh.ready.state.claimed.length === 0, 'a new session starts with nothing left over');
  const told = [];
  await direct(fresh, { line, pauseMs: 100, tell: (words) => { told.push(words); } });
  claim(told.includes('line succeeded') && told.includes('gesture succeeded'), `the example controller goes through its plan: ${told.join(', ')}`);

  console.log('A controller that misbehaves');
  await peer.close();
  const codes = [];
  const rude = openRude(http, ORIGIN, (words) => { codes.push(words); });
  const meet = way => page.evaluate(([address, token, allows]) => window.check.link.connect({ address, token, allows }), [`ws://127.0.0.1:${PORT}/`, way, ALL]);
  for (const [way, code] of Object.entries({ garbage: 4002, binary: 4002, gap: 4002, repeat: 4002, direction: 4002, double: 4002, large: 4009, flood: 4008, loud: 4008, hasteful: 4002 })) {
    await meet(way);
    await until(() => codes.includes(`${way} ${code}`), `${way} ends with ${code}`);
    claim(await page.evaluate(() => window.check.link.phase === 'off' && window.check.scheduler.connect(() => undefined).state().claimed.length === 0), `${way}: hung up with ${code}, nothing goes on`);
  }
  for (const [way, words] of Object.entries({ hole: 'line failed streamError', hasty: 'line failed streamError', stall: 'line failed streamError', late: 'next failed streamError' })) {
    await meet(way);
    await until(() => codes.includes(`${way} ${words}`), `${way}: ${words}`);
    claim(await page.evaluate(() => window.check.link.phase === 'ready'), `${way}: ${words}, and the connection stays`);
  }
  await new Promise((done) => { for (const socket of rude.clients) socket.terminate(); rude.close(done); });
  peer = await openPeer({ server: http, origins: [ORIGIN], onSession(opened) { session = opened; } });

  console.log('Muted');
  const muted = (await admitted(page)).say(line);
  await until(async () => (await page.evaluate(() => window.check.state()))?.phase === 'playing', 'the line plays');
  await page.evaluate(() => { window.check.mute(); });
  claim((await muted).reason === 'audioUnavailable', 'a line under way fails when the sound is turned off');

  console.log('Another page');
  const stranger = await browser.newPage();
  await stranger.goto(`http://localhost:${PORT}`);
  session = null;
  await stranger.waitForFunction(() => window.check);
  await stranger.evaluate(([address, token, allows]) => window.check.link.connect({ address, token, allows }), [`ws://127.0.0.1:${PORT}/`, peer.issue(), ALL]);
  await until(() => stranger.evaluate(() => window.check.link.phase === 'off'), 'it is refused');
  claim(session === null, 'a page with another origin does not get in');
  claim(said.length === 0, `the console stayed empty ${said.join(' | ')}`);
} finally {
  await browser?.close();
  await peer?.close();
  http.closeAllConnections();
  http.close();
  rmSync(built, { recursive: true, force: true });
}
