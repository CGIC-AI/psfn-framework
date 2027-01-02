import { Quaternion, Vector3, type PerspectiveCamera, type Ray } from 'three';
import { clamp } from '../ease.js';
import { Drag } from './drag.js';
import { Handles } from './handles.js';
import { PERSON, type Posing } from './posing.js';
import { EFFECTORS, type Effector } from './effectors.js';
import { TAKEN_AWAY } from './operations.js';

/** Two taps this close to each other, in milliseconds, pin a handle; a tap strays no further than this, in CSS pixels. */
const DOUBLE_MS = 400;
const TAP = 8;
/** How much a pixel of the wheel changes the depth, as a share of the way to her. */
const WHEEL = 0.00015;
/** How much of the change between two fingers becomes depth. She is a few metres away, and her arms are short. */
const PINCH = 0.25;
/** How far an arrow key moves a part of her, in metres for a figure of common size, and how many times as far with Shift. */
const KEY_STEP = 0.02;
const KEY_FAST = 4;

export type Point = Pick<PointerEvent, 'clientX' | 'clientY'>;

/** Whom the handles belong to. */
export interface Poseable {
  readonly posing: Posing;
  /** Where the handle of a part is drawn, in the room. */
  readonly handle: (effector: Effector) => Vector3 | null;
  /** 1 for a figure of common size. */
  readonly size: number;
}

export interface HandlingHost {
  /** Null while nobody can be posed. */
  readonly subject: () => Poseable | null;
  readonly camera: () => PerspectiveCamera;
  readonly cast: (point: Point) => Ray;
  /** Something looks different now. */
  readonly changed: () => void;
  /** While something is held the camera has to keep still. */
  readonly holding: (on: boolean) => void;
}

/** One finger, or the mouse, that holds a part of her. */
interface Grip { readonly effector: Effector; readonly pull: Pull | null; clientX: number; clientY: number; strayed: number; readonly down: Point }
/** What follows the finger on a handle. */
export interface Pull {
  readonly effector: Effector;
  readonly lead: (posing: Posing, ray: Ray) => void;
  /** Null where nearer and further away mean nothing. */
  readonly drag: Drag | null;
}

/** What an editor adds. There a part that is let go stays where it is, and the handle that was taken last stays selected. */
export interface HandleEditor {
  /** False while the handles only select, and the editor has handles of its own for what they do otherwise. */
  readonly moves: () => boolean;
  /** One of these at a point of the page; `wide` for a finger. */
  readonly grab: (point: Point, wide: boolean) => Pull | null;
  /** The mouse is there, or it is over nothing any more. True over one of these. */
  readonly hover: (point: Point | null) => boolean;
  /** Everybody has let go, and something is different for good. */
  readonly finish: () => void;
}

/** How far an arrow key turns a part of her while the handles do not move it, in radians. */
const KEY_TURN = Math.PI / 36;
/** In an editor the keys are done so long after the last one, in milliseconds. */
const KEY_REST = 700;

const [way, place] = [new Vector3(), new Vector3()];
const spin = new Quaternion();

/** Lets the person take her by her handles with mouse, fingers, pen or keys. It has to hear keys before the camera does. */
export class Handling {
  readonly handles = new Handles();
  private on = false;
  private readonly grips = new Map<number, Grip>();
  /** A second finger beside the handles: closer together pushes away, further apart pulls near. */
  private pinch: { readonly pointer: number; readonly point: { clientX: number; clientY: number }; apart: number } | null = null;
  private hovered: Effector | null = null;
  private focused: Effector | null = null;
  /** The mouse is over a handle of the editor. */
  private over = false;
  /** Where the keys have brought the focused part. With a turn they do not move it. */
  private keyed: { readonly effector: Effector; readonly target: Vector3; readonly turn: Quaternion | null } | null = null;
  /** Parts that were led somewhere and let go while another one is still held. An editor keeps all of them at once. */
  private readonly done = new Set<Effector>();
  private tapped: { readonly effector: Effector; readonly time: number } | null = null;
  private rest: ReturnType<typeof setTimeout> | undefined;
  private life = new AbortController();

