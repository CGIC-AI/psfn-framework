import { Vector3, type Scene } from 'three';
import { StageActions } from '../../src/lib/embodiment/actions/index.js';
import { CLIP_SCHEMA, type Clip } from '../../src/lib/embodiment/documents/clip.js';
import { changeScene, type RoomEdit } from '../../src/lib/embodiment/documents/room-edits.js';
import type { SpatialControl } from '../../src/lib/embodiment/editing/types.js';
import { createEmbodimentStage } from '../../src/lib/embodiment/index.js';
import { FakeHeadset, type FakeHand } from '../../src/lib/embodiment/immersive/headset-fixture.js';
import { layOut, WIDE } from '../../src/lib/embodiment/immersive/panel-layout.js';
import type { SavedPose } from '../../src/lib/embodiment/reach/saved-pose.js';
import { motionsOf, openAvatar } from '../../src/lib/embodiment/sidecars/index.js';
import { STUDIO } from '../../src/lib/embodiment/world/studio.js';

/** The whole stage with the sample figure in her room, and a headset made of script that takes its canvas over. */
const SAMPLE = '../../../packages/embodiment/sample/';
const ADDRESSES = import.meta.glob<string>('../../../packages/embodiment/sample/**/*.{json,vrm,vrma,glb}', { eager: true, query: '?url', import: 'default' });
const ALWAYS = ['@recenter', '@pause', '@exit', '@cancel', '@nearer', '@further', '@pin'];

async function open() {
  const headset = new FakeHeadset().install();
  const canvas = document.querySelector('canvas')!;
  const avatar = await openAvatar(async path => (await fetch(ADDRESSES[SAMPLE + path]!)).arrayBuffer());
  const failures: string[] = [];
  const stage = createEmbodimentStage(canvas, { quality: 'light', onFailed: (error) => { failures.push(String(error)); } });
  let scene: Scene | null = null;
  stage.watch({ begin(insides) { scene = insides.scene; }, end() { /* Only the scene is wanted. */ } });
  await stage.load({ data: avatar.model, avatar, motions: motionsOf(avatar) });
  await stage.setScene(STUDIO);
  const [immersive, editing] = [await stage.immersive(), await stage.editing()];
  const sound = { stopped: 0 };
  const actions = new StageActions(stage, { caption: () => undefined, sound: { start: () => undefined, state: () => ({ phase: 'playing', sample: 0 }), stop: () => { sound.stopped += 1; } } });
  const results: string[] = [];
  const session = actions.connect(({ id, status }) => { results.push(`${id} ${status}`); });

  const status = document.querySelector('[role=status]')!;
  document.querySelector('button')!.addEventListener('click', () => {
    immersive.enter().then(() => { status.textContent = 'inside'; }, (error: Error) => { status.textContent = error.message; });
  });
  immersive.onChange(() => { if (!immersive.active) status.textContent = 'outside'; });

  let offered: readonly SpatialControl[] = [];
  const rig = () => scene!.children.find(({ children }) => children.some(({ type }) => type === 'PerspectiveCamera'))!;
  const local = (place: Vector3): Vector3 => rig().worldToLocal(place.clone());
  const pictures = (count: number): void => { for (let at = 0; at < count; at += 1) headset.picture(); };
  const { right } = headset.hands;
  const edits: RoomEdit[] = [];
  editing.room.onEdit((edit) => {
    edits.push(edit);
    const next = changeScene(stage.room!.scene, edit);
    if (next) queueMicrotask(() => { void editing.room.show(next); });
    return next;
  });
  /** Two poses of her, and a motion from one to the other. */
  const [clip, poses] = ((): [Clip, ReadonlyMap<string, SavedPose>] => {
    const low = stage.pose()!;
    const up: SavedPose = { ...low, bones: { ...low.bones, leftUpperArm: [0, 0, Math.sin(0.5), Math.cos(0.5)], rightUpperArm: [0, 0, -Math.sin(0.5), Math.cos(0.5)] } };
    return [{ schema: CLIP_SCHEMA, id: 'greeting', duration: 120, keys: [{ tick: 0, pose: 'low', expressions: [] }, { tick: 120, pose: 'up', expressions: [] }] }, new Map([['low', low], ['up', up]])];
  })();

  return {
    headset, stage, immersive, editing, session, results, sound, edits, failures, clip, poses, pictures,
    /** The hand goes to a place of the room, a little in front of it. */
    reach(hand: FakeHand, [x, y, z]: readonly [number, number, number]) { hand.place.copy(local(new Vector3(x, y, z))); pictures(1); },
    setPanel(controls: readonly SpatialControl[]) { offered = controls; immersive.setPanel({ controls, caption: '' }); pictures(1); },
    press(id: string) {
      const controls = ALWAYS.map(one => ({ id: one, label: '', press: () => undefined }));
      const { buttons, high } = layOut(offered, controls);
      const { x, y, wide, high: tall } = buttons.find(({ control }) => control.id === id)!.box;
      const sheet = rig().children.find(({ type }) => type === 'Group')!.children[0]!;
      right.pointAt(rig().worldToLocal(sheet.localToWorld(new Vector3((x + wide / 2) / WIDE - 0.5, 0.5 - (y + tall / 2) / high, 0))));
      pictures(2);
      right.press('select');
      right.release('select');
      pictures(1);
    },
    /** Where the person was put, as the numbers of a matrix. */
    ground: () => rig().matrixWorld.toArray(),
    place: (id: string) => [...stage.room!.place(id)!.p],
    wrist: () => [...stage.held.find(({ effector }) => effector === 'rightHand')?.actual.p ?? []],
  };
}

const fixture = { open };
declare global { interface Window { headsetStage: typeof fixture } }
window.headsetStage = fixture;
