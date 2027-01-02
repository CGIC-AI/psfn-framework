import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, PerspectiveCamera, Raycaster, Vector2, Vector3 } from 'three';
import { changeScene, type RoomEdit } from '../documents/room-edits.js';
import type { Figure } from '../framing.js';
import { RoomView } from '../world/furniture.js';
import { headingOf, type Standing } from '../world/place.js';
import { asked } from '../reach/operations.js';
import { Room } from '../world/room.js';
import type { Scene } from '../world/scene.js';
import { STUDIO } from '../world/studio.js';
import { createRoomEditing, type RoomEditor, type RoomReport } from './room.js';

const [WIDTH, HEIGHT] = [600, 800];
const FIGURE: Figure = { x: 0, z: 0, floor: 0, knees: 0.4, hips: 0.85, shoulders: 1.3, eyes: 1.5, crown: 1.65, halfWidth: 0.3 };
let canvas: HTMLCanvasElement;
let camera: PerspectiveCamera;
let room: Room;
let view: RoomView;
let editor: RoomEditor;
let inside: { figure: Figure; standing: Standing; seat: string | null } | null;
let present: boolean;
let edits: RoomEdit[];
let reports: RoomReport[];
const holding = vi.fn();
const stand = vi.fn(async (to: Standing) => { inside = { ...inside!, standing: to, seat: null }; });
const model = vi.fn(async (_path: string, _signal: AbortSignal): Promise<Group | null> => null);

