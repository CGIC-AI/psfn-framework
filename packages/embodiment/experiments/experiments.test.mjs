import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, globSync, mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const HERE = import.meta.dirname;
const PACKAGE = resolve(HERE, '..');
const REPOSITORY = resolve(PACKAGE, '../..');
const requireThere = createRequire(join(REPOSITORY, 'companion-ui/package.json'));
const CHROME = process.env.CHROME ?? '/usr/bin/google-chrome';
const experiment = (name) => {
  const folder = mkdtempSync(join(tmpdir(), 'experiment-'));
  execFileSync(process.execPath, [join(HERE, 'run.mjs'), name, folder, '--quick'], { stdio: 'pipe' });
  const text = readFileSync(join(folder, `${name}.json`), 'utf8');
  for (const own of [hostname(), userInfo().homedir]) assert.ok(!text.includes(own), 'A result says whose machine it is.');
  return JSON.parse(text);
};

test('the cloth of the installed Rapier follows its pins but does not come to rest on two rods, which is why ours ships', async () => {
  const rapier = requireThere('@dimforge/rapier3d-compat');
  await rapier.init();
  const world = new rapier.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = 1 / 60;
  const waist = [...Array(48).keys()];
  const cloth = world.createSoftBody(rapier.SoftBodyDesc.clothTube({ x: 0, y: 1, z: 0 }, { x: 0, y: -0.43, z: 0 }, 0.115, 0.15, 48, 15)
    .setSoftness(60, 1).setMass(0.12).setPinnedParticles(waist).setParticleRadius(0.003).setLinearDamping(5).setCanSleep(false));
  for (const x of [-0.08, 0.08]) world.createCollider(rapier.ColliderDesc.capsule(0.25, 0.08).setTranslation(x, 0.75, 0));
  const from = cloth.particlePosition(0);
  cloth.setParticleKinematicTarget(0, { x: from.x + 0.001, y: from.y, z: from.z });
  world.step();
  assert.ok(Math.abs(cloth.particlePosition(0).x - from.x - 0.001) < 1e-5);
  for (let step = 0; step < 480; step += 1) world.step();
  let most = 0;
  let before = cloth.particlePositions();
  for (let step = 0; step < 60; step += 1) {
    world.step();
    const now = cloth.particlePositions();
    for (let at = 0; at < now.length; at += 3) most = Math.max(most, Math.hypot(now[at] - before[at], now[at + 1] - before[at + 1], now[at + 2] - before[at + 2]));
    before = now;
  }
  // Once this fails, run.mjs cloth says whether the two should change places.
  assert.ok(most > 0.0005, `It goes ${most * 1000} mm in a step.`);
});

test('soft parts: ours gives way to a finger and comes back within its cost, a spring does not give way', () => {
  const { results, versions, seed, machine } = experiment('tissue');
  assert.ok(versions.three && versions['@dimforge/rapier3d-compat'] && machine.processor && Number.isInteger(seed));
  const of = name => results.find(one => one.name.startsWith(name));
  assert.ok(of('own').quality.inFinger < 1 && of('own').quality.left < 1);
  assert.ok(of('springs').quality.inFinger > 10);
  assert.ok(of('Rapier').quality.inFinger < 3);
});

test('limbs: both arms keep every gate but time, and leave no joint behind', { skip: !existsSync(CHROME) && 'There is no Chrome here.' }, () => {
  const { results, profiles } = experiment('limbs');
  const arms = results.find(({ name }) => name === 'both arms');
  // Another program may take the processor away in the middle of a step.
  assert.deepEqual(arms.misses.filter(miss => miss !== 'costP95'), []);
  assert.equal(arms.quality.leftover, 0);
  assert.ok(arms.quality.gave.wrist > 30);
  assert.deepEqual(Object.keys(profiles), ['high', 'standard', 'low']);
});

test('the WebGPU page goes back to WebGL 2 where there is none and where it breaks', { skip: !existsSync(CHROME) && 'There is no Chrome here.' }, () => {
  const { fallback, views } = experiment('webgpu');
  assert.equal(fallback.withoutWebgpu.used, 'webgl2');
  assert.ok(fallback.withoutWebgpu.why);
  // Not every machine has a graphics card that WebGPU can use.
  if (!fallback.brokenOnTheWay) return;
  assert.deepEqual(fallback.brokenOnTheWay, { used: 'webgl2', why: 'Broken on purpose.' });
  const sample = views.find(({ look }) => look === 'sample');
  assert.ok(sample.mean < 3, `The pictures differ by ${sample.mean} of 255.`);
});

test('nothing that ships draws with WebGPU or brings the experiments along', () => {
  const shipped = ['companion-ui/src', 'packages/embodiment/src', 'packages/embodiment/app/src'].flatMap(folder => globSync(`${folder}/**/*.{ts,tsx}`, { cwd: REPOSITORY }));
  assert.ok(shipped.length > 100);
  for (const file of shipped) assert.doesNotMatch(readFileSync(join(REPOSITORY, file), 'utf8'), /three\/(?:webgpu|tsl)|three-vrm\/nodes|navigator\.gpu|embodiment\/experiments/u, file);
  const { files } = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8'));
  assert.ok(!files.some(file => /^(?:\.\/)?(?:experiments|\*|\.$)/u.test(file)));
});
