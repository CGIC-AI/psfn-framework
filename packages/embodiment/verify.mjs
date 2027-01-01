// Proves that the package works for somebody who has nothing else: packs it, installs it in an empty folder outside the
// repository, and looks at the figure on a page that Vite has built, on one without a build, and on a development server.
// Needs the packages of the repository and of companion-ui. KEEP=1 leaves the folder in place.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { companionModel, modelBuffer } from '../../companion-ui/src/lib/embodiment/model-fixture.ts';

const HERE = import.meta.dirname;
const INTERFACE = resolve(HERE, '../../companion-ui');
const requireThere = createRequire(join(INTERFACE, 'package.json'));
const { chromium } = requireThere('@playwright/test');
const vite = await import(requireThere.resolve('vite').replace(/index\.cjs$/u, 'dist/node/index.js'));
const ts = requireThere('typescript');

const PORT = Number(process.env.PORT ?? 18441);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const { name: NAME, peerDependencies, exports: entries } = JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8'));
const PEERS = Object.keys(peerDependencies);
/** Makes things solid. Large, so it comes with the first room that has any. */
const SOLID = '@dimforge/rapier3d-compat';
/** The policy that the README recommends. */
const POLICY = /```csp\n(.+?)\n```/su.exec(readFileSync(join(HERE, 'README.md'), 'utf8'))[1].replace(/\s+/gu, ' ');

