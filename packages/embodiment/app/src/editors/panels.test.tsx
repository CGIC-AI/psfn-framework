import { StrictMode, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { goesOnWith, type Assets } from '@cgic/psfn-embodiment/worlds';
import { EngineContext } from '../context.js';
import type { Engine } from '../engine.js';
import { fakeApp } from './fake-stage.js';
import { LookPanel } from './look.js';
import { MotionPanel } from './motion.js';
import { NumberField } from './parts.js';
import { PosePanel } from './pose.js';
import { RoomPanel } from './room.js';

/** What the newest export has put into a file, and its name. */
let exported: { name: string; blob: Blob } | null = null;
beforeEach(() => {
  exported = null;
  vi.stubGlobal('ResizeObserver', class { observe() { /* Nothing changes its size here. */ } disconnect() { /* Likewise. */ } });
  let blob = new Blob();
  Object.assign(URL, { createObjectURL: (next: Blob) => { blob = next; return 'blob:test'; }, revokeObjectURL: () => undefined });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) { exported = { name: this.download, blob }; });
});
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

const press = (name: string | RegExp, where = screen as Pick<typeof screen, 'getByRole'>): void => { fireEvent.click(where.getByRole('button', { name })); };
const group = (name: string): ReturnType<typeof within> => within(screen.getByRole('group', { name }));
function type(field: HTMLElement, value: string): void {
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
}
const give = (label: string, name: string, contents: BlobPart): void => { fireEvent.change(screen.getByLabelText(label), { target: { files: [new File([contents], name)] } }); };
const problem = (): string => screen.getAllByRole('alert').map(({ textContent }) => textContent).join('');
/** React does not run `autoFocus` and effects of a promise before this. */
async function open(panel: ReactNode, heading: string): Promise<void> {
  render(<StrictMode>{panel}</StrictMode>);
  await screen.findByRole('heading', { name: heading });
  // The handles are there a moment after the words.
  await act(async () => { await new Promise((done) => { setTimeout(done); }); });
}

it('turns the handles on while a panel is there, and off when it goes', async () => {
  const app = fakeApp();
  await open(<PosePanel {...app} />, 'Parts of the figure');
  await waitFor(() => { expect(app.pose.enabled).toBe(true); });
  cleanup();
  expect(app.pose.enabled).toBe(false);
  act(() => { app.pose.lead('head', app.pose.parts[0]!.actual); app.pose.finish(); });
  expect(app.project.undoable).toBeNull();
});

it('says of every part how it is held and how far off it is', async () => {
  const app = fakeApp();
  await open(<PosePanel {...app} />, 'Parts of the figure');
  const parts = (): readonly (string | null)[] => within(screen.getByRole('list', { name: 'Parts of the figure' })).getAllByRole('button').map(({ textContent }) => textContent);
  expect(parts()).toEqual(['Left handFree', 'Right handFree', 'Left footFree', 'Right footFree', 'HipsFree', 'HeadFree']);
  act(() => { app.pose.pin('leftFoot', { frame: 'root', turned: true }); app.pose.lead('rightHand', { p: [-2.1, 0.9, 0], q: [0, 0, 0, 1] }); });
  await waitFor(() => { expect(parts()).toEqual(['Left handFree', 'Right handFree · 100 cm off', 'Left footPinned to the figure, turn locked', 'Right footFree', 'HipsFree', 'HeadFree']); });
  press('Cancel');
  await waitFor(() => { expect(parts()[1]).toBe('Right handFree'); });
});

it('places and pins a part by numbers, and takes each of it back alone', async () => {
  const app = fakeApp();
  Object.assign(app.standing, { x: 1, yaw: Math.PI / 2 });
  await open(<PosePanel {...app} />, 'Parts of the figure');
  press(/^Left hand/u);
  const hand = await screen.findByRole('group', { name: 'Left hand' });
  const field = (name: RegExp): HTMLInputElement => within(hand).getByRole('spinbutton', { name });
  expect(field(/^x m/u).value).toBe('0.3');
  // She stands one metre aside and looks along x.
  fireEvent.click(within(hand).getByRole('radio', { name: 'The figure' }));
  expect([field(/^x m/u).value, field(/^z m/u).value]).toEqual(['0', '-0.7']);
  fireEvent.click(within(hand).getByRole('radio', { name: 'The room' }));
  type(field(/^y m/u), '1.2');
  expect(app.project.undoable).toBe('Place left hand');
  expect(app.pose.parts[0]!.target!.p).toEqual([0.3, 1.2, 0]);
  await waitFor(() => { expect(field(/^y m/u).value).toBe('1.2'); });
  type(field(/turn y/u), '45');
  type(field(/lean x/u), '30');
  await waitFor(() => { expect([/lean x/u, /turn y/u, /roll z/u].map(name => field(name).value)).toEqual(['30', '45', '0']); });
  // Looking straight down there are many ways to write the same turn. Hers stays.
  type(field(/lean x/u), '90');
  type(field(/roll z/u), '20');
  await waitFor(() => { expect([/lean x/u, /turn y/u, /roll z/u].map(name => field(name).value)).toEqual(['90', '45', '20']); });
  fireEvent.click(within(hand).getByRole('checkbox', { name: 'Lock its turn' }));
  fireEvent.click(within(hand).getByRole('checkbox', { name: 'Pin it' }));
  expect(app.pose.parts[0]!.pin).toEqual({ frame: 'world', turned: true });
  expect(app.project.undoable).toBe('Pin left hand');
  type(field(/^y m/u), '9');
  expect(problem()).toMatch(/may be too far away/u);
  expect(app.project.undoable).toBe('Pin left hand');
});

