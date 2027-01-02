// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { Box3, BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Raycaster, Texture, Vector2, Vector3, type Object3D } from 'three';
import { changeScene, type RoomEdit } from '../documents/room-edits.js';
import { RoomView } from './furniture.js';
import { Room } from './room.js';
import type { Scene, SceneObject } from './scene.js';
import { STUDIO } from './studio.js';

const object = (id: string, { world, ...more }: Omit<SceneObject, 'id' | 'mass' | 'anchors'>): SceneObject => ({ id, world, mass: 0, anchors: [], ...more });
/** The group of an object: the one that stands in its place and is no shade on the floor. */
function thing(view: RoomView, room: Room, id: string): Object3D {
  const { p } = room.place(id)!;
  return view.root.children.find(one => one.type === 'Group' && one.position.distanceTo(new Vector3(...p)) < 1e-6 && one.children.length > 0 && one.position.lengthSq() > 0)!;
}
const meshes = (root: Object3D): Mesh[] => { const found: Mesh[] = []; root.traverse((one) => { if (one instanceof Mesh) found.push(one); }); return found; };
const apply = (room: Room, edit: RoomEdit): void => { room.change(changeScene(room.scene, edit)!); };

it('draws every object as large as it is and where it is', () => {
  const scene: Scene = { ...STUDIO, objects: [...STUDIO.objects, object('pillar', { shape: 'cylinder', size: [0.4, 2, 0.4], world: { p: [-2, 1, 2], q: [0, 0, 0, 1] } }), object('block', { shape: 'box', size: [0.3, 0.2, 0.5], world: { p: [-2, 0.1, -2], q: [0, 0, 0, 1] } })] };
  const room = new Room(scene);
  const view = new RoomView(room);
  view.root.updateMatrixWorld(true);
  for (const { id, size, world } of scene.objects.filter(one => one.id !== 'cup')) {
    const bounds = new Box3().setFromObject(thing(view, room, id));
    bounds.getSize(new Vector3()).toArray().forEach((extent, axis) => { expect(extent).toBeCloseTo(size[axis]!, 2); });
    expect(bounds.getCenter(new Vector3()).distanceTo(new Vector3(...world.p))).toBeLessThan(0.01);
  }
  expect(view.wanting).toEqual([]);
  view.dispose();
});

it('follows what moves, and says when there is nothing new to draw', () => {
  const room = new Room(STUDIO);
  const view = new RoomView(room);
  const cup = thing(view, room, 'cup');
  expect(view.follow()).toBe(false);
  room.move('cup', { p: [1, 0.05, 1], q: [0, 0, 0, 1] });
  expect(view.follow()).toBe(true);
  expect(cup.position.toArray()).toEqual([1, 0.05, 1]);
  // Somebody drags it: only the picture goes along.
  view.lead('cup', { p: [2, 0.05, 1], q: [0, 0, 0, 1] });
  expect(view.follow()).toBe(true);
  expect([cup.position.x, room.place('cup')!.p[0]]).toEqual([2, 1]);
  view.lead(null);
  view.follow();
  expect(cup.position.x).toBe(1);
});

it('throws shadows only from what can be moved, and lets no wall take one', () => {
  const room = new Room(STUDIO);
  const view = new RoomView(room);
  expect([thing(view, room, 'cup'), thing(view, room, 'desk')].map(one => meshes(one).every(mesh => mesh.castShadow))).toEqual([true, false]);
  expect(meshes(view.root).filter(mesh => !mesh.receiveShadow)).toHaveLength(12);
});

