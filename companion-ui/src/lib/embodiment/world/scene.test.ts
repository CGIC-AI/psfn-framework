import { expect, it } from 'vitest';
import { parseScene } from './scene.js';
import { STUDIO } from './studio.js';

type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const changed = (change: (scene: Loose) => void): Loose => { const scene = structuredClone(STUDIO) as Loose; change(scene); return scene; };

it('reads the room that comes with the engine as it is', () => {
  const read = parseScene(JSON.parse(JSON.stringify(STUDIO)))!;
  expect(read.objects.map(({ id, anchors }) => [id, anchors.map(anchor => anchor.id)])).toEqual(STUDIO.objects.map(({ id, anchors }) => [id, anchors.map(anchor => anchor.id)]));
  const [bench, desk, cup] = read.objects;
  expect(bench!.world.p[1] + bench!.size[1] / 2).toBeCloseTo(0.46, 9);
  // The cup stands on the desk.
  expect(cup!.world.p[1] - cup!.size[1] / 2).toBeCloseTo(desk!.world.p[1] + desk!.size[1] / 2, 9);
});

it.each<[string, (scene: Loose) => void]>([
  ['another version', (scene) => { scene.schema = 'psfn.scene/2'; }],
  ['a field that nobody knows', (scene) => { scene.objects[0].script = 'x'; }],
  ['the same name twice', (scene) => { scene.objects[1].id = 'bench'; }],
  ['the name of the person', (scene) => { scene.objects[0].id = 'viewer'; }],
  ['a path that leads out', (scene) => { scene.objects[0].asset = '../secret.glb'; }],
  ['an address', (scene) => { scene.objects[0].asset = 'https://example.org/a.glb'; }],
  ['a turn that is none', (scene) => { scene.spawn.q = [0, 0, 0, 2]; }],
  ['a number that is none', (scene) => { scene.objects[0].size[0] = Number.NaN; }],
  ['a seat without a way to it', (scene) => { scene.objects[0].anchors.pop(); }],
  ['an oval cylinder', (scene) => { scene.objects[2].size[0] = 0.2; }],
  ['negative weight', (scene) => { scene.objects[2].mass = -1; }],
])('refuses %s', (_, change) => { expect(parseScene(changed(change))).toBeNull(); });