function seen(place: Vector3): [number, number] {
  const { x, y } = place.clone().project(camera);
  return [(x + 1) / 2 * WIDTH, (1 - y) / 2 * HEIGHT];
}
/** Where something stands in the picture, and where a point of the floor is. */
const at = (id: string): [number, number] => seen(new Vector3(...view.place(id)!.p));
const mark = (id: string): [number, number] => { editor.draw(); return seen(placeOf(id)); };
/** The badges come after the two handles in the order they were made. */
function placeOf(id: string): Vector3 {
  const names = ['height', 'turn', 'focused', ...room.scene.objects.flatMap(({ anchors }) => anchors.map(anchor => anchor.id))];
  return editor.group.children.filter(one => one.type === 'Sprite')[names.indexOf(id)]!.position;
}
function send(type: string, [clientX, clientY]: readonly [number, number], { pointerId = 1, pointerType = 'mouse' } = {}): boolean {
  const event = new PointerEvent(type, { clientX, clientY, pointerId, pointerType, bubbles: true, button: 0 });
  const taken = type === 'pointerdown' && editor.touch(event);
  canvas.dispatchEvent(event);
  return taken;
}
function drag(from: readonly [number, number], to: readonly [number, number]): void {
  expect(send('pointerdown', from)).toBe(true);
  send('pointermove', [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]);
  send('pointermove', to);
  send('pointerup', to);
}
const press = (key: string, shiftKey = false): boolean => canvas.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
/** A page that agrees with everything that is a valid room. */
function agree(): void {
  editor.onEdit((edit) => {
    edits.push(edit);
    const scene = changeScene(room.scene, edit);
    if (scene) void editor.show(scene);
    return scene;
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  canvas = document.body.appendChild(document.createElement('canvas'));
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, WIDTH, HEIGHT);
  Object.defineProperty(canvas, 'clientHeight', { value: HEIGHT });
  camera = new PerspectiveCamera(40, WIDTH / HEIGHT, 0.05, 40);
  camera.position.set(0, 2, 6);
  camera.lookAt(0, 0.6, 0);
  camera.updateMatrixWorld();
  room = new Room(STUDIO);
  view = new RoomView(room);
  inside = { figure: FIGURE, standing: { x: 0, z: 0, yaw: 0 }, seat: null };
  [present, edits, reports] = [true, [], []];
  for (const spy of [holding, stand, model]) spy.mockClear();
  editor = createRoomEditing({
    canvas, subject: () => (present ? { room, view, inside } : null), camera: () => camera, changed: () => undefined, holding, stand, model,
    takeUp: async () => undefined, report: (report) => { reports.push(report); },
    cast({ clientX, clientY }) {
      const caster = new Raycaster();
      caster.setFromCamera(new Vector2(clientX / WIDTH * 2 - 1, 1 - clientY / HEIGHT * 2), camera);
      return caster.ray;
    },
  });
  editor.enable(true);
});
afterEach(() => { editor.dispose(); canvas.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('choosing', () => {
  it('takes a cup beside its shape before the desk it stands on, and the desk elsewhere', () => {
    const [x, y] = at('cup');
    // Six pixels wide in this picture, and still hit 15 pixels beside it.
    send('pointerdown', [x - 15, y - 10], { pointerType: 'touch' });
    expect(editor.selected).toBe('cup');
    send('pointerup', [x - 15, y - 10]);
    send('pointerdown', at('desk'));
    expect(editor.selected).toBe('desk');
  });

  it('takes no cup through a wall in front of it', () => {
    const wall = { id: 'wall', shape: 'box', size: [3, 2, 0.1], world: { p: [1.4, 1, 1.5], q: [0, 0, 0, 1] }, mass: 0, anchors: [] } as const;
    void editor.show({ ...STUDIO, objects: [...STUDIO.objects, wall] });
    send('pointerdown', at('cup'));
    expect(editor.selected).toBe('wall');
  });

  it('takes an anchor only of what is chosen, and nothing with a tap on the floor', () => {
    const front = mark('deskFront');
    expect(send('pointerdown', front)).toBe(false);
    editor.select('desk');
    expect(send('pointerdown', mark('deskFront'))).toBe(true);
    send('pointerup', front);
    expect(editor.selected).toBe('deskFront');
    expect(send('pointerdown', [20, 780])).toBe(false);
    send('pointerup', [20, 780]);
    expect(editor.selected).toBeNull();
  });

  it('goes on taking a small thing whose anchor covers it, until the anchor is chosen', () => {
    send('pointerdown', at('cup'));
    send('pointerup', at('cup'));
    send('pointerdown', mark('cupGrip'));
    expect(editor.selected).toBe('cup');
    send('pointerup', at('cup'));
    editor.select('cupGrip');
    send('pointerdown', mark('cupGrip'));
    expect(editor.selected).toBe('cupGrip');
  });

  it('keeps what is chosen when the view is only turned, and tells who listens', () => {
    const changed = vi.fn();
    const stop = editor.onChange(changed);
    editor.select('bench');
    send('pointerdown', [20, 780]);
    send('pointermove', [120, 780]);
    send('pointerup', [120, 780]);
    expect([editor.selected, changed.mock.calls.length]).toEqual(['bench', 1]);
    stop();
    editor.setTool('turn');
    expect([editor.tool, changed.mock.calls.length]).toEqual(['turn', 1]);
    editor.select('nothing');
    expect(editor.selected).toBe('bench');
  });

  it('is deaf while it is off', () => {
    editor.enable(false);
    expect(send('pointerdown', at('desk'))).toBe(false);
    editor.draw();
    expect(editor.group.visible).toBe(false);
  });
});

describe('dragging', () => {
  it('makes one edit of one drag, with the foot of the thing under the finger and the camera still', () => {
    agree();
    const [x, y] = at('bench');
    const foot = seen(new Vector3(0, 0, -1.6));
    expect(send('pointerdown', [x, y])).toBe(true);
    expect(holding).toHaveBeenLastCalledWith(true);
    for (const step of [0.3, 0.7, 1]) send('pointermove', [x - 120 * step, y + 40 * step]);
    // Nothing but the picture has moved so far.
    expect([room.place('bench')!.p[0], edits.length, view.place('bench')!.p[0] < -0.5]).toEqual([0, 0, true]);
    send('pointerup', [x - 120, y + 40]);
    expect(holding).toHaveBeenLastCalledWith(false);
    expect(edits).toHaveLength(1);
    const { p } = room.place('bench')!;
    expect(edits[0]).toEqual({ kind: 'move', id: 'bench', world: { p, q: [0, 0, 0, 1] } });
    expect(p[1]).toBe(0.23);
    const [nowX, nowY] = seen(new Vector3(p[0], 0, p[2]));
    expect(Math.hypot(nowX - foot[0] + 120, nowY - foot[1] - 40)).toBeLessThan(0.01);
  });

  it.each(['null', 'Escape', 'pointercancel', 'off'])('puts a thing back after %s', (way) => {
    editor.onEdit((edit) => { edits.push(edit); return null; });
    const [x, y] = at('desk');
    send('pointerdown', [x, y]);
    send('pointermove', [x - 80, y]);
    expect(view.place('desk')!.p[0]).toBeLessThan(1.5);
    if (way === 'null') send('pointerup', [x - 80, y]);
    else if (way === 'off') editor.enable(false);
    else if (way === 'Escape') press('Escape');
    else send('pointercancel', [x - 80, y]);
    expect(view.place('desk')!.p).toEqual([1.7, 0.38, 0]);
    expect([edits.length, editor.holding]).toEqual([way === 'null' ? 1 : 0, false]);
  });

  it.each(asked('room'))('answers the operation %s with the input %s', (operation, input) => {
    agree();
    const keys = input === 'arrow' || input === 'Enter';
    const [x, y] = at('bench');
    if (keys) editor.select('bench');
    else if (operation !== 'select' && operation !== 'begin') send('pointerdown', [x, y]);
    if (input === 'Enter') press('ArrowUp', true);
    else if (['commit', 'cancel', 'release'].includes(operation)) send('pointermove', [x - 120, y + 40]);
    ({
      Tab: () => press('Tab'), Escape: () => press('Escape'), Enter: () => press('Enter'), arrow: () => press('ArrowUp', true), blur: () => window.dispatchEvent(new Event('blur')),
      pointerdown: () => send('pointerdown', [x, y]), pointermove: () => send('pointermove', [x - 120, y + 40]), pointerup: () => send('pointerup', [x - 120, y + 40]),
      pointercancel: () => send('pointercancel', [x, y]), lostpointercapture: () => send('lostpointercapture', [x, y]),
    } as const)[input]();
    const stays = operation === 'commit' || operation === 'release';
    expect([editor.selected, editor.holding, edits.length]).toEqual(['bench', operation === 'update' || input === 'pointerdown', stays ? 1 : 0]);
    const [nowX, , nowZ] = view.place('bench')!.p;
    expect(Math.hypot(nowX, nowZ + 1.6) > 0.05).toBe(stays || operation === 'update');
  });

  it('keeps to steps, to the walls and to the ground', () => {
    agree();
    editor.setSnap({ step: 0.25, angle: 0, floor: true });
    const [x, y] = at('cup');
    drag([x, y], [x - 130, y + 30]);
    const { p } = room.place('cup')!;
    expect([p[0] % 0.25, p[2] % 0.25].map(Math.abs)).toEqual([0, 0]);
    expect(p[1]).toBeCloseTo(0.05, 9);
    drag(at('bench'), [-3000, 600]);
    expect(room.place('bench')!.p[0]).toBeCloseTo(-2.4, 9);
  });

  it('lifts by one handle and turns by the other, each in its steps', () => {
    agree();
    editor.select('desk');
    editor.setSnap({ step: 0.1, angle: Math.PI / 4, floor: false });
    const [x, y] = mark('height');
    drag([x, y], [x + 50, y - 60]);
    const { p: [a, high, b] } = room.place('desk')!;
    expect([a, b]).toEqual([1.7, 0]);
    expect((high - 0.38) / 0.1).toBeCloseTo(Math.round((high - 0.38) / 0.1), 6);
    expect(high).toBeGreaterThan(0.5);
    const turn = mark('turn');
    drag(turn, [turn[0] + 85, turn[1]]);
    expect(headingOf(room.place('desk')!.q)).toBeCloseTo(Math.PI / 4, 9);
    expect(edits.map(({ kind }) => kind)).toEqual(['move', 'move']);
  });

  it('moves an anchor on its object, which stays', () => {
    agree();
    editor.select('desk');
    const [x, y] = mark('deskFront');
    drag([x, y], [x - 40, y]);
    const [edit] = edits;
    expect(edit).toMatchObject({ kind: 'anchors', id: 'desk' });
    const [front, pad] = room.scene.objects[1]!.anchors;
    expect(front!.local.p[0]).toBeLessThan(-0.7);
    expect(front!.local.p[1]).toBeCloseTo(-0.38, 9);
    expect(headingOf(front!.local.q)).toBeCloseTo(Math.PI / 2, 9);
    expect(pad).toEqual(STUDIO.objects[1]!.anchors[1]);
    expect(room.place('desk')!.p).toEqual([1.7, 0.38, 0]);
  });

  it('brings a cup back to where the scene has it, from where she has carried it', () => {
    agree();
    editor.setSnap({ step: 0, angle: 0, floor: false });
    const home = STUDIO.objects[2]!.world;
    room.move('cup', { p: [1.0, 0.81, 0.12], q: home.q });
    view.follow();
    editor.select('cup');
    for (let step = 0; step < 27; step += 1) press('ArrowRight');
    press('Enter');
    expect(edits).toHaveLength(1);
    expect(room.place('cup')!.p[0]).toBeCloseTo(1.54, 9);
  });

  it('serves the keys: arrows along the room, faster with Shift, one edit for all that follow each other', () => {
    agree();
    editor.select('bench');
    expect(press('ArrowLeft')).toBe(false);
    press('ArrowUp', true);
    press('PageUp');
    expect([edits.length, editor.holding]).toEqual([0, true]);
    vi.advanceTimersByTime(1000);
    expect([edits.length, editor.holding]).toEqual([1, false]);
    const { p: [x, y, z] } = room.place('bench')!;
    expect([x, y, z].map(value => Math.round(value * 1000))).toEqual([-20, 250, -1680]);
    press('ArrowLeft');
    press('Escape');
    vi.advanceTimersByTime(1000);
    expect([edits.length, view.place('bench')!.p[0]]).toEqual([1, x]);
    editor.setTool('turn');
    press('ArrowRight');
    press('Enter');
    expect(headingOf(room.place('bench')!.q)).toBeCloseTo(Math.PI / 36, 9);
    // All things and their anchors one after the other, and then the page goes on.
    editor.select(null);
    const order: (string | null)[] = [];
    while (!press('Tab')) order.push(editor.selected);
    expect(order).toEqual(['bench', 'benchSeat', 'benchFront', 'desk', 'deskFront', 'deskPad', 'cup', 'cupGrip']);
  });
});

describe('showing an edited room', () => {
  const box = (x: number, z: number, more: object = {}): Scene => changeScene(room.scene, {
    kind: 'add', object: { id: 'box', shape: 'box', size: [0.5, 0.5, 0.5], world: { p: [x, 0.25, z], q: [0, 0, 0, 1] }, mass: 0, anchors: [], ...more },
  })!;

  it('leaves her where she is, and puts her aside only when something stands in her place', async () => {
    await editor.show(box(1, 1.5));
    expect([stand.mock.calls.length, reports.length]).toEqual([0, 0]);
    await editor.show(changeScene(room.scene, { kind: 'move', id: 'box', world: { p: [0.1, 0.25, 0], q: [0, 0, 0, 1] } })!);
    expect(stand).toHaveBeenCalledOnce();
    const [to] = stand.mock.calls[0]!;
    expect(reports).toEqual([{ kind: 'movedAside', to }]);
    // Beside the box, on the side she was on, and no further than she has to.
    expect(to.x).toBeLessThan(-0.37);
    expect(Math.hypot(to.x, to.z)).toBeLessThan(0.6);
    // The next edit finds her there.
    await editor.show(changeScene(room.scene, { kind: 'weigh', id: 'cup', mass: 0.3 })!);
    expect(stand).toHaveBeenCalledOnce();
  });

  it('draws an edited object where it is, with marks of its own, and forgets what is gone', async () => {
    editor.select('cupGrip');
    await editor.show(box(1, 1.5));
    editor.draw();
    const count = editor.group.children.length;
    await editor.show(changeScene(room.scene, { kind: 'remove', id: 'cup' })!);
    editor.draw();
    // Two shapes, and a badge with its arrow.
    expect(editor.group.children.length).toBe(count - 4);
    expect([editor.selected, view.place('cup')]).toEqual([null, null]);
  });

  it('shows the model of an object, and its plain shape with a report when that cannot be read', async () => {
    const thing = new Group().add(new Mesh(new BoxGeometry(0.4, 0.4, 0.4).translate(3, 0, 0), new MeshStandardMaterial()));
    model.mockResolvedValueOnce(thing);
    await editor.show(box(1, 1.5, { asset: 'box.glb' }));
    expect(model).toHaveBeenCalledExactlyOnceWith('box.glb', expect.any(AbortSignal));
    expect(thing.parent).not.toBeNull();
    view.root.updateMatrixWorld(true);
    expect(thing.getWorldPosition(new Vector3()).x).toBeCloseTo(1 - 3, 6);
    const broken = new Error('no model');
    model.mockRejectedValueOnce(broken);
    await editor.show({ ...room.scene, objects: room.scene.objects.map(object => (object.id === 'box' ? { ...object, asset: 'other.glb' } : object)) });
    expect(reports).toEqual([{ kind: 'plainShape', id: 'box', path: 'other.glb', error: broken }]);
    expect([thing.parent, view.place('box')!.p[0]]).toEqual([null, 1]);
    // Another edit does not ask again.
    await editor.show(changeScene(room.scene, { kind: 'remove', id: 'cup' })!);
    expect(model).toHaveBeenCalledTimes(2);
  });

  it('refuses without a room, and forgets a drag in a room that is gone', async () => {
    const [x, y] = at('desk');
    send('pointerdown', [x, y]);
    send('pointermove', [x - 80, y]);
    present = false;
    editor.draw();
    expect([editor.holding, editor.group.visible]).toEqual([false, false]);
    await expect(editor.show(STUDIO)).rejects.toThrow('There is no room to edit.');
  });
});