it('builds anew only what looks different after an edit, and has just that prepared', () => {
  const room = new Room(STUDIO);
  const prepared: Object3D[] = [];
  const view = new RoomView(room, (added) => { prepared.push(added); });
  const [bench, desk] = [thing(view, room, 'bench'), thing(view, room, 'desk')];
  const freed = vi.fn();
  for (const { geometry } of meshes(desk)) geometry.addEventListener('dispose', freed);
  const parts = meshes(desk).length;
  apply(room, { kind: 'resize', id: 'desk', size: [0.6, 0.6, 0.8] });
  apply(room, { kind: 'move', id: 'bench', world: { p: [-1, 0.23, -1.6], q: [0, 0, 0, 1] } });
  expect(view.follow()).toBe(true);
  expect([freed.mock.calls.length, desk.parent, prepared]).toEqual([parts, null, [thing(view, room, 'desk')]]);
  expect([thing(view, room, 'bench') === bench, bench.position.x]).toEqual([true, -1]);
  apply(room, { kind: 'remove', id: 'desk' });
  view.follow();
  expect(view.place('desk')).toBeNull();
  expect(view.root.children.filter(one => one.type === 'Group')).toHaveLength(3);
  // A seat makes a bench of a block.
  const before = thing(view, room, 'bench').children.length;
  apply(room, { kind: 'anchors', id: 'bench', anchors: [] });
  view.follow();
  expect([before > 1, thing(view, room, 'bench').children.length]).toEqual([true, 1]);
});

it('builds another floor and other walls for a room of another size', () => {
  const room = new Room(STUDIO);
  const view = new RoomView(room);
  room.change({ ...STUDIO, size: [8, 4] });
  view.follow();
  view.root.updateMatrixWorld(true);
  const wallTo = (x: number, z: number): number => new Raycaster(new Vector3(0, 2, 0), new Vector3(x, 0, z)).intersectObject(view.root, true)[0]!.distance;
  expect([wallTo(1, 0), wallTo(-1, 0), wallTo(0, 1), wallTo(0, -1)].map(far => Math.round(far * 10) / 10)).toEqual([4, 4, 2, 2]);
});

it('leaves no empty space in the picture, from wherever somebody looks at a room of any size', () => {
  const ray = new Raycaster();
  for (const size of [[2, 2], [3, 9], [6, 6], [20, 4]] as const) {
    const view = new RoomView(new Room({ ...STUDIO, size: [...size], objects: [] }));
    view.root.updateMatrixWorld(true);
    for (const aspect of [0.4, 1.8]) {
      const camera = new PerspectiveCamera(26, aspect, 0.05, 40);
      for (const far of [1, 4, 9]) for (let turn = 0; turn < 360; turn += 15) for (const from of [58, 90, 97]) {
        camera.position.setFromSphericalCoords(far, Math.PI / 2, turn * Math.PI / 180).setY(Math.max(0.1, 0.7 + far * Math.cos(from * Math.PI / 180)));
        camera.lookAt(0, 0.7, 0);
        camera.updateMatrixWorld();
        for (const x of [-1, 0, 1]) for (const y of [-1, 1]) {
          ray.setFromCamera(new Vector2(x, y), camera);
          expect(ray.intersectObject(view.root, true).length, `${size.join(' x ')} m, from ${far} m and ${turn} degrees`).toBeGreaterThan(0);
        }
      }
    }
    view.dispose();
  }
});

it('puts a model in place of the plain shape, keeps it through other edits, and frees it with its object', () => {
  const asset = 'things/desk.glb';
  const room = new Room({ ...STUDIO, objects: STUDIO.objects.map(one => (one.id === 'desk' ? { ...one, asset } : one)) });
  const view = new RoomView(room);
  expect(view.wanting).toEqual([{ id: 'desk', path: asset }]);
  const picture = new Texture();
  const model = new Mesh(new BoxGeometry(1, 1, 1).translate(5, 5, 5), new MeshStandardMaterial({ map: picture }));
  view.dress('desk', model);
  view.root.updateMatrixWorld(true);
  const middle = (): Vector3 => new Box3().setFromObject(model).getCenter(new Vector3());
  expect(middle().distanceTo(new Vector3(1.7, 0.38, 0))).toBeLessThan(1e-6);
  expect([view.wanting, thing(view, room, 'desk').children]).toEqual([[], [model]]);
  apply(room, { kind: 'move', id: 'desk', world: { p: [1, 0.38, 0], q: [0, 0, 0, 1] } });
  apply(room, { kind: 'anchors', id: 'desk', anchors: [] });
  view.follow();
  view.root.updateMatrixWorld(true);
  expect(middle().x).toBeCloseTo(1, 6);
  const freed = vi.fn();
  picture.addEventListener('dispose', freed);
  apply(room, { kind: 'remove', id: 'desk' });
  view.follow();
  expect([model.parent, freed.mock.calls.length]).toEqual([null, 1]);
});