const claim = (holds, words) => {
  if (!holds) throw new Error(`Not true: ${words}`);
  console.log(`  ok  ${words}`);
};
const run = (folder, command, ...args) => execFileSync(command, args, { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

/** Nothing that is built may reach out of its folder, need a package that the README does not name, or carry a file as text. */
function inspect(dist) {
  const files = readdirSync(dist, { recursive: true, encoding: 'utf8' });
  const scripts = files.filter(file => /\.(?:js|d\.ts)$/u.test(file));
  const strange = scripts.flatMap((file) => {
    const text = readFileSync(join(dist, file), 'utf8');
    const wanted = [
      ...ts.preProcessFile(text, true, true).importedFiles.map(({ fileName }) => fileName),
      ...[...text.matchAll(/new URL\("([^"]+)", import\.meta\.url\)/gu)].map(([, path]) => path),
    ];
    // Types name the script that they describe.
    const found = path => existsSync(path) || (file.endsWith('.d.ts') && existsSync(path.replace(/\.js$/u, '.d.ts')));
    const lost = wanted.filter(path => (path.startsWith('.')
      ? relative(dist, resolve(dist, dirname(file), path)).startsWith('..') || !found(resolve(dist, dirname(file), path))
      : !PEERS.some(peer => path === peer || path.startsWith(`${peer}/`))));
    return [...lost, ...text.match(/data:[a-z]+\/[a-z0-9.+-]+;base64/gu) ?? []].map(path => `${file}: ${path}`);
  });
  claim(strange.length === 0, `dist needs nothing but ${PEERS.join(', ')} ${strange.join('; ')}`);
  /** What a script needs, with everything that needs in turn. */
  const reached = (file, seen = new Set()) => {
    if (!file.startsWith('.') || seen.has(file)) return seen.add(file);
    seen.add(file);
    for (const { fileName } of ts.preProcessFile(readFileSync(join(dist, file), 'utf8'), true, true).importedFiles) {
      reached(fileName.startsWith('.') ? `./${relative(dist, resolve(dist, dirname(file), fileName))}` : fileName, seen);
    }
    return seen;
  };
  for (const entry of ['actions', 'worlds']) {
    const needed = [...reached(`./${entry}.js`)].filter(one => !one.startsWith('.'));
    claim(needed.length === 0, `the ${entry} load no package ${needed.join(' ')}`);
  }
  for (const ending of ['.wasm', '.glb', '.webp']) claim(files.some(file => file.endsWith(ending)), `${ending} files are files of their own`);
}

const PAGE = scripts => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Consumer</title><link rel="stylesheet" href="./page.css"></head>
<body><canvas></canvas>${scripts}</body>
</html>
`;
const MAIN = `import { createEmbodimentStage } from '${NAME}';
import { LocalController, StageActions } from '${NAME}/actions';
import { firstSnapshot, livedIn, motionsOf, openAvatar, stateOf, STUDIO } from '${NAME}/worlds';

const canvas = /** @type {HTMLCanvasElement} */ (document.querySelector('canvas'));
const stage = createEmbodimentStage(canvas, {
  quality: location.hash === '#ultra' ? 'ultra' : 'light', features: { physics: true },
});
stage.setShot('full');
fetch('/figure.vrm').then(async (file) => {
  await stage.load({ data: await file.arrayBuffer() });
  const actions = new StageActions(stage, { caption: () => undefined });
  /** @type {string[]} */
  const results = [];
  actions.connect(({ status }) => { results.push(status); }).submit({ id: 'nod', action: 'gesture', name: 'nod', hand: 'both' });
  /** @type {string[]} */
  const said = [];
  const local = new LocalController(actions.scheduler, (line) => { said.push(line); });
  const live = async () => {
    const avatar = await openAvatar(async path => (await fetch('/sample/' + path)).arrayBuffer());
    await stage.load({ data: avatar.model, avatar, motions: motionsOf(avatar) });
    await stage.setScene(STUDIO);
    const world = { avatar: avatar.manifest, scene: STUDIO, poses: new Map(), clips: [], files: [], snapshot: firstSnapshot(avatar.manifest.id, STUDIO) };
    await stage.restore(stateOf(world));
    await stage.wardrobe?.wear({ garments: ['jacket'] });
    return () => livedIn(world, /** @type {import('${NAME}').StageState} */ (stage.snapshot())).snapshot;
  };
  Object.assign(window, { stage, results, said, local, live });
});
`;

/** The little figure of the tests in a skirt, with a green picture on its materials, because reading one needs a policy that allows it. */
function figure() {
  const file = Buffer.from(companionModel({ skirt: true }));
  const end = 20 + file.readUInt32LE(12);
  const document = JSON.parse(file.toString('utf8', 20, end));
  const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const body = file.subarray(end + 8);
  document.bufferViews.push({ buffer: 0, byteOffset: body.length, byteLength: picture.length });
  document.buffers[0].byteLength = body.length + picture.length;
  document.images = [{ bufferView: document.bufferViews.length - 1, mimeType: 'image/png' }];
  document.textures = [{ source: 0 }];
  for (const material of document.materials) material.pbrMetallicRoughness = { ...material.pbrMetallicRoughness, baseColorTexture: { index: 0 } };
  return new Uint8Array(modelBuffer(document, new Uint8Array(Buffer.concat([body, picture]))));
}

/** A project like anybody's, with copies of the packages instead of links, so nothing leads back into the repository. */
function settle(folder) {
  const [{ filename, files }] = JSON.parse(run(HERE, 'npm', 'pack', '--json', '--pack-destination', folder));
  const packed = files.map(({ path }) => path);
  claim(['LICENSE', 'README.md', 'package.json', entries['.'].import.slice(2), entries['.'].types.slice(2), ...['./actions', './worlds'].flatMap(entry => [entries[entry].import.slice(2), entries[entry].types.slice(2)])].every(path => packed.includes(path)), 'the tarball has scripts, types, licence and README');
  claim(packed.every(path => /^dist\/|^sample\/(?:README\.md|(?:manifest|avatar)\.json|[^/]+\.vrm|motions\/[^/]+\.vrma|garments\/[^/]+\.glb|sidecars\/[^/]+\.json)$|^(?:LICENSE|README\.md|package\.json|assets\.json)$/u.test(path)), 'the tarball has nothing else');
  const sample = JSON.parse(readFileSync(join(HERE, 'sample/manifest.json'), 'utf8'));
  const samples = ['manifest.json', sample.model, ...sample.motions.map(({ file }) => file)];
  claim(samples.every(path => packed.includes(`sample/${path}`)), 'the tarball has the sample figure and its motions');
  const avatar = JSON.parse(readFileSync(join(HERE, 'sample/avatar.json'), 'utf8'));
  claim(['avatar.json', ...avatar.files.map(({ path }) => path)].every(path => packed.includes(`sample/${path}`)), 'and everything of it as a package with clothes');

  const consumer = join(folder, 'consumer');
  mkdirSync(join(consumer, 'public'), { recursive: true });
  const there = name => [name, `file:${join(INTERFACE, 'node_modules', name)}`];
  const pixiv = readdirSync(join(INTERFACE, 'node_modules/@pixiv')).map(name => `@pixiv/${name}`);
  const typing = ['@types/three', '@types/webxr', '@types/stats.js', '@webgpu/types', '@tweenjs/tween.js', 'fflate', 'meshoptimizer'];
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({
    private: true, type: 'module',
    dependencies: { [NAME]: `file:${join(folder, filename)}`, ...Object.fromEntries(['three', SOLID, ...pixiv].map(there)) },
    devDependencies: Object.fromEntries(typing.map(there)),
  }));
  run(consumer, 'npm', 'install', '--offline', '--install-links', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error');

  const write = (file, text) => { writeFileSync(join(consumer, file), text); };
  write('public/figure.vrm', figure());
  cpSync(join(consumer, 'node_modules', NAME, 'sample'), join(consumer, 'public/sample'), { recursive: true });
  write('page.css', 'html, body { margin: 0; height: 100%; } canvas { display: block; width: 100%; height: 100%; }');
  write('main.js', MAIN);
  write('index.html', PAGE('<script type="module" src="./main.js"></script>'));
  write('tsconfig.json', JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', lib: ['ES2022', 'DOM'], types: [], strict: true, allowJs: true, checkJs: true, noEmit: true },
    files: ['main.js'],
  }));
  return consumer;
}

/** What a page without a build needs: where each package lies. The policy has to name this inline script by its hash. */
const MAP = JSON.stringify({ imports: {
  [NAME]: `/node_modules/${NAME}/dist/index.js`,
  [`${NAME}/actions`]: `/node_modules/${NAME}/dist/actions.js`,
  [`${NAME}/worlds`]: `/node_modules/${NAME}/dist/worlds.js`,
  [SOLID]: `/node_modules/${SOLID}/dist/rapier.mjs`,
  three: '/node_modules/three/build/three.module.js',
  'three/addons/': '/node_modules/three/examples/jsm/',
  '@pixiv/three-vrm': '/node_modules/@pixiv/three-vrm/lib/three-vrm.module.js',
  '@pixiv/three-vrm-animation': '/node_modules/@pixiv/three-vrm-animation/lib/three-vrm-animation.module.js',
} });
const MAP_HASH = `'sha256-${createHash('sha256').update(MAP).digest('base64')}'`;

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.webp': 'image/webp',
};
/** Serves files as they are, under the policy of the README. */
function serve(folder) {
  const server = createServer(({ url }, response) => {
    const file = resolve(folder, `.${new URL(url, ORIGIN).pathname}`);
    if (!file.startsWith(folder + sep) || !statSync(file, { throwIfNoEntry: false })?.isFile()) { response.writeHead(404).end(); return; }
    response.writeHead(200, {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      'content-security-policy': POLICY.replace(/script-src [^;]+/u, `$& ${MAP_HASH}`),
    });
    createReadStream(file).pipe(response);
  });
  return new Promise((done, failed) => { server.once('error', failed).listen(PORT, '127.0.0.1', () => { done(server); }); });
}

/**
 * Reads a picture: how tall the figure is, as a share of it, by the rows with something of its green, which no wall or floor
 * has; and how bright the wall is in the upper corners, from 0 to 255.
 */
async function read(reader, picture) {
  return reader.evaluate(async (base64) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), letter => letter.charCodeAt(0))]));
    const { width, height } = bitmap;
    const context = new OffscreenCanvas(width, height).getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, width, height);
    const rows = new Set();
    for (let at = 0; at < data.length; at += 4) if (data[at + 1] > 60 && data[at + 1] > 2 * Math.max(data[at], data[at + 2])) rows.add(Math.floor(at / 4 / width));
    const corner = [0, width - 1].flatMap(column => [0, 1, 2].map(part => data[(10 * width + column) * 4 + part]));
    return { tall: rows.size / height, wall: corner.reduce((sum, one) => sum + one, 0) / corner.length };
  }, picture.toString('base64'));
}

/** Opens one page and proves that the figure stands there, that her skirt is simulated, and that nothing came from elsewhere. */
async function look(browser, address, pictures) {
  console.log(address);
  const context = await browser.newContext({ viewport: { width: 480, height: 720 }, serviceWorkers: 'block' });
  try {
    const outside = [];
    const loaded = [];
    const complaints = [];
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith(`${ORIGIN}/`)) return route.continue();
      outside.push(url);
      return route.abort();
    });
    const page = await context.newPage();
    const workers = [];
    page.on('worker', (worker) => { workers.push(worker.url()); });
    page.on('response', (response) => { if (response.ok()) loaded.push(new URL(response.url()).pathname); });
    page.on('requestfailed', (request) => { complaints.push(`${request.url()} ${request.failure()?.errorText}`); });
    page.on('pageerror', (error) => { complaints.push(error.stack ?? error.message); });
    page.on('console', (message) => { if (message.type() === 'error') complaints.push(message.text()); });
    const fetched = ending => loaded.some(path => path.endsWith(ending));

    await page.goto(ORIGIN + address);
    await page.waitForFunction(() => window.stage?.stats?.milliseconds > 0, undefined, { timeout: 20_000 }).catch(() => { throw new Error(`No figure with physics.\n${complaints.join('\n')}`); });
    const reader = await browser.newPage();
    const studio = await read(reader, await page.screenshot({ path: join(pictures, 'studio.png') }));
    claim(studio.tall > 0.8 && studio.tall < 0.95, `a figure is drawn, ${Math.round(studio.tall * 100)} % as tall as the picture`);
    await page.waitForFunction(() => window.results.length >= 3, undefined, { timeout: 20_000 }).catch(() => undefined);
    const results = (await page.evaluate(() => window.results)).join(' ');
    claim(results === 'accepted running succeeded', `she nods when asked, and says so once: ${results}`);
    const { points } = await page.evaluate(() => window.stage.stats);
    claim(points > 0 && workers.length === 1 && fetched('.wasm'), `the physics worker moves the ${points} points of her skirt`);
    claim(!fetched('.glb'), 'the room is not loaded before it is asked for');
    await page.evaluate(() => window.stage.setBackdrop('apartment'));
    // A busy machine may take a while to draw it.
    let room = studio;
    for (let tries = 0; tries < 20 && Math.abs(room.wall - studio.wall) < 40; tries += 1) {
      await page.waitForTimeout(250);
      room = await read(reader, await page.screenshot({ path: join(pictures, 'apartment.png') }));
    }
    claim(fetched('.glb') && fetched('.webp') && Math.abs(room.wall - studio.wall) >= 40 && room.tall > 0.8, 'then it stands around her');
    claim(!loaded.some(path => path.includes('rapier')), 'nothing for solid things is loaded before there is a room with things');
    const state = await page.evaluate(async () => { window.lived = await window.live(); window.local.enter('Pick up cup'); return window.lived(); });
    claim(loaded.some(path => path.includes('rapier')) && state.garments.join() === 'jacket' && state.avatar === 'sampleFigure', 'the sample figure puts a jacket on in a room with things');
    await page.waitForFunction(() => window.said.length > 0 || window.stage.objects?.holds('right') === 'cup', undefined, { timeout: 40_000 }).catch(() => undefined);
    const carrying = await page.evaluate(() => [window.stage.objects?.holds('right'), ...window.said].join(' '));
    claim(carrying === 'cup', `she walks to the desk and takes the cup: ${carrying} ${complaints.join('\n')}`);
    await page.screenshot({ path: join(pictures, 'room.png') });
    claim(outside.length === 0, `nothing outside was asked for ${outside.join(' ')}`);
    claim(complaints.length === 0, `no error and nothing against the policy ${complaints.join('\n')}`);
    await reader.close();
    return loaded;
  } finally { await context.close(); }
}

const folder = mkdtempSync(join(tmpdir(), 'embodiment-package-'));
let browser;
try {
  run(HERE, process.execPath, 'build.mjs');
  inspect(join(HERE, 'dist'));
  const consumer = settle(folder);
  run(consumer, process.execPath, join(INTERFACE, 'node_modules/typescript/bin/tsc'), '-p', '.');
  claim(true, 'its types hold in a strict project that checks libraries too');

  const config = { root: consumer, configFile: false, logLevel: 'error', optimizeDeps: { exclude: [NAME] } };
  await vite.build(config);
  const pictures = name => { const path = join(folder, name); mkdirSync(path); return path; };
  browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });

  let server = await serve(join(consumer, 'dist'));
  await look(browser, '/index.html', pictures('built'));
  await new Promise((done) => { server.close(done); server.closeAllConnections(); });

  writeFileSync(join(consumer, 'static.html'), PAGE(`<script type="importmap">${MAP}</script><script type="module" src="./main.js"></script>`));
  for (const name of ['figure.vrm', 'sample']) cpSync(join(consumer, 'public', name), join(consumer, name), { recursive: true });
  server = await serve(consumer);
  await look(browser, '/static.html#ultra', pictures('static'));
  await new Promise((done) => { server.close(done); server.closeAllConnections(); });

  for (const name of ['figure.vrm', 'sample']) rmSync(join(consumer, name), { recursive: true });
  const development = await vite.createServer({ ...config, server: { host: '127.0.0.1', port: PORT, strictPort: true } });
  try {
    await development.listen();
    await look(browser, '/index.html', pictures('development'));
  } finally { await development.close(); }
  console.log(`${NAME} stands on its own.`);
} finally {
  await browser?.close();
  if (process.env.KEEP) console.log(folder); else rmSync(folder, { recursive: true, force: true });
}
