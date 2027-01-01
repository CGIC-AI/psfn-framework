import { Quaternion, Vector3, type PerspectiveCamera, type Ray } from 'three';
import { EFFECTORS, type Effector } from '../reach/effectors.js';
import type { HandleEditor, Handling, Point, Poseable, Pull } from '../reach/handling.js';
import { PERSON, type PinFrame } from '../reach/posing.js';
import type { SavedPose } from '../reach/saved-pose.js';
import { within, type Standing } from '../world/place.js';
import { parseTransform, type Transform } from '../world/scene.js';
import { Residuals, type Gap } from './pose-residual.js';
import { Rings } from './pose-rings.js';
import { Turning } from './pose-turning.js';
import type { PartState, PoseEditing, Tool, Unsubscribe } from './types.js';

/** An inspector hears of changes no more often than this, in milliseconds. */
const QUIET = 250;
/** A turn that is this close to the one she has is the same, in radians. Fields round what they show. */
const SAME_TURN = 0.02;

/** Whom an editor poses. */
export interface PoseSubject extends Poseable {
  /** Where she stands. Places that count from her begin there, on the floor. */
  readonly standing: Standing;
  /** As `Companion.assume`: she knows then that she holds a pose, and does not walk away with it. */
  readonly assume: (pose: SavedPose) => boolean;
}

/** What the stage supplies. */
export interface PoseEditingHost {
  readonly canvas: HTMLCanvasElement;
  /** The handles that the stage has anyway. Their `group` also carries what the editor draws. */
  readonly handling: Handling;
  /** Null while nobody can be posed: nobody is here, she sits or walks, a clip is shown, or the picture is not the stage's. */
  readonly subject: () => PoseSubject | null;
  readonly camera: () => PerspectiveCamera;
  readonly cast: (point: Point) => Ray;
  /** Something looks different now. */
  readonly changed: () => void;
}

/** What the stage does with the editor besides handing it out. */
export interface StagePoseEditing extends PoseEditing {
  /** Once for every picture, after `handling.show()`: draws what belongs to the handles and tells the inspector. */
  show: () => void;
  dispose: () => void;
}

export const createPoseEditing = (host: PoseEditingHost): StagePoseEditing => new Editor(host);

/** Poses her for good: what is let go stays, and everybody who listens gets the pose that came of it. */
class Editor implements StagePoseEditing, HandleEditor {
  private way: Tool = 'move';
  private on = false;
  private readonly rings = new Rings();
  private readonly residuals = new Residuals();
  private readonly edits = new Set<(pose: SavedPose) => void>();
  private readonly listeners = new Set<() => void>();
  /** What the listeners were told last, and when. */
  private told = '';
  private toldAt = -Infinity;
  /** What the person has chosen, as it was told last. Whoever acts on it in the next moment must not meet the one before. */
  private toldChoice = '';

  constructor(private readonly host: PoseEditingHost) {
    host.handling.handles.group.add(this.rings.group, this.residuals.group);
  }

  get enabled(): boolean { return this.on; }
  get selected(): Effector | null { return this.on ? this.host.handling.selected : null; }
  get tool(): Tool { return this.way; }
  get parts(): readonly PartState[] {
    const parts = this.host.subject()?.posing.parts;
    return parts ? EFFECTORS.map(effector => ({ effector, ...parts.get(effector)! })) : [];
  }

  enable = (on: boolean): void => {
    const { handling } = this.host;
    if (on === this.on) return;
    if (on) {
      // Whoever holds her for fun lets go before it is for good.
      handling.enabled = false;
      handling.editor = this;
      handling.enabled = true;
    } else {
      handling.enabled = false;
      handling.editor = null;
      this.rings.group.visible = false;
      this.residuals.group.visible = false;
    }
    this.on = on;
    this.host.changed();
  };

  select = (effector: Effector | null): void => {
    if (!this.on) return;
    this.host.handling.select(effector);
    this.tell();
  };

  setTool = (tool: Tool): void => {
    if (tool === this.way) return;
    this.host.handling.settle();
    this.host.handling.stop();
    this.way = tool;
    this.host.changed();
    this.tell();
  };

