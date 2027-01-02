import {
  EFFECTORS, type ClipPlayer, type Editing, type Effector, type EmbodimentStage, type GarmentEntry, type Outfit, type PartState, type PoseEditing, type PoseFit, type RoomEditing, type SavedPose,
  type SpringTuning, type Wardrobe,
} from '@cgic/psfn-embodiment';
import {
  CLIP_SCHEMA, firstSnapshot, sampleClip, stateOf, STUDIO, type Assets, type Clip, type RoomEdit, type Scene, type Transform, type World,
} from '@cgic/psfn-embodiment/worlds';
import { createProject, type OpenProject } from '../open-project.js';
import { looksOf } from './kept-looks.js';

/** For tests: a stage without a picture that keeps the promises of `editing/types.ts`, and a world to edit on it. */

const at = (x: number, y: number, z: number): Transform => ({ p: [x, y, z], q: [0, 0, 0, 1] });
const PARTS: Readonly<Record<Effector, Transform>> = {
  leftHand: at(0.3, 0.85, 0), rightHand: at(-0.3, 0.85, 0), leftFoot: at(0.1, 0.08, 0), rightFoot: at(-0.1, 0.08, 0), hips: at(0, 0.9, 0), head: at(0, 1.45, 0),
};
const RIG = 'all/50/27';
/** She reaches so far from her middle, in metres. */
const REACH = 1.1;
/** Told at most four times a second, as the real ones do. */
const QUIET = 250;

class Heard<T> {
  private readonly listeners = new Set<(value: T) => unknown>();
  readonly on = (listener: (value: T) => unknown): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  tell(value: T): readonly unknown[] { return [...this.listeners].map(listener => listener(value)); }
}
class Changes {
  private readonly heard = new Heard<void>();
  private last = -Infinity;
  private later: ReturnType<typeof setTimeout> | undefined;
  readonly on = (listener: () => void): (() => void) => this.heard.on(listener);
  tell(): void {
    clearTimeout(this.later);
    const wait = this.last + QUIET - performance.now();
    if (wait > 0) { this.later = setTimeout(() => { this.tell(); }, wait); return; }
    this.last = performance.now();
    this.heard.tell();
  }
}

class FakePose implements PoseEditing {
  enabled = false;
  selected: Effector | null = null;
  tool: PoseEditing['tool'] = 'move';
  /** Nobody can be posed, as in a live room. */
  away = false;
  held: SavedPose | null = null;
  private readonly changes = new Changes();
  private readonly edits = new Heard<SavedPose>();
  private state = new Map<Effector, PartState>();
  private dragged: PartState | null = null;

  constructor() { this.rest(); }
  get parts(): readonly PartState[] { return this.away ? [] : [...this.state.values()]; }
  enable = (on: boolean): void => { if (!on) this.cancel(); this.enabled = on; this.changes.tell(); };
  select = (effector: Effector | null): void => { this.selected = effector; this.changes.tell(); };
  setTool = (tool: PoseEditing['tool']): void => { this.tool = tool; this.changes.tell(); };
  place = (effector: Effector, { p, q }: Transform): boolean => {
    if (this.away || !this.enabled || Math.hypot(p[0], p[1] - 0.9, p[2]) > REACH) return false;
    this.lead(effector, { p, q });
    this.finish();
    return true;
  };
  pin = (effector: Effector, pin: PartState['pin']): boolean => {
    if (this.away || !this.enabled) return false;
    const part = this.state.get(effector)!;
    this.state.set(effector, { ...part, pin, target: pin && part.actual, missing: 0 });
    this.finish();
    return true;
  };
  depth = (by: number): void => {
    const { dragged, selected } = this;
    if (!dragged || !selected) return;
    const { p: [x, y, z], q } = this.state.get(selected)!.target!;
    this.lead(selected, { p: [x, y, z - by], q });
  };
  cancel = (): void => {
    if (this.dragged) this.state.set(this.dragged.effector, this.dragged);
    this.dragged = null;
    this.changes.tell();
  };
  onEdit = (listener: (pose: SavedPose) => void): (() => void) => this.edits.on(listener);
  onChange = this.changes.on;

