import { Vector3 } from 'three';
import type { RoomEdit } from '../documents/room-edits.js';
import { within } from '../world/place.js';
import type { Room } from '../world/room.js';
import type { Scene, Transform } from '../world/scene.js';
import { TAKEN_AWAY } from '../reach/operations.js';
import { findTarget, keyWay, localTo, RoomDrag, snapped, snappedInHand, turned, type Grip, type Snap, type Target } from './room-drag.js';
import type { Point, RoomEditingHost, RoomSubject } from './room-host.js';
import { pixelAt, RoomMarks } from './room-marks.js';
import { pickSolid } from './room-pick.js';
import { RoomShow } from './room-show.js';
import type { RoomEditing, Tool, Unsubscribe } from './types.js';

export type { RoomReport } from './room-host.js';

/** A finger that strays no further than this only chooses, in CSS pixels. */
const TAP = 8;
/** What an arrow key does without steps to keep to, in metres and radians, and how many times as much with Shift. */
const KEY = { step: 0.02, angle: Math.PI / 36, fast: 4 } as const;
/** So long after the last arrow key an edit is finished, in milliseconds. */
const KEY_REST = 700;

/** One edit that goes on: what is changed, from where, and where it is now. */
interface Moving {
  readonly target: Target;
  readonly from: Transform;
  now: Transform;
  /** Null for the keys, and for a hand in the room. */
  readonly finger: { readonly pointer: number; readonly down: Point; readonly drag: RoomDrag; strayed: boolean } | null;
}

/** What the stage does with the editor beside what a page does with it. */
export interface RoomEditor extends RoomEditing {
  /** The marks, for the scene that is drawn. */
  readonly group: RoomMarks['group'];
  /** True while the person moves something. */
  readonly holding: boolean;
  /** A finger goes down. True when it belongs to the room and must neither touch her nor turn the view. */
  touch: (event: PointerEvent) => boolean;
  /** A hand in the room itself takes an object, one at a time. Gives back where it is, or null when nobody can take it. */
  take: (id: string) => Transform | null;
  /** Where that hand wants it. False when it does not hold it any more. */
  carry: (id: string, to: Transform) => boolean;
  /** `meant`: one finished edit. Otherwise it goes back to where it was. */
  letGo: (id: string, meant: boolean) => void;
  /** Puts the marks where everything is, before a picture is drawn. */
  draw: () => void;
  dispose: () => void;
}

/** Lets a person rearrange the room with mouse, fingers, pen or keys. It has to hear keys before the camera does. */
export const createRoomEditing = (host: RoomEditingHost): RoomEditor => new Editor(host);

class Editor implements RoomEditor {
  private readonly marks = new RoomMarks();
  private readonly shows: RoomShow;
  private on = false;
  private chosen: string | null = null;
  private way: Tool = 'move';
  private snap: Snap = { step: 0, angle: 0, floor: false };
  private moving: Moving | null = null;
  /** What was put somewhere, until the page shows the room it made of that. No scene while it is still being asked. */
  private landed: { readonly scene: Scene | null; readonly target: Target; readonly at: Transform } | null = null;
  /** A finger that went down beside everything. If it only taps, nothing is chosen any more. */
  private beside: { readonly pointer: number; readonly down: Point } | null = null;
  private rest: ReturnType<typeof setTimeout> | undefined;
  private built: Scene | null = null;
  private inRoom: Room | null = null;
  private life = new AbortController();
  private readonly edits = new Set<(edit: RoomEdit) => Scene | null>();
  private readonly changes = new Set<() => void>();

  constructor(private readonly host: RoomEditingHost) { this.shows = new RoomShow(host); }

  get group(): RoomMarks['group'] { return this.marks.group; }
  get enabled(): boolean { return this.on; }
  get selected(): string | null { return this.chosen; }
  get tool(): Tool { return this.way; }
  get holding(): boolean { return this.moving !== null; }

  readonly enable = (on: boolean): void => {
    if (on === this.on) return;
    if (!on) this.cancel();
    this.on = on;
    this.life.abort();
    if (on) this.listen(); else this.marks.group.visible = false;
    this.tell();
  };