  place = (effector: Effector, at: Transform, frame: PinFrame): boolean => {
    const subject = this.ready();
    const given = parseTransform(at);
    if (!subject || !given) return false;
    const { posing, standing: { x, z, yaw } } = subject;
    const there = frame === 'world' ? given : within({ p: [x, 0, z], q: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)] }, given);
    const { pin, actual } = posing.parts.get(effector)!;
    // Whoever only names another place does not ask her to hold her hand like this there, unless it is locked.
    const same = !pin?.turned && new Quaternion(...actual.q).angleTo(new Quaternion(...there.q)) < SAME_TURN;
    const q = same ? null : there.q;
    if (!posing.reaches(effector, there.p, q) || !posing.reach(effector, new Vector3(...there.p), { owner: PERSON, ...(q && { rotation: q }) })) return false;
    this.finish();
    return true;
  };

  pin = (effector: Effector, pin: PartState['pin']): boolean => {
    const posing = this.host.subject()?.posing;
    if (!this.on || !posing) return false;
    const now = posing.parts.get(effector)!.pin;
    if (now?.frame === pin?.frame && now?.turned === pin?.turned) return true;
    posing.pin(effector, pin !== null, pin ?? {});
    this.host.handling.edited(effector);
    return true;
  };

  depth = (by: number): void => { if (Number.isFinite(by)) this.host.handling.depth(by); };
  cancel = (): void => { this.host.handling.stop(); };
  onEdit = (listener: (pose: SavedPose) => void): Unsubscribe => subscribe(this.edits, listener);
  onChange = (listener: () => void): Unsubscribe => subscribe(this.listeners, listener);

  show = (): void => {
    if (this.on) this.draw();
    this.tell();
  };

  dispose = (): void => {
    this.enable(false);
    this.edits.clear();
    this.listeners.clear();
    this.rings.dispose();
    this.residuals.dispose();
  };

  moves = (): boolean => this.way === 'move';

  grab = (point: Point, wide: boolean): Pull | null => {
    const hit = this.ring(point, wide);
    const effector = this.selected;
    const posing = this.host.subject()?.posing;
    if (!hit || !effector || !posing) return null;
    const { actual, target } = posing.parts.get(effector)!;
    const { p, q } = target ?? actual;
    const [place, start, turn] = [new Vector3(...p), new Quaternion(...q), new Quaternion()];
    const turning = new Turning(this.host.cast(point), this.rings.group.position.clone(), hit.axis, hit.point);
    this.rings.lit = hit.ring;
    return { effector, drag: null, lead: (on, ray) => { on.reach(effector, place, { owner: PERSON, rotation: turning.turned(ray, turn).multiply(start).toArray() }); } };
  };

  hover = (point: Point | null): boolean => {
    const ring = point && this.ring(point, false)?.ring;
    this.rings.lit = ring ?? null;
    return this.rings.lit !== null;
  };

  finish = (): void => {
    const subject = this.host.subject();
    if (!subject) return;
    const pose = subject.posing.commit();
    subject.assume(pose);
    this.host.changed();
    for (const listener of [...this.edits]) listener(pose);
  };

  /** Whom something can be done to at once: what the keys have begun is finished, and nobody is dragging her. */
  private ready(): PoseSubject | null {
    const { handling, subject } = this.host;
    if (!this.on) return null;
    handling.settle();
    return handling.holding ? null : subject();
  }

  private ring({ clientX, clientY }: Point, finger: boolean): ReturnType<Rings['pick']> {
    if (this.way !== 'turn' || !this.selected) return null;
    const { left, top, width, height } = this.host.canvas.getBoundingClientRect();
    return this.rings.pick(clientX - left, clientY - top, width, height, this.host.camera(), finger);
  }

  private draw(): void {
    const { canvas: { clientHeight }, subject, camera, handling } = this.host;
    const { rings, residuals, selected, way } = this;
    const poseable = subject();
    const parts = poseable?.posing.parts;
    const part = selected && parts?.get(selected);
    const at = selected && poseable?.handle(selected);
    if (way === 'turn' && part && at) rings.update(camera(), clientHeight, at, new Quaternion(...part.actual.q));
    else rings.group.visible = false;
    if (!handling.holding && !handling.pointed) rings.lit = null;
    const gaps = new Map<Effector, Gap>();
    for (const [effector, { target, actual, missing }] of parts ?? []) {
      const from = target && poseable!.handle(effector);
      // The handle of her head is not where the joint is.
      if (from) gaps.set(effector, { from, to: from.clone().sub(new Vector3(...actual.p)).add(new Vector3(...target.p)), missing });
    }
    residuals.group.visible = true;
    residuals.update(camera(), clientHeight, gaps);
  }

  private tell(): void {
    const time = performance.now();
    const { selected, tool, on } = this;
    const choice = JSON.stringify([on, selected, tool]);
    if (this.listeners.size === 0 || (choice === this.toldChoice && time - this.toldAt < QUIET)) return;
    const { parts } = this;
    // To the millimetre, and turns to half a degree: what nobody can read is no change.
    const now = JSON.stringify([on, selected, tool, parts], (_, value: unknown) => (typeof value === 'number' ? Number(value.toFixed(3)) + 0 : value));
    if (now === this.told) return;
    this.told = now;
    this.toldChoice = choice;
    this.toldAt = time;
    for (const listener of [...this.listeners]) listener();
  }
}

function subscribe<T>(listeners: Set<T>, listener: T): Unsubscribe {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