  /** What a finger does, up to the moment in which it is lifted. */
  lead(effector: Effector, target: Transform): void {
    const part = this.state.get(effector)!;
    this.dragged ??= part;
    this.selected = effector;
    const middle = [0, 0.9, 0];
    const away = Math.hypot(...target.p.map((one, axis) => one - middle[axis]!));
    const share = Math.min(1, REACH / away);
    const actual: Transform = { p: target.p.map((one, axis) => middle[axis]! + (one - middle[axis]!) * share) as unknown as Transform['p'], q: target.q };
    this.state.set(effector, { ...part, target, actual, missing: Math.max(0, away - REACH) });
    this.changes.tell();
  }
  finish(): void {
    this.dragged = null;
    this.held = this.saved();
    this.changes.tell();
    this.edits.tell(this.held);
  }
  saved(): SavedPose {
    const angle = this.state.get('rightHand')!.actual.p[1];
    return {
      schema: 'psfn.pose/1', height: 0.9, rig: RIG, hips: [0, 0, 0], bones: { rightUpperArm: [0, 0, Math.sin(angle), Math.cos(angle)] },
      pins: this.parts.flatMap(({ effector, pin, actual: { p, q } }) => (pin ? [{ effector, at: p, ...(pin.turned && { turn: q }), ...(pin.frame === 'world' && { frame: 'world' as const }) }] : [])),
    };
  }
  /** False, and no change, when a pin is out of her reach. */
  take(pose: SavedPose | null, keepsPins = false): boolean {
    if (this.away || (pose && this.fit(pose).fit === 'refused')) return false;
    if (!keepsPins) this.rest();
    this.held = pose;
    for (const { effector, at: p, turn, frame } of pose?.pins ?? []) {
      const place = { p, q: turn ?? [0, 0, 0, 1] as const };
      this.state.set(effector, { effector, pin: { frame: frame ?? 'root', turned: turn !== undefined }, target: place, actual: place, missing: 0 });
    }
    this.changes.tell();
    return true;
  }
  fit({ pins, rig }: SavedPose): PoseFit {
    if (pins.some(({ at: p }) => Math.hypot(p[0], p[1] - 0.9, p[2]) > REACH)) return { fit: 'refused', reason: 'outOfReach' };
    return { fit: rig === RIG ? 'same' : 'fits' };
  }
  private rest(): void { this.state = new Map(EFFECTORS.map(effector => [effector, { effector, pin: null, target: null, actual: PARTS[effector], missing: 0 }])); }
}

class FakeClips implements ClipPlayer {
  state: ClipPlayer['state'] = null;
  /** Every step that was shown, and whether hair and clothes began from rest for it. */
  readonly sought: number[] = [];
  private clip: Clip | null = null;
  private loop = false;
  private before: SavedPose | null = null;
  private readonly changes = new Changes();
  constructor(private readonly pose: FakePose) {}
  onChange = this.changes.on;
  seek = (clip: Clip, poses: ReadonlyMap<string, SavedPose>, tick: number): boolean => {
    if (!sampleClip(clip, poses, tick)) return false;
    if (!this.state) { this.before = this.pose.held; this.pose.take(null); }
    this.clip = clip;
    this.sought.push(tick);
    this.state = { clip: clip.id, tick, playing: false };
    this.changes.tell();
    return true;
  };
  play = (loop: boolean): void => { this.loop = loop; this.set({ playing: true }); };
  pause = (): void => { this.set({ playing: false }); };
  stop = (): void => { if (!this.state) return; this.state = null; this.pose.take(this.before); this.changes.tell(); };
  /** So many steps go by. */
  run(ticks: number): void {
    if (!this.state?.playing) return;
    const { duration } = this.clip!;
    const tick = this.state.tick + ticks;
    this.set(tick < duration ? { tick } : this.loop ? { tick: tick % duration } : { tick: duration, playing: false });
  }
  private set(change: Partial<NonNullable<ClipPlayer['state']>>): void { if (this.state) { this.state = { ...this.state, ...change }; this.changes.tell(); } }
}

