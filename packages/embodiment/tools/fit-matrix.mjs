// node tools/fit-matrix.mjs <folder> [sample folder]   Puts the sample clothes on the sample figure in every pose and shape, measures
// whether anything comes through, and writes the pictures and `fit.json` into the folder. PORT=18453
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { POSE_NAMES, poseOf } from './fit/poses.mjs';

const HERE = import.meta.dirname;
const INTERFACE = resolve(HERE, '../../../companion-ui');
const [folder, sample = resolve(HERE, '../sample')] = process.argv.slice(2);
if (!folder) throw new Error('Usage: node tools/fit-matrix.mjs <folder> [sample folder]');
const requireThere = createRequire(join(INTERFACE, 'package.json'));
const { chromium } = requireThere('@playwright/test');
const { createServer } = await import(requireThere.resolve('vite').replace(/index\.cjs$/u, 'dist/node/index.js'));
mkdirSync(folder, { recursive: true });

const server = await createServer({
  configFile: false, root: join(HERE, 'fit'), appType: 'mpa', logLevel: 'error', cacheDir: join(folder, '.vite'), optimizeDeps: { noDiscovery: true },
  plugins: [{
    name: 'sample',
    resolveId(id, importer) { return /^(?:three|@pixiv)(?:\/|$)/u.test(id) && !importer?.startsWith(INTERFACE) ? this.resolve(id, join(INTERFACE, 'package.json'), { skipSelf: true }) : null; },
    configureServer({ middlewares }) { middlewares.use('/sample', (request, response) => { response.end(readFileSync(join(sample, new URL(request.url, 'http://localhost').pathname))); }); },
  }],
  server: { host: '127.0.0.1', port: Number(process.env.PORT ?? 18453), strictPort: true, hmr: false, watch: null, fs: { allow: [resolve(HERE, '../../..')] } },
});
await server.listen();
// With gl-egl some graphics drivers leave out whole meshes now and then, also without any garment.
const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=gl'] });
try {
  const page = await browser.newPage({ viewport: { width: 420, height: 600 } });
  page.on('pageerror', error => { console.error(error); });
  await page.goto(server.resolvedUrls.local[0]);
  const ask = (name, ...given) => page.evaluate(async ([what, values]) => (await window.fitting)[what](...values), [name, given]);
  const outfits = { own: [], jacket: ['jacket'], dungarees: ['dungarees'], both: ['dungarees', 'jacket'] };
  const shapes = { least: { build: -1, shoulders: -1 }, made: {}, most: { build: 1, shoulders: 1 } };
  const results = [];
  for (const [outfit, garments] of Object.entries(outfits)) for (const [size, shape] of Object.entries(shapes)) {
    await ask('wear', { garments, shape });
    for (const pose of POSE_NAMES) {
      const fits = await ask('pose', poseOf(pose));
      results.push(...fits.map(fit => ({ outfit, size, pose, ...fit })));
      for (const [view, way] of Object.entries({ front: 0, side: 75, back: 180 })) for (const proof of size === 'made' ? [false, true] : [false]) {
        writeFileSync(join(folder, `${outfit}-${size}-${pose}-${view}${proof ? '-proof' : ''}.png`), Buffer.from((await ask('draw', way, false, proof)).split(',')[1], 'base64'));
      }
    }
  }
  // Warm-up first: then every round has to end with as much on the graphics card as the one before.
  const counts = [];
  for (let round = 0; round <= 20; round += 1) {
    for (const garments of [['jacket'], ['dungarees', 'jacket'], ['dungarees'], []]) { await ask('wear', { garments, shape: { build: round % 3 - 1 } }); await ask('counts'); }
    counts.push(await ask('counts'));
  }
  writeFileSync(join(folder, 'fit.json'), `${JSON.stringify({ results, counts }, null, 1)}\n`);
  for (const { outfit, size, pose, name, covered, out, worst, at } of results) console.log(`${outfit} ${size} ${pose}: ${name}: ${out} of ${covered} out, worst ${(worst * 1000).toFixed(1)} mm${worst > 0.001 ? ` at ${at.map(value => value.toFixed(3)).join(' ')}` : ''}`);
  console.log('after each round of changes', JSON.stringify(counts[0]), '…', JSON.stringify(counts.at(-1)));
  if (new Set(counts.map(count => JSON.stringify(count))).size > 1) { console.error('The counts differ.'); process.exitCode = 1; }
  if (results.some(({ worst }) => worst > 0.002)) { console.error('Something comes through by more than 2 mm.'); process.exitCode = 1; }
} finally {
  await browser.close();
  await server.close();
}