it('keeps the number under the hand of somebody who is about to write', () => {
  const written: number[] = [];
  const at = (value: number) => <NumberField label="x" value={value} onCommit={(next) => { written.push(next); }} />;
  const { rerender } = render(at(0.25));
  const field = screen.getByRole<HTMLInputElement>('spinbutton');
  fireEvent.focus(field);
  rerender(at(0.3));
  expect(field.value).toBe('0.25');
  fireEvent.blur(field);
  expect(field.value).toBe('0.3');
  expect(written).toEqual([]);
  fireEvent.focus(field);
  fireEvent.change(field, { target: { value: '0.4' } });
  rerender(at(0.4));
  // It is what was written that counts, also when she happens to be there by now.
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(written).toEqual([0.4]);
  fireEvent.keyUp(field, { key: 'Enter' });
  rerender(at(0.45));
  expect(field.value).toBe('0.45');
  // All of it is selected again, with the keys.
  fireEvent.keyDown(field, { key: 'a', ctrlKey: true });
  rerender(at(0.5));
  expect(field.value).toBe('0.45');
});

it('is one step for as long as an arrow key is held, and none for a field that was only looked at', async () => {
  const app = fakeApp();
  await open(<PosePanel {...app} />, 'Parts of the figure');
  press(/^Head/u);
  const y = within(await screen.findByRole('group', { name: 'Head' })).getByRole('spinbutton', { name: /^y m/u });
  fireEvent.focus(y);
  fireEvent.blur(y);
  expect(app.project.undoable).toBeNull();
  for (let held = 0; held < 5; held += 1) fireEvent.keyDown(y, { key: 'ArrowDown' });
  fireEvent.keyUp(y, { key: 'ArrowDown' });
  expect(app.pose.parts[5]!.target!.p[1]).toBeCloseTo(1.4);
  fireEvent.change(y, { target: { value: '9' } });
  fireEvent.keyDown(y, { key: 'Escape' });
  fireEvent.blur(y);
  expect(app.pose.parts[5]!.target!.p[1]).toBeCloseTo(1.4);
});

it('saves, replaces, renames, duplicates and removes a pose', async () => {
  const app = fakeApp();
  await open(<PosePanel {...app} />, 'Parts of the figure');
  const poses = (): readonly string[] => [...app.project.world.poses.keys()];
  const save = (name: string): void => { type(screen.getByRole('textbox', { name: 'Name' }), name); press('Save pose'); };
  act(() => { app.pose.lead('rightHand', { p: [-0.4, 1.3, 0.1], q: [0, 0, 0, 1] }); app.pose.finish(); });
  save('Say hello');
  expect(poses()).toEqual(['arm-low', 'arm-up', 'Say-hello']);
  expect(app.project.world.snapshot.pose).toBe('Say-hello');
  act(() => { app.pose.pin('head', { frame: 'world', turned: false }); });
  save('Say hello');
  expect(app.project.world.poses.get('Say-hello')!.pins).toHaveLength(0);
  press('Replace it', within(screen.getByRole('alertdialog')));
  expect(app.project.world.poses.get('Say-hello')!.pins).toHaveLength(1);
  press('Rename');
  type(screen.getByRole('textbox', { name: 'New name for Say hello' }), 'greet');
  press('Rename');
  press('Duplicate');
  expect(poses()).toEqual(['arm-low', 'arm-up', 'greet', 'greet-2']);
  press('Remove');
  expect(poses().slice(0, 3)).toEqual(['arm-low', 'arm-up', 'greet-2']);
});

it('asks before it removes a pose that a motion shows', async () => {
  const app = fakeApp();
  await open(<PosePanel {...app} />, 'Parts of the figure');
  press('Arm low');
  press('Remove');
  const question = screen.getByRole('alertdialog');
  expect(question.textContent).toContain('Greeting shows this pose');
  expect(document.activeElement).toBe(within(question).getByRole('button', { name: 'Cancel' }));
  press('Cancel', within(question));
  expect(app.project.world.poses.has('arm-low')).toBe(true);
  press('Remove');
  press('Remove both');
  expect(app.project.world.poses.has('arm-low')).toBe(false);
  expect(app.project.world.clips[0]!.keys).toHaveLength(1);
});

it('takes a saved pose, and gives her back to her own movements', async () => {
  const app = fakeApp();
  await open(<PosePanel {...app} />, 'Parts of the figure');
  expect((screen.getByRole('button', { name: 'Back to its own movements' }) as HTMLButtonElement).disabled).toBe(true);
  press('Arm up');
  press('Take it');
  expect(app.pose.held).toBe(app.project.world.poses.get('arm-up'));
  expect(app.project.world.snapshot.pose).toBe('arm-up');
  press('Back to its own movements');
  expect(app.pose.held).toBeNull();
  expect(app.project.world.snapshot).not.toHaveProperty('pose');
});