class FakeRoom implements RoomEditing {
  enabled = false;
  selected: string | null = null;
  tool: RoomEditing['tool'] = 'move';
  snap: Parameters<RoomEditing['setSnap']>[0] | null = null;
  /** Why the next room cannot be shown. */
  failing: string | null = null;
  private readonly changes = new Changes();
  private readonly edits = new Heard<RoomEdit>();
  constructor(public scene: Scene) {}
  enable = (on: boolean): void => { this.enabled = on; };
  select = (id: string | null): void => {
    if (id !== null && !this.scene.objects.some(object => object.id === id || object.anchors.some(anchor => anchor.id === id))) return;
    this.selected = id;
    this.changes.tell();
  };
  setTool = (tool: RoomEditing['tool']): void => { this.tool = tool; this.changes.tell(); };
  setSnap = (snap: Parameters<RoomEditing['setSnap']>[0]): void => { this.snap = snap; };
  show = async (scene: Scene): Promise<void> => {
    if (this.failing) { const why = this.failing; this.failing = null; throw new Error(why); }
    this.scene = scene;
    if (this.selected !== null) this.select(this.selected);
  };
  cancel = (): void => undefined;
  onEdit = (listener: (edit: RoomEdit) => Scene | null): (() => void) => this.edits.on(listener);
  onChange = this.changes.on;
  /** A finished drag. False when the page has said no and it goes back. */
  drop(edit: RoomEdit): boolean { return this.edits.tell(edit).some(scene => scene !== null); }
}

const garment = (id: string, slot: GarmentEntry['slot']): GarmentEntry => ({ id, slot, path: `garments/${id}.glb`, rigs: ['sampleRig'], covers: [], shapes: {}, materials: {} });
type WardrobePart = Pick<Wardrobe, 'choices' | 'sliders' | 'presets' | 'outfit' | 'wear' | 'putOn' | 'takeOff' | 'tune' | 'saved' | 'assume'>;

class FakeWardrobe implements WardrobePart {
  readonly choices = [garment('jacket', 'outer'), garment('raincoat', 'outer'), garment('dungarees', 'legs')];
  readonly sliders = [{ id: 'build', morph: 'build', min: -1, max: 1 }, { id: 'shoulders', morph: 'shoulders', min: -0.5, max: 1 }];
  readonly presets: Wardrobe['presets'] = [{ id: 'asMade', garments: [], shape: {} }, { id: 'sturdy', garments: ['dungarees'], shape: { build: 0.7 } }];
  outfit: Outfit = { garments: [], shape: {} };
  springs: Readonly<Record<string, SpringTuning>> = {};
  /** Why the next change does not work. */
  failing: string | null = null;
  wear = async (next: Partial<Outfit>): Promise<void> => {
    await Promise.resolve();
    if (this.failing) { const why = this.failing; this.failing = null; throw new Error(why); }
    this.outfit = { ...this.outfit, ...next };
  };
  putOn = (id: string): Promise<void> => {
    const { slot } = this.choices.find(one => one.id === id)!;
    return this.wear({ garments: [...this.outfit.garments.filter(one => this.choices.find(other => other.id === one)!.slot !== slot), id] });
  };
  takeOff = (id: string): Promise<void> => this.wear({ garments: this.outfit.garments.filter(one => one !== id) });
  tune = (springs: Readonly<Record<string, SpringTuning>>): void => { this.springs = springs; };
  saved = (): ReturnType<Wardrobe['saved']> => ({ schema: 'psfn.look/1', rigId: 'sampleRig', ...this.outfit, springs: this.springs });
  assume = async (look: unknown): Promise<void> => {
    const { garments, shape, springs } = look as ReturnType<Wardrobe['saved']>;
    await this.wear({ garments, shape });
    this.springs = springs;
  };
}

