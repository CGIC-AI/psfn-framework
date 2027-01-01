// @vitest-environment node
import { expect, it } from 'vitest';
import { parseScene } from './scene.js';
import { STUDIO } from './studio.js';

type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const IDS = [['a letter and 63 more', `a${'b_-9'.repeat(15)}xyz`, true], ['one more than that', `a${'b_-9'.repeat(15)}wxyz`, false], ['a digit first', '1desk', false], ['a dot', 'a.b', false]] as const;
const changed = (change: (scene: Loose) => void): Loose => { const scene = structuredClone(STUDIO) as Loose; change(scene); return scene; };

it('reads the room that comes with the engine as it is', () => {
  const read = parseScene(JSON.parse(JSON.stringify(STUDIO)))!;
  expect(read.objects.map(({ id, anchors }) => [id, anchors.map(anchor => anchor.id)])).toEqual(STUDIO.objects.map(({ id, anchors }) => [id, anchors.map(anchor => anchor.id)]));
  const [bench, desk, cup] = read.objects;
  expect(bench!.world.p[1] + bench!.size[1] / 2).toBeCloseTo(0.46, 9);
  // The cup stands on the desk.
  expect(cup!.world.p[1] - cup!.size[1] / 2).toBeCloseTo(desk!.world.p[1] + desk!.size[1] / 2, 9);
});

it('has the studio of the specification', () => {
  const [bench, desk, cup] = STUDIO.objects;
  expect(STUDIO.size).toEqual([6, 6]);
  expect([bench!.world.p[1] + bench!.size[1] / 2, desk!.world.p[1] + desk!.size[1] / 2]).toEqual([0.46, 0.76]);
  // She looks along +z, so that her left is at +x.
  expect(desk!.world.p[0]).toBeGreaterThan(1);
  expect(cup!.world.p[1]).toBe(0.81);
  const pad = desk!.anchors.find(({ id }) => id === 'deskPad')!;
  const [x, z] = [desk!.world.p[0] + pad.local.p[0], desk!.world.p[2] + pad.local.p[2]];
  expect(Math.hypot(x - cup!.world.p[0], z - cup!.world.p[2])).toBeCloseTo(0.24, 9);
  expect(cup!.anchors[0]!.local.p[2]).toBe(-0.04);
});

it.each(IDS)('takes or refuses a name with %s', (_, id, fine) => {
  expect(parseScene(changed((scene) => { scene.objects[1].id = id; })) !== null).toBe(fine);
});

it('makes a turn that is a little too long exactly one long', () => {
  const read = parseScene(changed((scene) => { scene.spawn.q = [0, 0.6 * 1.00005, 0, 0.8 * 1.00005]; }))!;
  expect(Math.hypot(...read.spawn.q)).toBeCloseTo(1, 12);
  expect(read.spawn.q[1]).toBeCloseTo(0.6, 9);
  expect(parseScene(changed((scene) => { scene.spawn.q = [0, 0.6 * 1.001, 0, 0.8 * 1.001]; }))).toBeNull();
});

it('takes 127 places to go to or look at, and not one more', () => {
  const grown = (count: number): Loose => changed((scene) => {
    const more = count - scene.objects.reduce((sum: number, { anchors }: Loose) => sum + anchors.length, 0);
    for (let at = 0; at < more; at += 1) scene.objects[1].anchors.push({ id: `spot${at}`, kind: 'surface', local: { p: [0, 0.38, 0], q: [0, 0, 0, 1] } });
  });
  expect(parseScene(grown(127))).not.toBeNull();
  expect(parseScene(grown(128))).toBeNull();
});

it.each<[string, (scene: Loose) => void]>([
  ['another version', (scene) => { scene.schema = 'psfn.scene/3'; }],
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