  readonly select = (id: string | null): void => {
    const subject = this.host.subject();
    if (id === this.chosen || (id !== null && !(subject && findTarget(subject.room.scene, id)))) return;
    this.finish();
    this.chosen = id;
    this.tell();
  };

  readonly setTool = (tool: Tool): void => {
    if (tool === this.way) return;
    this.way = tool;
    this.tell();
  };

  readonly setSnap = (snap: Snap): void => { this.snap = snap; this.host.changed(); };

  readonly show = async (scene: Scene): Promise<void> => {
    const subject = this.host.subject();
    if (!subject) throw new Error('There is no room to edit.');
    this.cancel();
    const { landed } = this;
    this.landed = null;
    subject.view.lead(null);
    const mine = landed && !landed.target.anchor && (landed.scene ?? scene) === scene;
    if (this.chosen !== null && !findTarget(scene, this.chosen)) { this.chosen = null; this.tell(); }
    await this.shows.show(subject, scene, mine ? { id: landed.target.id, world: landed.at } : null);
  };

  readonly cancel = (): void => { if (this.moving) { this.release(); this.goBack(); } };

  readonly onEdit = (listener: (edit: RoomEdit) => Scene | null): Unsubscribe => subscribe(this.edits, listener);
  readonly onChange = (listener: () => void): Unsubscribe => subscribe(this.changes, listener);

  readonly take = (id: string): Transform | null => {
    const subject = this.on && !this.moving ? this.host.subject() : null;
    const target = subject && findTarget(subject.room.scene, id);
    if (!target) return null;
    if (id !== this.chosen) { this.chosen = id; this.tell(); }
    const from = this.placeOf(subject, target);
    this.moving = { target, from, now: from, finger: null };
    this.host.holding(true);
    return from;
  };

  readonly carry = (id: string, to: Transform): boolean => {
    const { moving } = this;
    const subject = this.host.subject();
    if (!subject || moving?.target.id !== id) return false;
    this.put(subject, moving, snappedInHand(moving.target, moving.from, to, this.snap, subject.room.scene.size));
    return true;
  };

  readonly letGo = (id: string, meant: boolean): void => {
    if (this.moving?.target.id !== id) return;
    if (meant) this.finish(); else this.cancel();
  };

  readonly touch = (event: PointerEvent): boolean => {
    const subject = this.on && !this.host.around?.() ? this.host.subject() : null;
    if (!subject || event.button !== 0) return false;
    // A second finger waits until the first one is done.
    if (this.moving?.finger) return true;
    this.beside = null;
    this.finish();
    const { clientX, clientY, pointerId: pointer } = event;
    const down = { clientX, clientY };
    this.draw();
    const hit = this.pick(subject, down);
    if (!hit) { this.beside = { pointer, down }; return false; }
    if (hit.id !== this.chosen) { this.chosen = hit.id; this.tell(); }
    const target = findTarget(subject.room.scene, hit.id)!;
    const from = this.placeOf(subject, target);
    const sight = { camera: this.host.camera(), cast: this.host.cast, seen: (place: Vector3) => this.seen(place) };
    this.moving = { target, from, now: from, finger: { pointer, down, strayed: false, drag: new RoomDrag(target, from, hit.grip, down, sight) } };
    if (event.isTrusted) this.host.canvas.setPointerCapture(pointer);
    this.host.holding(true);
    return true;
  };

  readonly draw = (): void => {
    const subject = this.on ? this.host.subject() : null;
    this.marks.group.visible = subject !== null;
    if (!subject) { this.cancel(); return; }
    const { room } = subject;
    if (room !== this.inRoom) {
      // Somebody has brought another room.
      this.cancel();
      this.landed = null;
      this.inRoom = room;
      if (this.chosen !== null && !findTarget(room.scene, this.chosen)) { this.chosen = null; this.tell(); }
    }
    if (room.scene !== this.built) { this.built = room.scene; this.marks.build(room.scene); }
    const led = this.moving ? { target: this.moving.target, at: this.moving.now } : this.landed;
    this.marks.update(room.scene, this.host.camera(), this.host.canvas.clientHeight, {
      selected: this.chosen, raises: !this.snap.floor,
      place: id => subject.view.place(id)!,
      anchor: (id, place) => (led?.target.anchor && led.target.id === id ? led.at : place),
    });
  };