const PHYSICS = '0'.repeat(64);
const SWINGS = { schema: 'psfn.sidecar.physics/1', chains: [{ id: 'hair', roots: ['lock'], owner: 'spring', stiffness: { min: 0.5, max: 2 }, drag: { min: 0.5, max: 1.8 }, gravity: { min: 0.25, max: 3 } }] };
const arm = (angle: number): SavedPose => ({ schema: 'psfn.pose/1', height: 0.9, hips: [0, 0, 0], bones: { rightUpperArm: [0, 0, Math.sin(angle), Math.cos(angle)] }, pins: [] });

/** The studio, two saved poses and a motion made of them. */
export function fakeWorld(): { readonly world: World; readonly assets: Assets } {
  const greeting: Clip = {
    schema: CLIP_SCHEMA, id: 'greeting', duration: 120,
    keys: [
      { tick: 0, pose: 'arm-low', focus: 'viewer', expressions: [{ id: 'joy', weight: 0.2 }] },
      { tick: 60, pose: 'arm-up', focus: 'cupGrip', expressions: [{ id: 'joy', weight: 1 }, { id: 'surprise', weight: 0.5 }] },
      { tick: 90, pose: 'arm-low', expressions: [] },
    ],
  };
  const files = [{ path: 'figure.vrm', sha256: 'f'.repeat(64) }, { path: 'physics.json', sha256: PHYSICS }];
  const physics = new TextEncoder().encode(JSON.stringify(SWINGS));
  return {
    world: {
      snapshot: firstSnapshot('sample', STUDIO), scene: STUDIO, poses: new Map([['arm-low', arm(0)], ['arm-up', arm(1)]]), clips: [greeting],
      avatar: { id: 'sample', version: 1, model: 'figure.vrm', rigId: 'sampleRig', license: 'AGPL-3.0-only', files, extensions: { physics: 'physics.json' } },
      files: files.map(file => ({ ownerKind: 'avatar', ownerId: 'sample', bytes: 1, mayShare: true, ...file })),
    },
    assets: new Map([[PHYSICS, physics.buffer]]),
  };
}

/** Everything that a panel is given, and a way to do what a finger on the picture would do. */
export function fakeApp(change: (world: World) => World = world => world) {
  const { world, assets } = fakeWorld();
  const pose = new FakePose();
  const clips = new FakeClips(pose);
  const room = new FakeRoom(world.scene);
  const wardrobe = new FakeWardrobe();
  const editing: Editing = { pose, clips, room };
  const shown: string[] = [];
  const project: OpenProject = createProject(change(world), assets, {
    keeper: { id: 'sample', revision: 1, canWrite: true, save: async () => ({ ok: true, id: 'sample', revision: 2, life: 'one' }), release: async () => undefined },
    copy: () => Promise.reject(new Error('A test makes no copies.')),
    // What she holds and wears is in the world only once a panel has committed it, or there would be nothing to take back.
    live: () => stateOf(project.world),
    show(_from, to) {
      shown.push('undo');
      room.scene = to.scene;
      pose.take(to.snapshot.pose === undefined ? null : to.poses.get(to.snapshot.pose)!);
      wardrobe.outfit = { garments: to.snapshot.garments, shape: to.snapshot.shape };
      wardrobe.tune(looksOf(to).springs);
    },
  });
  const standing = { x: 0, z: 0, yaw: 0 };
  const stage = {
    editing: async () => editing, standing, room: {}, wardrobe,
    pose: () => (pose.away ? null : pose.saved()), takePose: (next: SavedPose | null, options?: { readonly keepsPins?: boolean }) => pose.take(next, options?.keepsPins),
    poseFit: (next: SavedPose) => (pose.away ? null : pose.fit(next)),
    setBackdrop: async () => undefined,
  } as unknown as EmbodimentStage;
  return { project, stage, pose, clips, room, wardrobe, standing, shown };
}