  /** While there is one, what the person does with her stays. */
  editor: HandleEditor | null = null;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly host: HandlingHost) {}

  /** The part that Tab has reached, or that was taken last in an editor. */
  get selected(): Effector | null { return this.focused; }
  select(effector: Effector | null): void {
    if (effector === this.focused) return;
    this.release(true);
    this.focused = effector;
    this.host.changed();
  }

  get enabled(): boolean { return this.on; }
  /** True while the person holds her. */
  get holding(): boolean { return this.grips.size > 0 || this.keyed !== null; }
  /** True while the mouse is over a handle. */
  get pointed(): boolean { return this.hovered !== null || this.over; }

  set enabled(on: boolean) {
    if (on === this.on) return;
    this.on = on;
    this.host.changed();
    if (on) this.listen();
    else {
      this.stop();
      this.life.abort();
      this.focused = null;
      this.point(null);
      this.handles.group.visible = false;
    }
  }

  private listen(): void {
    this.life = new AbortController();
    const { signal } = this.life;
    const { canvas } = this;
    window.addEventListener('pointermove', (event) => { this.move(event); }, { signal });
    window.addEventListener('pointerup', (event) => { this.end(event.pointerId, true); }, { signal });
    for (const type of TAKEN_AWAY) {
      window.addEventListener(type, (event) => { this.end(event.pointerId, false); }, { signal });
    }
    window.addEventListener('blur', () => { this.stop(); }, { signal });
    window.addEventListener('keydown', (event) => { this.key(event); }, { signal, capture: true });
    canvas.addEventListener('blur', () => { this.release(true); if (!this.editor) this.focused = null; this.host.changed(); }, { signal });
    canvas.addEventListener('wheel', (event) => {
      if (this.grips.size === 0) return;
      event.preventDefault();
      // Some browsers count lines instead of pixels.
      for (const grip of this.grips.values()) deepen(grip, Math.exp(clamp(-event.deltaY * (event.deltaMode === 1 ? 33 : 1), -240, 240) * WHEEL));
      this.host.changed();
    }, { signal, passive: false });
  }

  /** A finger goes down. True when it belongs to a handle and must not touch her or turn the view. */
  touch(event: PointerEvent): boolean {
    const subject = this.subject();
    if (!subject || event.button !== 0) return false;
    const own = this.editor?.grab(event, event.pointerType !== 'mouse') ?? null;
    const effector = own?.effector ?? this.pick(event);
    if (effector && ![...this.grips.values()].some(grip => grip.effector === effector)) {
      this.release(true);
      const { clientX, clientY } = event;
      const pull = own ?? (this.editor?.moves() === false ? null : this.pull(effector, subject, this.host.cast(event)));
      this.grips.set(event.pointerId, { effector, pull, clientX, clientY, strayed: 0, down: { clientX, clientY } });
      if (event.isTrusted) this.canvas.setPointerCapture(event.pointerId);
      this.focused = this.editor ? effector : null;
      this.update();
      return true;
    }
    const [grip] = this.grips.values();
    if (!grip) return false;
    if (!this.pinch && event.pointerType === 'touch') {
      const point = { clientX: event.clientX, clientY: event.clientY };
      this.pinch = { pointer: event.pointerId, point, apart: apart(grip, point) };
    }
    return true;
  }

  /** Leads her to where the fingers are, before she takes her next step. */
  lead(): void {
    if (!this.on) return;
    const subject = this.subject();
    if (!subject) { this.stop(); return; }
    for (const grip of this.grips.values()) grip.pull?.lead(subject.posing, this.host.cast(grip));
  }

  /** Brings what is held nearer (below 0) or further away, in metres. */
  depth(by: number): void {
    for (const grip of this.grips.values()) if (grip.pull?.drag) { grip.pull.drag.push(by); grip.strayed = Math.max(grip.strayed, TAP + 1); }
    const { keyed } = this;
    if (keyed && !keyed.turn) this.subject()?.posing.reach(keyed.effector, keyed.target.addScaledVector(this.host.camera().getWorldDirection(way), by), { owner: PERSON });
    this.host.changed();
  }

  /** Something about a part is different for good: an editor hears of it, at once or when nobody holds her any more. */
  edited(effector: Effector): void {
    if (this.editor) this.done.add(effector);
    this.finish();
  }

  /** Puts the handles where she is now. */
  show(): void {
    if (!this.on) return;
    const subject = this.subject();
    this.handles.group.visible = subject !== null;
    if (!subject) return;
    const { posing, handle } = subject;
    this.handles.update(this.host.camera(), this.canvas.clientHeight, handle, effector => ({
      hovered: effector === this.hovered, focused: effector === this.focused, pinned: posing.pinned(effector),
      held: this.keyed?.effector === effector || [...this.grips.values()].some(grip => grip.effector === effector),
    }));
  }

  /** Something took the fingers away. Whatever they did is taken back. */
  stop(): void { this.release(false); for (const pointer of [...this.grips.keys()]) this.end(pointer, false); }

  /** What the keys have done stays. */
  settle(): void { this.release(true); }

  dispose(): void { this.enabled = false; this.handles.dispose(); }

  private pull(effector: Effector, { posing, handle }: Poseable, ray: Ray): Pull {
    const drag = new Drag(ray, handle(effector) ?? posing.place(effector), this.host.camera().getWorldDirection(new Vector3()));
    const start = posing.place(effector);
    return { effector, drag, lead: (on, now) => { on.reach(effector, place.copy(start).add(drag.moved(now, way)), { owner: PERSON }); } };
  }

  private finish(): void {
    if (this.holding || this.done.size === 0) return;
    this.done.clear();
    this.editor?.finish();
  }

  private subject(): Poseable | null { return this.on ? this.host.subject() : null; }

  private pick({ clientX, clientY }: Point): Effector | null {
    const { left, top, width, height } = this.canvas.getBoundingClientRect();
    return this.handles.pick(clientX - left, clientY - top, width, height, this.host.camera());
  }

  private move(event: PointerEvent): void {
    const grip = this.grips.get(event.pointerId);
    if (grip) {
      grip.clientX = event.clientX;
      grip.clientY = event.clientY;
      grip.strayed = Math.max(grip.strayed, apart(grip.down, event));
    }
    const { pinch } = this;
    const [first] = this.grips.values();
    if (pinch?.pointer === event.pointerId) { pinch.point.clientX = event.clientX; pinch.point.clientY = event.clientY; }
    if (pinch && first && (grip || pinch.pointer === event.pointerId)) {
      const now = apart(first, pinch.point);
      // Only the way between the fingers counts, and the one that holds her also moves her.
      if (pinch.pointer === event.pointerId) deepen(first, (pinch.apart / Math.max(now, 1)) ** PINCH);
      pinch.apart = Math.max(now, 1);
    }
    if (this.holding) this.host.changed();
    else if (event.pointerType === 'mouse' && event.buttons === 0) this.point(event.target === this.canvas && this.subject() ? event : null);
  }

  private point(at: Point | null): void {
    const over = this.editor?.hover(at) ?? false;
    const next = over || !at ? null : this.pick(at);
    if (next === this.hovered && over === this.over) return;
    this.hovered = next;
    this.over = over;
    if (this.pointed) this.canvas.style.cursor = 'grab'; else this.canvas.style.removeProperty('cursor');
    this.host.changed();
  }

  /** `meant`: the finger was lifted. Otherwise it was lost, and nothing of it counts. */
  private end(pointer: number, meant: boolean): void {
    if (this.pinch?.pointer === pointer) this.pinch = null;
    const grip = this.grips.get(pointer);
    if (!grip) return;
    const { effector, strayed } = grip;
    const posing = this.host.subject()?.posing;
    if (meant && strayed > TAP) this.lead();
    this.grips.delete(pointer);
    if (this.grips.size === 0) this.pinch = null;
    if (!meant || strayed <= TAP) posing?.takeBack(effector, PERSON);
    else if (!this.editor) posing?.reach(effector, null, { owner: PERSON });
    else if (grip.pull) this.done.add(effector);
    const time = performance.now();
    if (meant && strayed <= TAP) {
      if (this.tapped?.effector === effector && time - this.tapped.time < DOUBLE_MS) {
        posing?.pin(effector, !posing.pinned(effector));
        this.edited(effector);
        this.tapped = null;
      } else this.tapped = { effector, time };
    }
    this.finish();
    this.update();
  }

  private update(): void { this.host.holding(this.holding); this.host.changed(); }

  /** Ends what the keys have begun. */
  private release(meant: boolean): void {
    const { keyed } = this;
    clearTimeout(this.rest);
    if (!keyed) return;
    this.keyed = null;
    const posing = this.host.subject()?.posing;
    if (!meant) posing?.takeBack(keyed.effector, PERSON);
    else if (this.editor) this.edited(keyed.effector);
    else posing?.reach(keyed.effector, null, { owner: PERSON });
    this.update();
  }

  private key(event: KeyboardEvent): void {
    const subject = this.subject();
    if (!subject || event.ctrlKey || event.metaKey || event.altKey) return;
    const onStage = event.target === this.canvas;
    if (!onStage && (!this.holding || isText(event.target))) return;
    if (this.press(event, subject, onStage)) {
      // The same keys turn the camera.
      event.preventDefault();
      event.stopImmediatePropagation();
      this.host.changed();
    }
  }

  private press(event: KeyboardEvent, { posing, size }: Poseable, onStage: boolean): boolean {
    if (event.key === 'Escape') {
      if (!this.holding && !this.focused) return false;
      if (this.holding) this.stop(); else this.focused = null;
      return true;
    }
    if (event.key.toLowerCase() === 'p') {
      const [grip] = this.grips.values();
      const effector = grip?.effector ?? this.focused ?? this.hovered;
      if (effector && !event.repeat) { posing.pin(effector, !posing.pinned(effector)); this.edited(effector); }
      return effector !== null;
    }
    if (!onStage) return false;
    if (event.key === 'Tab') {
      this.release(true);
      const next = (this.focused ? EFFECTORS.indexOf(this.focused) : event.shiftKey ? EFFECTORS.length : -1) + (event.shiftKey ? -1 : 1);
      this.focused = EFFECTORS[next] ?? null;
      this.host.changed();
      // Past the last one the page goes on to whatever comes after the stage.
      return this.focused !== null;
    }
    const { focused } = this;
    if (!focused) return false;
    if (event.key === 'Enter') { this.release(true); return true; }
    const step = { ArrowLeft: [-1, 0, 0], ArrowRight: [1, 0, 0], ArrowUp: [0, 1, 0], ArrowDown: [0, -1, 0], PageUp: [0, 0, -1], PageDown: [0, 0, 1] }[event.key];
    if (!step) return false;
    this.keyed ??= { effector: focused, target: posing.place(focused), turn: this.editor?.moves() === false ? new Quaternion().fromArray(posing.parts.get(focused)!.actual.q) : null };
    const { target, turn } = this.keyed;
    const fast = event.shiftKey ? KEY_FAST : 1;
    const { quaternion: seen } = this.host.camera();
    if (turn) {
      // The side she shows goes the way of the arrow.
      const [right = 0, up = 0, back = 0] = step;
      turn.premultiply(spin.setFromAxisAngle(way.set(-up, right, back).applyQuaternion(seen), KEY_TURN * fast));
      posing.reach(focused, target, { owner: PERSON, rotation: turn.toArray() });
    } else posing.reach(focused, target.add(way.fromArray(step).multiplyScalar(KEY_STEP * size * fast).applyQuaternion(seen)), { owner: PERSON });
    clearTimeout(this.rest);
    if (this.editor) this.rest = setTimeout(() => { this.release(true); }, KEY_REST);
    this.update();
    return true;
  }
}

/** A finger that changed the depth did more than tap. */
function deepen(grip: Grip, factor: number): void {
  if (!grip.pull?.drag) return;
  grip.pull.drag.deepen(factor);
  grip.strayed = Math.max(grip.strayed, TAP + 1);
}
const apart = (one: Point, other: Point): number => Math.hypot(one.clientX - other.clientX, one.clientY - other.clientY);
const isText = (target: EventTarget | null): boolean => target instanceof HTMLElement && (target.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/u.test(target.tagName));