it('lets go of a pose and keeps the pins, as one step', async () => {
  const app = fakeApp();
  await open(<PosePanel {...app} />, 'Parts of the figure');
  const release = (): HTMLButtonElement => screen.getByRole('button', { name: 'Release all but the pins' });
  expect(release().disabled).toBe(true);
  act(() => { app.pose.pin('leftHand', { frame: 'world', turned: false }); });
  expect(app.project.world.snapshot.pose).toBeDefined();
  await waitFor(() => { expect(release().disabled).toBe(false); });
  fireEvent.click(release());
  expect(app.project.undoable).toBe('Release all but the pins');
  expect(app.project.world.snapshot).not.toHaveProperty('pose');
  expect(app.pose.held).toBeNull();
  expect(app.pose.parts[0]!.pin).toEqual({ frame: 'world', turned: false });
});

it('says whether a saved pose fits before it is taken, and offers none that does not', async () => {
  const other = (at: number, rig: string) => ({ schema: 'psfn.pose/1' as const, height: 0.9, rig, hips: [0, 0, 0] as const, bones: {}, pins: [{ effector: 'head' as const, at: [0, at, 0] as const }] });
  const app = fakeApp(world => ({ ...world, poses: new Map([...world.poses, ['foreign', other(1.4, 'short/40/20')], ['giant', other(3, 'short/40/20')], ['own', other(1.4, 'all/50/27')]]) }));
  await open(<PosePanel {...app} />, 'Parts of the figure');
  const take = (): HTMLButtonElement => screen.getByRole('button', { name: 'Take it' });
  press('Own');
  expect(screen.getByText(/made for a figure built like this one/u)).toBeTruthy();
  press('Foreign');
  expect(screen.getByText(/made for another figure/u)).toBeTruthy();
  expect(take().disabled).toBe(false);
  press(/^Giant.*Does not fit/u);
  expect(screen.getByText(/do not reach the pins/u)).toBeTruthy();
  expect(take().disabled).toBe(true);
  // From a file it is asked first, and nothing has changed until then.
  give('Import a pose', 'guest.json', JSON.stringify(other(1.4, 'short/40/20')));
  const question = await screen.findByRole('alertdialog');
  expect(question.textContent).toContain('made for another figure');
  expect(app.project.undoable).toBeNull();
  press('Take it', within(question));
  expect(app.project.world.snapshot.pose).toBe('guest');
});

it('says when a part is at its limit, and brings it nearer with a slider while it is dragged', async () => {
  const app = fakeApp();
  await open(<PosePanel {...app} />, 'Parts of the figure');
  act(() => { app.pose.lead('rightHand', { p: [-0.5, 1, 0], q: [0, 0, 0, 1] }); });
  expect(await screen.findByText(/within its reach/u)).toBeTruthy();
  const depth = screen.getByRole<HTMLInputElement>('slider', { name: 'Depth of what you drag' });
  for (const value of ['-0.1', '-0.25']) fireEvent.change(depth, { target: { value } });
  expect(app.pose.parts[1]!.target!.p[2]).toBeCloseTo(0.25);
  fireEvent.pointerUp(depth);
  expect(depth.value).toBe('0');
  expect(app.pose.parts[1]!.target!.p[2]).toBeCloseTo(0.25);
  act(() => { app.pose.lead('rightHand', { p: [-2, 1, 0], q: [0, 0, 0, 1] }); });
  await waitFor(() => { expect(screen.getByText(/at its limit/u)).toBeTruthy(); });
});

it('exports a pose that it can import again, with both of its pins', async () => {
  const app = fakeApp();
  await open(<PosePanel {...app} />, 'Parts of the figure');
  act(() => { app.pose.pin('leftHand', { frame: 'world', turned: true }); app.pose.pin('leftFoot', { frame: 'root', turned: false }); });
  type(screen.getByRole('textbox', { name: 'Name' }), 'two pins');
  press('Save pose');
  press('Export');
  expect(exported!.name).toBe('two-pins.pose.json');
  give('Import a pose', exported!.name, await exported!.blob.text());
  await waitFor(() => { expect(app.project.world.poses.has('two-pins-2')).toBe(true); });
  expect(app.project.world.poses.get('two-pins-2')).toEqual(app.project.world.poses.get('two-pins'));
  expect(app.project.world.poses.get('two-pins')!.pins).toHaveLength(2);
});

it.each([
  ['is no JSON', '{', /no JSON file/u],
  ['is something else', '{"schema":"psfn.clip/1"}', /is a motion and not a pose/u],
  ['has a turn that is none', '{"schema":"psfn.pose/1","height":0.9,"hips":[0,0,0],"bones":{"head":[0,0,0,0]},"pins":[]}', /damaged/u],
  ['does not fit her', '{"schema":"psfn.pose/1","height":0.9,"hips":[0,0,0],"bones":{},"pins":[{"effector":"head","at":[3,1,0]}]}', /do not reach/u],
])('refuses a pose that %s, and changes nothing', async (_, contents, why) => {
  const app = fakeApp();
  await open(<PosePanel {...app} />, 'Parts of the figure');
  const before = app.project.world;
  give('Import a pose', 'x.json', contents);
  await waitFor(() => { expect(problem()).toMatch(why); });
  expect(app.project.world).toBe(before);
  expect(app.pose.held).toBeNull();
});