  readonly dispose = (): void => {
    this.enable(false);
    this.shows.dispose();
    this.marks.dispose();
  };

  private listen(): void {
    this.life = new AbortController();
    const { signal } = this.life;
    const { canvas } = this.host;
    window.addEventListener('pointermove', (event) => { this.move(event); }, { signal });
    window.addEventListener('pointerup', (event) => { this.up(event); }, { signal });
    for (const type of TAKEN_AWAY) {
      window.addEventListener(type, (event) => { if (this.moving?.finger?.pointer === event.pointerId) this.cancel(); }, { signal });
    }
    window.addEventListener('blur', () => { if (!this.host.around?.()) this.cancel(); }, { signal });
    window.addEventListener('keydown', (event) => { this.key(event); }, { signal, capture: true });
    canvas.addEventListener('blur', () => { if (!this.moving?.finger && !this.host.around?.()) this.finish(); }, { signal });
  }

  private tell(): void {
    this.host.changed();
    for (const listener of [...this.changes]) listener();
  }

  private pick(subject: RoomSubject, point: Point): { readonly id: string; readonly grip: Grip } | null {
    const { host: { canvas, cast, camera }, marks, chosen } = this;
    const { room: { scene }, view } = subject;
    const away = (place: Vector3): number => { const { clientX, clientY } = this.seen(place); return Math.hypot(clientX - point.clientX, clientY - point.clientY); };
    const grip = this.way === 'turn' ? 'turn' : 'floor';
    const mark = marks.pick(chosen, scene, away);
    if (mark) return 'grip' in mark ? { id: chosen!, grip: mark.grip } : { id: mark.id, grip };
    const lens = camera();
    const solids = scene.objects.map(object => ({ object, at: view.place(object.id)! }));
    const id = pickSolid(solids, { ray: cast(point), away, pixel: place => pixelAt(lens, canvas.clientHeight, place) });
    return id === null ? null : { id, grip };
  }

  /** Where a place is on the page. What is behind the camera is nowhere. */
  private seen(place: Vector3): Point {
    const { left, top, width, height } = this.host.canvas.getBoundingClientRect();
    const { x, y, z } = place.clone().project(this.host.camera());
    return z > 1 ? { clientX: Infinity, clientY: Infinity } : { clientX: left + (x + 1) / 2 * width, clientY: top + (1 - y) / 2 * height };
  }

  private placeOf({ view }: RoomSubject, { id, object, anchor }: Target): Transform {
    const { landed } = this;
    if (anchor && landed?.target.id === id) return landed.at;
    const world = view.place(object.id)!;
    return anchor ? within(world, anchor.local) : world;
  }

  private move(event: PointerEvent): void {
    const { moving } = this;
    const finger = moving?.finger;
    if (!finger || finger.pointer !== event.pointerId) return;
    finger.strayed ||= apart(finger.down, event) > TAP;
    if (finger.strayed) this.lead(moving, finger.drag.at(event), finger.drag.grip);
  }

  /** Shows something where it would be. The room itself learns of it when the page has agreed. */
  private lead(moving: Moving, to: Transform, grip: Grip): void {
    const subject = this.host.subject();
    if (!subject) return;
    this.put(subject, moving, snapped(moving.target, to, grip, this.snap, subject.room.scene.size));
  }

  private put(subject: RoomSubject, moving: Moving, at: Transform): void {
    moving.now = at;
    if (!moving.target.anchor) subject.view.lead(moving.target.id, moving.now);
    this.host.changed();
  }

  private up(event: PointerEvent): void {
    const { beside, moving } = this;
    if (beside?.pointer === event.pointerId) {
      this.beside = null;
      if (apart(beside.down, event) <= TAP) this.select(null);
    }
    if (moving?.finger?.pointer !== event.pointerId) return;
    this.move(event);
    this.finish();
  }

