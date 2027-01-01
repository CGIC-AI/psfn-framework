// node --test ledger.test.mjs   Builds the app and the package into a temporary folder, which takes some seconds.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { assets, check, digestOf, isAsset, problemsOf, readLedger, ROOT } from './ledger.mjs';

const HERE = resolve(import.meta.dirname, '..');
const ledger = readLedger();
const bytesOf = path => { try { return readFileSync(join(ROOT, path)); } catch { return null; } };

test('every asset of the package, the app, the demo, the desktop program and the example is listed as it is, with its grant', () => {
  assert.deepEqual(check(), []);
  for (const part of ['sample/figure.vrm', 'app/src/start.webp', 'app/public/icon.svg', 'desktop/icons/icon.ico', 'peer/line.spoken.wav']) assert.ok(assets().includes(`packages/embodiment/${part}`), part);
});

test('a file that nobody listed, another file, a missing one, an unknown grant and an old picture of her are noticed', () => {
  const problems = (change, paths = assets()) => { const other = structuredClone(ledger); change(other); return problemsOf(other, paths, bytesOf).join('\n'); };
  const file = (all, end) => all.files.find(({ path }) => path.endsWith(end));
  assert.match(problems(() => {}, [...assets(), 'packages/embodiment/sample/extra.ktx2']), /extra\.ktx2 is not listed/u);
  assert.match(problems((all) => { all.files = all.files.filter(({ path }) => !path.endsWith('surface.webp')); }), /surface\.webp is not listed/u);
  assert.match(problems((all) => { file(all, 'jacket.glb').sha256 = '0'.repeat(64); }), /jacket\.glb is not the file/u);
  assert.match(problems((all) => { file(all, 'jacket.glb').path += '2'; }), /jacket\.glb2 does not exist/u);
  assert.match(problems((all) => { file(all, 'jacket.glb').grant = 'found'; }), /"found", which nobody describes/u);
  assert.match(problems((all) => { all.grants.room.redistribution = ''; }), /"room" does not say its redistribution/u);
  assert.match(problems((all) => { file(all, 'start.webp').shows['packages/embodiment/sample/figure.vrm'] = '0'.repeat(64); }), /start\.webp shows another/u);
  for (const path of ['a/b.exr', 'a/b.mp3', 'a/b', 'packages/embodiment/sample/sidecars/x.json']) assert.ok(isAsset(path), path);
});

test('what is built for others has only listed assets in it', () => {
  const listed = new Set(ledger.files.map(({ sha256 }) => sha256));
  const folder = mkdtempSync(join(tmpdir(), 'built-'));
  try {
    for (const [config, name] of [['app/vite.config.ts', 'app'], ['vite.config.ts', 'package']]) {
      const out = join(folder, name);
      execFileSync(process.execPath, [join(ROOT, 'companion-ui/node_modules/vite/bin/vite.js'), 'build', '--config', config, '--outDir', out, '--logLevel', 'error'], { cwd: HERE, stdio: ['ignore', 'ignore', 'inherit'] });
      // What a build writes as JSON is the description of the figure, read as a file.
      const found = readdirSync(out, { recursive: true, withFileTypes: true }).filter(one => one.isFile() && (isAsset(one.name) || one.name.endsWith('.json'))).map(one => join(one.parentPath, one.name));
      assert.ok(found.length > 7, `${name}: ${found.length}`);
      for (const path of found) assert.ok(listed.has(digestOf(readFileSync(path))), `${path.slice(folder.length + 1)} is not listed`);
    }
  } finally { rmSync(folder, { recursive: true }); }
  const { files } = JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8'));
  const [{ files: packed }] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: HERE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  assert.ok(files.includes('assets.json'));
  const sample = packed.map(({ path }) => `packages/embodiment/${path}`).filter(path => path.includes('/sample/') && isAsset(path));
  assert.ok(sample.length > 20);
  for (const path of sample) assert.ok(ledger.files.some(one => one.path === path), path);
});