it('says that she cannot be posed when she cannot', async () => {
  const app = fakeApp();
  app.pose.away = true;
  await open(<PosePanel {...app} />, 'Parts of the figure');
  expect(screen.getByText(/^The figure cannot be posed right now\./u)).toBeTruthy();
  type(screen.getByRole('textbox', { name: 'Name' }), 'x');
  press('Save pose');
  expect(problem()).toMatch(/nothing to save/u);
});

it('adds things to the room, each as one step, and shows them', async () => {
  const app = fakeApp();
  await open(<RoomPanel {...app} />, 'Things');
  for (const name of ['Box', 'Cylinder', 'Seat']) press(name);
  expect(app.room.scene.objects.map(({ id }) => id)).toEqual(['bench', 'desk', 'cup', 'box', 'cylinder', 'seat']);
  expect(app.room.scene).toBe(app.project.world.scene);
  expect(app.room.selected).toBe('seat');
  expect(app.room.scene.objects.at(-1)!.anchors.map(({ kind }) => kind)).toEqual(['seat', 'approach']);
  expect(app.project.undoable).toBe('Add seat');
  act(() => { app.project.undo(); });
  expect(app.room.scene.objects.map(({ id }) => id)).toEqual(['bench', 'desk', 'cup', 'box', 'cylinder']);
  act(() => { app.project.redo(); });
  expect(app.room.scene.objects).toHaveLength(6);
});

/** Something as large as a lamp. */
function glb(more: object = {}): Blob {
  const accessors = [{ componentType: 5126, type: 'VEC3', count: 3, min: [0, 0, 0], max: [0.4, 0.9, 0.3] }];
  const json = JSON.stringify({ asset: { version: '2.0' }, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors, ...more });
  const text = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4));
  const head = new DataView(new ArrayBuffer(20));
  [0x46546c67, 2, 20 + text.length, text.length, 0x4e4f534a].forEach((word, at) => { head.setUint32(at * 4, word, true); });
  return new Blob([head, text]);
}

it('brings a GLB in at its own size, with its bytes', async () => {
  const app = fakeApp();
  const commit = vi.spyOn(app.project, 'commit');
  await open(<RoomPanel {...app} />, 'Things');
  const lamp = glb();
  fireEvent.click(screen.getByRole('checkbox', { name: /pass the GLB on/u }));
  give('GLB file', 'floor lamp.glb', lamp);
  await waitFor(() => { expect(app.project.world.scene.objects.at(-1)).toMatchObject({ id: 'floor-lamp', size: [0.4, 0.9, 0.3], asset: 'things/floor-lamp.glb' }); });
  const file = app.project.world.files.at(-1)!;
  expect(file).toMatchObject({ ownerKind: 'scene', ownerId: 'studio', path: 'things/floor-lamp.glb', bytes: lamp.size, mayShare: true });
  const added = commit.mock.calls.at(-1)![2] as Assets;
  expect(added.get(file.sha256)!.byteLength).toBe(lamp.size);
  press('Remove floor lamp');
  expect(app.project.world.files.some(({ ownerKind }) => ownerKind === 'scene')).toBe(false);
  give('GLB file', 'x.glb', 'nonsense');
  await waitFor(() => { expect(problem()).toMatch(/no GLB/u); });
  // What an export would refuse does not come in either.
  const { world } = app.project;
  give('GLB file', 'packed lamp.glb', glb({ extensionsRequired: ['KHR_draco_mesh_compression'] }));
  await waitFor(() => { expect(problem()).toMatch(/without Draco/u); });
  expect(app.project.world).toBe(world);
});

it('answers a drag with the new room, and refuses one that leaves it', async () => {
  const app = fakeApp();
  await open(<RoomPanel {...app} />, 'Things');
  const before = app.project.world;
  let kept = true;
  act(() => { kept = app.room.drop({ kind: 'move', id: 'desk', world: { p: [2.9, 0.38, 0], q: [0, 0, 0, 1] } }); });
  expect(kept).toBe(false);
  expect(problem()).toBe('Desk would be outside of the room.');
  expect(app.project.world).toBe(before);
  act(() => { kept = app.room.drop({ kind: 'move', id: 'desk', world: { p: [2, 0.38, 0.5], q: [0, 0, 0, 1] } }); });
  expect(kept).toBe(true);
  expect(problem()).toBe('');
  await waitFor(() => { expect(app.room.scene).toBe(app.project.world.scene); });
  expect(app.project.undoable).toBe('Move desk');
});