  /** Makes one edit of what the person has done, if that is anything. */
  private finish(): void {
    const { moving } = this;
    const subject = this.host.subject();
    if (!moving) return;
    if (!subject || isSame(moving.from, moving.now)) { this.cancel(); return; }
    const { target, now } = moving;
    const { id, object, anchor } = target;
    const edit: RoomEdit = anchor ? {
      kind: 'anchors', id: object.id,
      anchors: object.anchors.map(one => (one.id === id ? { ...one, local: localTo(subject.view.place(object.id)!, now) } : one)),
    } : { kind: 'move', id, world: now };
    this.release();
    // A page may show the room before it answers.
    const asked = this.landed = { scene: null, target, at: now };
    let scene: Scene | null = null;
    for (const listener of [...this.edits]) scene = listener(edit) ?? scene;
    if (!scene) this.goBack(); else if (this.landed === asked) this.landed = { ...asked, scene };
  }

  /** Nothing is held any more. */
  private release(): void {
    clearTimeout(this.rest);
    this.moving = null;
    this.host.holding(false);
    this.host.changed();
  }

  /** What was moved is drawn where the room has it. */
  private goBack(): void {
    this.landed = null;
    this.host.subject()?.view.lead(null);
  }

  private key(event: KeyboardEvent): void {
    const subject = this.host.around?.() ? null : this.host.subject();
    if (!subject || event.ctrlKey || event.metaKey || event.altKey) return;
    const onStage = event.target === this.host.canvas;
    if (!onStage && (!this.holding || isText(event.target))) return;
    if (!this.press(event, subject, onStage)) return;
    // The same keys turn the camera.
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  private press(event: KeyboardEvent, subject: RoomSubject, onStage: boolean): boolean {
    if (event.key === 'Escape') {
      if (this.holding) this.cancel(); else if (this.chosen !== null) this.select(null); else return false;
      return true;
    }
    if (!onStage || this.moving?.finger) return false;
    if (event.key === 'Tab') return this.next(subject, event.shiftKey ? -1 : 1);
    if (event.key === 'Enter') { const held = this.holding; this.finish(); return held; }
    const target = this.chosen === null ? null : findTarget(subject.room.scene, this.chosen);
    const arrow = { ArrowLeft: [-1, 0, 0], ArrowRight: [1, 0, 0], ArrowUp: [0, 1, 0], ArrowDown: [0, -1, 0], PageUp: [0, 0, 1], PageDown: [0, 0, -1] }[event.key];
    if (!target || !arrow) return false;
    const [right, ahead, up] = arrow as [number, number, number];
    const from = this.placeOf(subject, target);
    const moving = this.moving ??= { target, from, now: from, finger: null };
    const times = event.shiftKey ? KEY.fast : 1;
    const { now: { p: [x, y, z], q } } = moving;
    if (this.way === 'turn' && right !== 0) this.lead(moving, turned(moving.now, right * times * (this.snap.angle || KEY.angle)), 'turn');
    else {
      const far = times * (this.snap.step || KEY.step);
      const [a, b] = up === 0 ? keyWay(this.host.camera(), right, ahead) : [0, 0];
      this.lead(moving, { p: [x + a * far, y + up * far, z + b * far], q }, up === 0 ? 'floor' : 'height');
    }
    this.host.holding(true);
    clearTimeout(this.rest);
    this.rest = setTimeout(() => { this.finish(); }, KEY_REST);
    return true;
  }

  /** Chooses the next thing: every object, and after it its anchors. False past the last one, and the page goes on. */
  private next({ room: { scene } }: RoomSubject, by: 1 | -1): boolean {
    const ids = scene.objects.flatMap(({ id, anchors }) => [id, ...anchors.map(anchor => anchor.id)]);
    const at = this.chosen === null ? (by === 1 ? -1 : ids.length) : ids.indexOf(this.chosen);
    this.select(ids[at + by] ?? null);
    return this.chosen !== null;
  }
}

function subscribe<T>(listeners: Set<T>, listener: T): Unsubscribe {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const apart = (one: Point, other: Point): number => Math.hypot(one.clientX - other.clientX, one.clientY - other.clientY);
const isSame = (one: Transform, other: Transform): boolean => [...one.p, ...one.q].every((value, at) => Math.abs(value - [...other.p, ...other.q][at]!) < 1e-6);
const isText = (target: EventTarget | null): boolean => target instanceof HTMLElement && (target.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/u.test(target.tagName));