it('calls a thing what the person calls it, and keeps its id', async () => {
  const app = fakeApp();
  await open(<RoomPanel {...app} />, 'Things');
  press(/^Cup/u);
  type(await screen.findByRole('textbox', { name: 'What you call it' }), 'Zoë’s mug');
  press('Rename');
  expect(app.project.world.scene.objects.find(({ id }) => id === 'cup')).toMatchObject({ name: 'Zoë’s mug' });
  expect(app.project.undoable).toBe('Rename cup');
  expect(within(screen.getByRole('list', { name: 'Things' })).getByRole('button', { name: /^Zoë’s mug/u })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Remove Zoë’s mug' })).toBeTruthy();
});

it('leaves her the bench that she sits on', async () => {
  const app = fakeApp(world => ({ ...world, snapshot: { ...world.snapshot, posture: 'seated', seat: 'benchSeat' } }));
  await open(<RoomPanel {...app} />, 'Things');
  press(/^Bench/u);
  press(await screen.findByRole('button', { name: 'Remove bench' }).then(() => 'Remove bench'));
  expect(problem()).toBe('The figure sits on Bench seat. Let it stand up first.');
  expect(app.project.world.scene.objects).toHaveLength(3);
});

it('asks before it takes the references to a thing along', async () => {
  const app = fakeApp();
  await open(<RoomPanel {...app} />, 'Things');
  press(/^Cup/u);
  await screen.findByRole('button', { name: 'Remove cup' });
  press('Remove cup');
  expect(screen.getByRole('alertdialog').textContent).toContain('In the motion Greeting the eyes are on Cup grip, from 1.00 s on.');
  press('Cancel', within(screen.getByRole('alertdialog')));
  expect(app.project.world.scene.objects).toHaveLength(3);
  press('Remove cup');
  press('Do it anyway');
  expect(app.project.world.scene.objects).toHaveLength(2);
  expect(app.project.world.clips[0]!.keys[1]).not.toHaveProperty('focus');
  act(() => { app.project.undo(); });
  expect(app.project.world.scene.objects).toHaveLength(3);
  expect(app.project.world.clips[0]!.keys[1]!.focus).toBe('cupGrip');
});

it('edits size, weight and anchors in numbers', async () => {
  const app = fakeApp();
  await open(<RoomPanel {...app} />, 'Things');
  press(/^Cup/u);
  const cup = await screen.findByRole('group', { name: 'Cup' });
  const now = () => app.project.world.scene.objects[2]!;
  // A cylinder is as wide as it is deep.
  type(within(cup).getByRole('spinbutton', { name: /Across/u }), '0.1');
  expect(now().size).toEqual([0.1, 0.1, 0.1]);
  type(within(cup).getByRole('spinbutton', { name: /Mass/u }), '0.4');
  expect(now().mass).toBe(0.4);
  press('Put it on the floor', within(cup));
  expect(now().world.p[1]).toBeCloseTo(0.05);
  fireEvent.change(within(cup).getByRole('combobox', { name: 'New anchor' }), { target: { value: 'focus' } });
  press('Add anchor', within(cup));
  expect(now().anchors.map(({ id }) => id)).toEqual(['cupGrip', 'cup-focus']);
  press(/^Cup focus/u, within(screen.getByRole('list', { name: 'Anchors' })));
  const anchor = await screen.findByRole('group', { name: 'Cup focus' });
  type(within(anchor).getByRole('spinbutton', { name: /^y m/u }), '0.2');
  expect(now().anchors[1]!.local.p).toEqual([0, 0.2, 0]);
  press('Remove cup focus', within(anchor));
  expect(now().anchors).toHaveLength(1);
});

it('says why a seat keeps its approach', async () => {
  const app = fakeApp();
  await open(<RoomPanel {...app} />, 'Things');
  press(/^Bench/u);
  press(/^Bench front/u, within(await screen.findByRole('list', { name: 'Anchors' })));
  await screen.findByRole('button', { name: 'Remove bench front' });
  press('Remove bench front');
  expect(problem()).toMatch(/exactly one place to stand/u);
  expect(app.project.undoable).toBeNull();
});

it('takes a room back that cannot be shown', async () => {
  const app = fakeApp();
  await open(<RoomPanel {...app} />, 'Things');
  app.room.failing = 'The graphics card is gone.';
  press('Box');
  await waitFor(() => { expect(problem()).toBe('The graphics card is gone.'); });
  expect(app.project.world.scene.objects).toHaveLength(3);
});

it('keeps to the steps that are chosen, and changes the room and her start', async () => {
  const app = fakeApp();
  await open(<RoomPanel {...app} />, 'Things');
  expect(app.room.snap).toEqual({ step: 0.05, angle: Math.PI / 12, floor: true });
  fireEvent.click(group('Steps').getByRole('radio', { name: '25 cm' }));
  fireEvent.click(group('Turns in steps of').getByRole('radio', { name: 'None' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Keep it on the floor' }));
  expect(app.room.snap).toEqual({ step: 0.25, angle: 0, floor: false });
  type(screen.getByRole('spinbutton', { name: /Width x/u }), '8');
  expect(app.room.scene.size).toEqual([8, 6]);
  type(screen.getByRole('spinbutton', { name: /Depth z/u }), '2');
  expect(problem()).toMatch(/Bench would be outside/u);
  Object.assign(app.standing, { x: -1, z: 1, yaw: Math.PI / 2 });
  press('Start where the figure is now');
  expect(app.project.world.scene.spawn.p).toEqual([-1, 0, 1]);
  expect((screen.getByRole('spinbutton', { name: /Looks to/u }) as HTMLInputElement).value).toBe('90');
});

const key = (number: number): HTMLElement => screen.getByRole('slider', { name: `Key ${number}` });
const ticks = (app: ReturnType<typeof fakeApp>): readonly number[] => app.project.world.clips[0]!.keys.map(({ tick }) => tick);

it('moves a key with the arrow keys, as one step, and gives up with Escape', async () => {
  const app = fakeApp();
  await open(<MotionPanel {...app} />, 'Motions');
  fireEvent.focus(key(2));
  for (let held = 0; held < 3; held += 1) fireEvent.keyDown(key(2), { key: 'ArrowRight' });
  expect(key(2).getAttribute('aria-valuetext')).toBe('1.05 s, Arm up');
  expect(ticks(app)).toEqual([0, 60, 90]);
  fireEvent.keyUp(key(2), { key: 'ArrowRight' });
  expect(ticks(app)).toEqual([0, 63, 90]);
  expect(app.project.undoable).toBe('Move key 2');
  fireEvent.keyDown(key(2), { key: 'PageUp' });
  expect(key(2).getAttribute('aria-valuenow')).toBe('89');
  fireEvent.keyDown(key(2), { key: 'Escape' });
  fireEvent.keyUp(key(2), { key: 'Escape' });
  expect(ticks(app)).toEqual([0, 63, 90]);
  act(() => { app.project.undo(); });
  expect(ticks(app)).toEqual([0, 60, 90]);
  fireEvent.keyDown(key(1), { key: 'ArrowRight' });
  fireEvent.keyUp(key(1), { key: 'ArrowRight' });
  expect(ticks(app)).toEqual([0, 60, 90]);
  fireEvent.keyDown(key(2), { key: 'Delete' });
  expect(ticks(app)).toEqual([0, 90]);
});

it('drags a key with a pointer, and puts it back when the pointer is lost', async () => {
  const app = fakeApp();
  HTMLElement.prototype.setPointerCapture = () => undefined;
  await open(<MotionPanel {...app} />, 'Motions');
  const pointer = (kind: 'pointerDown' | 'pointerMove' | 'pointerUp' | 'pointerCancel', clientX: number): void => {
    // jsdom has no PointerEvent with coordinates.
    const event = new MouseEvent(kind.toLowerCase(), { bubbles: true, clientX });
    fireEvent(key(2), Object.assign(event, { pointerId: 7 }));
  };
  // 320 wide without 2 × 22 at the edges, for 120 steps.
  pointer('pointerDown', 100); pointer('pointerMove', 123); pointer('pointerCancel', 123);
  expect(key(2).getAttribute('aria-valuenow')).toBe('60');
  pointer('pointerDown', 100); pointer('pointerMove', 110); pointer('pointerMove', 123); pointer('pointerUp', 123);
  expect(ticks(app)).toEqual([0, 70, 90]);
  act(() => { app.project.undo(); });
  expect(ticks(app)).toEqual([0, 60, 90]);
});

it('scrubs, plays, pauses, loops and stops', async () => {
  const app = fakeApp();
  await open(<MotionPanel {...app} />, 'Motions');
  const moment = screen.getByRole('slider', { name: 'Moment' }) as HTMLInputElement;
  fireEvent.change(moment, { target: { value: '45' } });
  expect(app.clips.state).toEqual({ clip: 'greeting', tick: 45, playing: false });
  press('Play');
  act(() => { app.clips.run(20); });
  await waitFor(() => { expect(moment.value).toBe('65'); });
  press('Pause');
  expect(app.clips.state!.playing).toBe(false);
  await screen.findByRole('button', { name: 'Play' });
  press('Play');
  act(() => { app.clips.run(200); });
  await screen.findByRole('button', { name: 'Play' });
  expect(app.clips.state!.tick).toBe(120);
  // From the end it begins anew.
  fireEvent.click(screen.getByRole('checkbox', { name: 'Loop' }));
  press('Play');
  expect(app.clips.sought.at(-1)).toBe(0);
  act(() => { app.clips.run(130); });
  expect(app.clips.state).toEqual({ clip: 'greeting', tick: 10, playing: true });
  press('Stop');
  expect(app.clips.state).toBeNull();
  cleanup();
  await open(<MotionPanel {...app} />, 'Motions');
  fireEvent.change(screen.getByRole('slider', { name: 'Moment' }), { target: { value: '5' } });
  cleanup();
  expect(app.clips.state).toBeNull();
});

it('holds a motion still while everything is stopped', async () => {
  const app = fakeApp();
  const { rerender } = render(<MotionPanel {...app} />);
  await screen.findByRole('heading', { name: 'Motions' });
  press('Play');
  act(() => { app.clips.run(20); });
  rerender(<MotionPanel {...app} stopped />);
  act(() => { app.clips.run(20); });
  expect(app.clips.state).toEqual({ clip: 'greeting', tick: 20, playing: false });
  expect((await screen.findByRole<HTMLButtonElement>('button', { name: 'Play' })).disabled).toBe(true);
});

it('shows what an edit has changed, where the mark is', async () => {
  const app = fakeApp();
  await open(<MotionPanel {...app} />, 'Motions');
  fireEvent.change(screen.getByRole('slider', { name: 'Moment' }), { target: { value: '100' } });
  const before = app.clips.sought.length;
  fireEvent.focus(key(3));
  fireEvent.change(group('Key 3').getByRole('combobox', { name: 'Pose' }), { target: { value: 'arm-up' } });
  expect(app.project.world.clips[0]!.keys[2]!.pose).toBe('arm-up');
  expect(app.clips.sought.slice(before)).toEqual([100]);
  // Something else has changed, and she is not disturbed.
  act(() => { app.project.commit('Something else', world => ({ ...world, poses: new Map(world.poses) })); });
  expect(app.clips.sought).toHaveLength(before + 1);
});

it('gives a key a face and something to look at', async () => {
  const app = fakeApp();
  await open(<MotionPanel {...app} />, 'Motions');
  const fields = group('Key 1');
  const now = () => app.project.world.clips[0]!.keys[0]!;
  fireEvent.change(fields.getByRole('combobox', { name: 'Looks at' }), { target: { value: 'benchSeat' } });
  expect(now().focus).toBe('benchSeat');
  fireEvent.change(fields.getByRole('combobox', { name: 'Looks at' }), { target: { value: '' } });
  expect(now()).not.toHaveProperty('focus');
  fireEvent.change(fields.getByRole('combobox', { name: 'Expression' }), { target: { value: 'pride' } });
  press('Add expression', fields);
  const pride = fields.getByRole('slider', { name: /Pride/u });
  fireEvent.change(pride, { target: { value: '0.4' } });
  expect(now().expressions.at(-1)).toEqual({ id: 'pride', weight: 1 });
  fireEvent.pointerUp(pride);
  expect(now().expressions.at(-1)).toEqual({ id: 'pride', weight: 0.4 });
  press('Remove pride', fields);
  expect(now().expressions).toEqual([{ id: 'joy', weight: 0.2 }]);
});

it('adds and duplicates keys at the mark, and keeps the length behind the last one', async () => {
  const app = fakeApp();
  await open(<MotionPanel {...app} />, 'Motions');
  fireEvent.change(screen.getByRole('slider', { name: 'Moment' }), { target: { value: '30' } });
  press('Add key at 0.50 s');
  expect(ticks(app)).toEqual([0, 30, 60, 90]);
  expect(key(2).getAttribute('aria-current')).toBe('true');
  fireEvent.change(screen.getByRole('slider', { name: 'Moment' }), { target: { value: '110' } });
  press('Duplicate key');
  expect(ticks(app)).toEqual([0, 30, 60, 90, 110]);
  type(screen.getByRole('spinbutton', { name: /Length/u }), '1');
  expect(problem()).toMatch(/last key is at 1\.83 s/u);
  type(screen.getByRole('spinbutton', { name: /Length/u }), '3');
  expect(app.project.world.clips[0]!.duration).toBe(180);
});

it('makes, renames, duplicates, exports, imports and removes motions', async () => {
  const app = fakeApp();
  await open(<MotionPanel {...app} />, 'Motions');
  const clips = (): readonly string[] => app.project.world.clips.map(({ id }) => id);
  press('Export');
  expect(exported!.name).toBe('greeting.motion.json');
  const contents = await exported!.blob.text();
  give('Import a motion', 'greeting.motion.json', contents);
  await waitFor(() => { expect(clips()).toEqual(['greeting', 'greeting-2']); });
  expect(app.project.world.clips[1]).toEqual({ ...app.project.world.clips[0], id: 'greeting-2' });
  type(screen.getByRole('textbox', { name: 'Name' }), 'nod off');
  press('New motion');
  press('Duplicate');
  press('Rename');
  type(screen.getByRole('textbox', { name: 'New name for Nod off 2' }), 'sleep');
  press('Rename');
  expect(clips()).toEqual(['greeting', 'greeting-2', 'nod-off', 'sleep']);
  press('Remove');
  expect(clips()).toEqual(['greeting', 'greeting-2', 'nod-off']);
  give('Import a motion', 'far.json', contents.replaceAll('arm-up', 'handstand'));
  await waitFor(() => { expect(problem()).toMatch(/needs poses that this world does not have: Handstand/u); });
  give('Import a motion', 'far.json', contents.replaceAll('cupGrip', 'window'));
  await screen.findByRole('alertdialog');
  press('Import it');
  expect(app.project.world.clips.at(-1)!.keys[1]).not.toHaveProperty('focus');
});

it('needs a pose before there can be a motion', async () => {
  const app = fakeApp(world => ({ ...world, poses: new Map(), clips: [] }));
  await open(<MotionPanel {...app} />, 'Motions');
  expect(screen.getByText('A motion is made of saved poses. Save one first.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'New motion' })).toBeNull();
});

const look = (app: ReturnType<typeof fakeApp>, change = vi.fn()): ReactNode => (
  <EngineContext value={{ settings: { light: 'day', look: 'natural', quality: 'auto' }, change, subscribe: () => () => undefined, getVersion: () => 0 } as unknown as Engine}><LookPanel {...app} /></EngineContext>
);

it('changes clothes by their slot, and keeps them when that fails', async () => {
  const app = fakeApp();
  await open(look(app), 'Clothes');
  fireEvent.click(group('Outer').getByRole('radio', { name: 'Jacket' }));
  await waitFor(() => { expect(app.project.world.snapshot.garments).toEqual(['jacket']); });
  fireEvent.click(group('Outer').getByRole('radio', { name: 'Raincoat' }));
  await waitFor(() => { expect(app.project.world.snapshot.garments).toEqual(['raincoat']); });
  app.wardrobe.failing = 'This cannot be worn.';
  const before = app.project.world;
  fireEvent.click(group('Legs').getByRole('radio', { name: 'Dungarees' }));
  await waitFor(() => { expect(problem()).toBe('This cannot be worn. The clothes stay as they are.'); });
  expect(app.project.world).toBe(before);
  expect((group('Legs').getByRole('radio', { name: 'Nothing' }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(group('Outer').getByRole('radio', { name: 'Nothing' }));
  await waitFor(() => { expect(app.project.world.snapshot.garments).toEqual([]); });
});

it('changes her shape when the slider is let go, and saves looks', async () => {
  const app = fakeApp();
  await open(look(app), 'Clothes');
  const build = screen.getByRole('slider', { name: /Build/u });
  fireEvent.change(build, { target: { value: '0.3' } });
  fireEvent.change(build, { target: { value: '0.5' } });
  expect(app.wardrobe.outfit.shape).toEqual({});
  fireEvent.pointerUp(build);
  await waitFor(() => { expect(app.project.world.snapshot.shape).toEqual({ build: 0.5 }); });
  type(screen.getByRole('textbox', { name: 'Name' }), 'mine');
  press('Save look');
  press('As made');
  await waitFor(() => { expect(app.project.world.snapshot.shape).toEqual({}); });
  press('Wear it');
  await waitFor(() => { expect(app.project.world.snapshot.shape).toEqual({ build: 0.5 }); });
  cleanup();
  localStorage.clear();
  await open(look(app), 'Clothes');
  press('Mine');
  press('Remove');
  expect(screen.queryByRole('button', { name: 'Mine' })).toBeNull();
  expect(app.project.world.snapshot.looks).toEqual({});
  act(() => { app.project.undo(); });
  expect(Object.keys(app.project.world.snapshot.looks!)).toEqual(['mine']);
});

it('tunes what swings within what its author allows, and resets it', async () => {
  const app = fakeApp();
  await open(look(app), 'Clothes');
  const drag = group('Hair').getByRole('slider', { name: /Drag/u }) as HTMLInputElement;
  expect([drag.min, drag.max]).toEqual(['0.5', '1.8']);
  fireEvent.change(drag, { target: { value: '1.5' } });
  fireEvent.keyUp(drag, { key: 'ArrowRight' });
  expect(app.wardrobe.springs).toEqual({ hair: { drag: 1.5 } });
  expect(app.project.world.snapshot.springs).toEqual({ hair: { drag: 1.5 } });
  press('Reset hair');
  expect(app.wardrobe.springs).toEqual({});
  act(() => { app.project.undo(); });
  expect(app.wardrobe.springs).toEqual({ hair: { drag: 1.5 } });
  expect(drag.value).toBe('1.5');
});

it('hands over to a world what an older version kept in the browser, with the first change', async () => {
  const app = fakeApp();
  const mine = { ...app.wardrobe.saved(), garments: ['jacket'] };
  localStorage.setItem('psfn-embodiment.looks.sampleRig', JSON.stringify({ looks: { mine }, springs: { hair: { drag: 1.5 } } }));
  await open(look(app), 'Clothes');
  expect(screen.getByRole('button', { name: 'Mine' })).toBeTruthy();
  expect(app.project.world.snapshot.looks).toBeUndefined();
  press('Reset hair');
  expect(app.project.world.snapshot).toMatchObject({ looks: { mine }, springs: {} });
  cleanup();
  localStorage.setItem('psfn-embodiment.looks.sampleRig', JSON.stringify({ looks: { broken: 1 }, springs: {} }));
  await open(look(fakeApp()), 'Clothes');
  expect(screen.queryByRole('button', { name: 'Broken' })).toBeNull();
});

it('passes light and quality on to the app', async () => {
  const change = vi.fn();
  await open(look(fakeApp(), change), 'Clothes');
  fireEvent.click(group('Light').getByRole('radio', { name: 'Evening' }));
  fireEvent.click(group('Quality').getByRole('radio', { name: 'Highest' }));
  expect(change.mock.calls).toEqual([[{ light: 'evening' }], [{ quality: 'ultra' }]]);
});

it('takes poses and clothes back with undo', async () => {
  const app = fakeApp();
  await open(<PosePanel {...app} />, 'Parts of the figure');
  act(() => { app.pose.lead('head', { p: [0.2, 1.4, 0], q: [0, 0, 0, 1] }); app.pose.finish(); });
  expect(app.project.undoable).toBe('Move head');
  act(() => { app.project.undo(); });
  expect(app.pose.held).toBeNull();
  act(() => { app.project.redo(); });
  expect(app.pose.held).not.toBeNull();
  cleanup();
  await open(look(app), 'Clothes');
  fireEvent.click(group('Outer').getByRole('radio', { name: 'Jacket' }));
  await waitFor(() => { expect(app.project.world.snapshot.garments).toEqual(['jacket']); });
  act(() => { app.project.undo(); });
  expect(app.wardrobe.outfit.garments).toEqual([]);
});

it('opens the world with a motion the next time, for a day, if the figure can go on with it', async () => {
  const app = fakeApp();
  await open(<MotionPanel {...app} />, 'Greeting');
  const box = (): HTMLInputElement => screen.getByRole('checkbox', { name: 'Play it when this world is opened again' });
  fireEvent.click(box());
  const { activity } = app.project.world.snapshot;
  expect(activity).toMatchObject({ clip: 'greeting' });
  expect((activity!.until - Date.now()) / 3_600_000).toBeCloseTo(24, 1);
  expect(goesOnWith(app.project.world)?.id).toBe('greeting');
  fireEvent.click(box());
  expect(app.project.world.snapshot).not.toHaveProperty('activity');
  act(() => { app.project.commit('Hold', world => ({ ...world, snapshot: { ...world.snapshot, pose: 'arm-up' } })); });
  expect(box().disabled).toBe(true);
});
