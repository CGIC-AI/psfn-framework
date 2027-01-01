import { Group, Quaternion, Ray, Vector3 } from 'three';
import type { Effector } from '../reach/effectors.js';
import { Beam } from './beam.js';
import { Hold } from './hold.js';
import type { Handle, ImmersiveHost, Pose, RoomThing } from './host.js';
import { Landing } from './landing.js';
import { isRail } from './panel-layout.js';
import type { Panel, PanelHit } from './panel.js';
import { arc } from './stride.js';
import { thingAlong, thingNear } from './things.js';
import { Touching } from './touching.js';
import type { Free, Viewpoint } from './viewpoint.js';

/** How close to a handle a hand has to be to take it, in metres. */
const REACH = 0.12;
/** The same for the surface of a thing. */
const TOUCH = 0.06;
/** How far beside a handle a ray may pass, as a share of the way there, and at least in metres. */
const AIM = { share: 0.045, least: 0.035 } as const;
/** A controller that nobody has seen for so long is lost, in seconds. Until then it only waits: an arm may have been in between. */
const PATIENCE = 0.25;
/** Where a stick counts as pushed, and as let go again. Below `idle` it only trembles. */
const STICK = { pushed: 0.7, back: 0.35, idle: 0.15 } as const;
/** Metres in a second that a stick moves something along its ray. */
const DEPTH_SPEED = 0.9;
/** Radians in a second that it turns a thing on a ray around the vertical. */
const TURN_SPEED = 1.8;
/** Nobody can touch her through a wall of things, so what is this much closer than her middle comes first, in metres. */
const BEFORE_HER = 0.15;
/** A hand that holds something and moves no more than this has kept still. */
const STILL = { metres: 0.01, radians: 0.06 } as const;
/** A snap turn. */
const TURN = Math.PI / 6;

/** What one press began. It ends exactly once: whoever ends it takes it off the controller first. */
interface Deed {
  readonly kind: 'press' | 'panel' | 'grab' | 'thing' | 'touch';
  readonly by: 'select' | 'squeeze';
  /** Of the button, of the part of her or of the thing. */
  readonly id?: string;
  /** How long the ray is meanwhile. Null hides it. */
  readonly length: () => number | null;
  /** For every picture. False when it cannot go on. */
  readonly step: () => boolean;
  readonly end: (meant: boolean) => void;
  /** The person was put somewhere else. Without this it ends there. */
  readonly rebase?: () => void;
  readonly deepen?: (by: number) => void;
  /** Turns it to the left for more than 0. */
  readonly spin?: (by: number) => void;
}

interface Controller {
  readonly source: XRInputSource;
  readonly beam: Beam;
  /** In the space of the headset, where the panel stands. */
  readonly near: Pose;
  /** In the room. */
  readonly aim: Pose;
  readonly grip: Pose;
  /** False for something that only points, such as a look. */
  held: boolean;
  /** Its place was measured before, and not only guessed from how it is turned. */
  measured: boolean;
  /** Seconds since it was seen; it begins unseen. */
  unseen: number;
  deed: Deed | null;
  stick: 'free' | 'aims' | 'spent';
  /** What its ray meets in this picture. */
  hit: PanelHit | null;
  handle: Handle | null;
  thing: RoomThing | null;
}

export interface ControllerTools {
  readonly host: ImmersiveHost;
  readonly view: Viewpoint;
  readonly panel: Panel;
  readonly free: Free;
  /** Presses a button of the panel. */
  readonly press: (id: string) => void;
  /** Draws the knob of a rail there, 0 to 1. */
  readonly slide: (id: string, to: number) => void;
  /** Moves the person, in the way that is comfortable for them. */
  readonly jump: (act: () => void) => void;
}

/** What the person does with what they hold in their hands. */
export class Controllers {
  readonly root = new Group();
  private readonly all = new Map<XRInputSource, Controller>();
  private readonly landing = new Landing();
  /** The part of her that was taken last. */
  last: Effector | null = null;

  constructor(private readonly session: XRSession, private readonly tools: ControllerTools, signal: AbortSignal) {
    this.root.add(this.landing.root);
    for (const source of session.inputSources) this.add(source);
    session.addEventListener('inputsourceschange', ({ added, removed }) => {
      for (const source of removed) this.remove(source);
      for (const source of added) this.add(source);
    }, { signal });
    for (const by of ['select', 'squeeze'] as const) {
      session.addEventListener(`${by}start`, ({ inputSource, frame }) => { this.begin(this.add(inputSource), by, frame); }, { signal });
      // This comes before the end, and only when the person meant it.
      session.addEventListener(by, ({ inputSource }) => { this.finish(this.all.get(inputSource), true, by); }, { signal });
      session.addEventListener(`${by}end`, ({ inputSource }) => { this.finish(this.all.get(inputSource), false, by); }, { signal });
    }
  }

  get holding(): boolean { return this.deeds('grab').length > 0 || this.deeds('thing').length > 0; }
  /** Something hangs on a ray, so it can be brought nearer. */
  get reeling(): boolean { return [...this.all.values()].some(({ deed }) => isHeld(deed) && deed.deepen !== undefined); }
  /** Parts of her that are held, and those that a press would take. */
  get held(): ReadonlySet<string> { return new Set(this.deeds('grab').map(({ id }) => id!)); }
  get pointed(): ReadonlySet<Effector> { return new Set([...this.all.values()].flatMap(({ handle, deed }) => (handle && !deed ? [handle.effector] : []))); }
  /** Things that are held, and those that a press would take. */
  get things(): ReadonlyMap<string, { readonly held: boolean }> {
    const all = new Map<string, { readonly held: boolean }>();
    for (const { thing, deed } of this.all.values()) if (thing && !deed) all.set(thing.object.id, { held: false });
    for (const { id } of this.deeds('thing')) all.set(id!, { held: true });
    return all;
  }
  /** Buttons under a ray, and those that are pressed down. */
  get hovered(): ReadonlySet<string> { return new Set([...this.all.values()].flatMap(({ hit, deed }) => (hit?.button && (!deed || deed.kind === 'press') ? [hit.button.control.id] : []))); }
  get pressed(): ReadonlySet<string> { return new Set(this.deeds('press').map(({ id }) => id!)); }
  get movesPanel(): boolean { return this.deeds('panel').length > 0; }

  /** Reads where the hands are now. What a lost one held is taken back. `jumped`: the person was moved since the last picture. */
  track(frame: XRFrame, space: XRReferenceSpace, dt: number, jumped: boolean): void {
    for (const controller of this.all.values()) {
      if (!this.read(controller, frame, space)) {
        controller.unseen += dt;
        if (controller.unseen > PATIENCE) this.drop(controller);
      }
      if (!jumped || !controller.deed) continue;
      if (controller.deed.rebase && controller.unseen === 0) controller.deed.rebase(); else this.finish(controller, false);
    }
  }

  /** Lets every hand go on with what it does. */
  act(dt: number): void {
    for (const controller of this.all.values()) {
      const { aim, grip, held, beam, unseen } = controller;
      if (unseen > 0) { beam.root.visible = false; controller.hit = controller.handle = controller.thing = null; continue; }
      const ray = rayOf(aim);
      controller.hit = this.tools.panel.hit(ray);
      controller.handle = this.pick(controller, ray);
      controller.thing = this.pickThing(controller, ray);
      this.steer(controller, ray, dt);
      if (controller.deed && !controller.deed.step()) this.finish(controller, false);
      const { deed, hit, handle, thing } = controller;
      const points = hit?.distance ?? (handle ? handle.at.distanceTo(aim.position) : thing && thingAlong([thing], ray)?.distance) ?? null;
      beam.show(aim, held ? grip : null, {
        length: deed ? deed.length() : points, busy: deed !== null,
        ray: controller.stick !== 'aims' && (!deed || deed.length() !== null),
      });
    }
  }

  /** Takes back everything that is held, pressed or touched. */
  cancel(): void {
    this.giveBack();
    for (const controller of this.all.values()) { this.finish(controller, false); this.stopAiming(controller, 'spent'); }
  }
  /** Takes back only what was done to her and to the things. */
  giveBack(): void { for (const controller of this.all.values()) if (isHeld(controller.deed)) this.finish(controller, false); }

  /** Shows no hands, because nobody may use them now. */
  hide(): void {
    for (const controller of this.all.values()) {
      controller.beam.root.visible = false;
      controller.hit = controller.handle = controller.thing = null;
    }
  }

  /** Everything that hangs on a ray comes nearer for less than 0, or goes further away, in metres. */
  deepen(by: number): void { for (const { deed } of this.all.values()) if (isHeld(deed)) deed.deepen?.(by); }

  dispose(): void {
    this.cancel();
    for (const { beam } of this.all.values()) beam.dispose();
    this.all.clear();
    this.landing.dispose();
    this.root.removeFromParent();
  }

  private deeds(kind: Deed['kind']): Deed[] { return [...this.all.values()].flatMap(({ deed }) => (deed?.kind === kind ? [deed] : [])); }

  private add(source: XRInputSource): Controller {
    const known = this.all.get(source);
    if (known) return known;
    const pose = (): Pose => ({ position: new Vector3(), rotation: new Quaternion() });
    const controller: Controller = {
      source, beam: new Beam(), near: pose(), aim: pose(), grip: pose(), held: false, measured: false, unseen: Infinity, deed: null, stick: 'free', hit: null, handle: null, thing: null,
    };
    controller.beam.root.visible = false;
    this.root.add(controller.beam.root);
    this.all.set(source, controller);
    return controller;
  }

  private remove(source: XRInputSource): void {
    const controller = this.all.get(source);
    if (!controller) return;
    this.drop(controller);
    controller.beam.dispose();
    this.all.delete(source);
  }

  private drop(controller: Controller): void { this.finish(controller, false); this.stopAiming(controller, 'free'); }

  /** False when nobody knows where it is. Then it stays where it was. */
  private read(controller: Controller, frame: XRFrame, space: XRReferenceSpace): boolean {
    const { source: { targetRaySpace, gripSpace }, near, aim, grip } = controller;
    const points = frame.getPose(targetRaySpace, space);
    const holds = gripSpace ? frame.getPose(gripSpace, space) : null;
    if (!points || (gripSpace && !holds)) return false;
    const guessed = (holds ?? points).emulatedPosition;
    // Some controllers never know their place. For all others a guess means that the cameras have lost them.
    if (guessed && controller.measured) return false;
    controller.measured ||= !guessed;
    controller.held = holds !== null;
    controller.unseen = 0;
    const { rig } = this.tools.view;
    copy(points.transform, near);
    for (const [from, into] of [[points, aim], [holds ?? points, grip]] as const) {
      copy(from.transform, into);
      into.position.applyMatrix4(rig.matrixWorld);
      into.rotation.premultiply(rig.quaternion);
    }
    return true;
  }

  private begin(controller: Controller, by: Deed['by'], frame: XRFrame): void {
    const { host, panel, view } = this.tools;
    const space = host.renderer.xr.getReferenceSpace();
    if (controller.deed || this.session.visibilityState !== 'visible') return;
    // Some only exist while they are pressed, so no picture has asked for them yet.
    if (controller.unseen > 0 && !(space && this.read(controller, frame, space))) return;
    const ray = rayOf(controller.aim);
    const hit = panel.hit(ray);
    const at = by === 'squeeze' && controller.held ? this.atHand(controller, hit) : null;
    if (at) { controller.deed = 'effector' in at ? this.grab(controller, by, at.effector) : this.carry(controller, by, at.object.id); return; }
    if (hit) {
      if (by === 'squeeze' || hit.title) controller.deed = this.carryPanel(controller, by, view);
      else if (hit.button && !hit.button.control.disabled) controller.deed = this.pressDown(controller, by, hit.button.control.id);
      return;
    }
    if (by === 'squeeze') return;
    const handle = this.pick(controller, ray);
    const thing = this.pickThing(controller, ray);
    if (handle) controller.deed = this.grab(controller, by, handle.effector);
    else if (thing) controller.deed = this.carry(controller, by, thing.object.id);
    else if (!host.grabbing()) controller.deed = this.touch(controller, by, ray);
  }

  /** What a hand closes on: the nearer one of a handle and a thing. The panel comes first, unless it is further away than they are. */
  private atHand({ grip }: Controller, hit: PanelHit | null): Handle | RoomThing | null {
    const most = Math.min(REACH, hit?.distance ?? REACH);
    const handle = nearest(this.untaken(), at => at.distanceTo(grip.position), most);
    const thing = thingNear(this.loose(), grip.position, Math.min(TOUCH, most, handle?.at.distanceTo(grip.position) ?? TOUCH));
    return thing?.thing ?? handle;
  }

  private finish(controller: Controller | undefined, meant: boolean, by?: Deed['by']): void {
    const deed = controller?.deed;
    if (!deed || (by && deed.by !== by)) return;
    controller.deed = null;
    deed.end(meant);
  }

  private pressDown(controller: Controller, by: Deed['by'], id: string): Deed {
    const { panel, slide } = this.tools;
    const rail = panel.hit(rayOf(controller.aim))?.button;
    const draw = (): void => {
      const hit = panel.hit(rayOf(controller.aim));
      const to = hit && panel.share(id, hit);
      if (to !== null) slide(id, to);
    };
    // The knob goes along with the ray, and stays where it was last.
    if (rail && isRail(rail.control)) return { kind: 'press', by, id, step: () => { draw(); return true; }, rebase: () => undefined, length: () => controller.hit?.distance ?? null, end: () => undefined };
    return {
      kind: 'press', by, id, step: () => true, rebase: () => undefined,
      length: () => controller.hit?.distance ?? null,
      // Whoever changes their mind slides off the button.
      end: (meant) => { if (meant && this.tools.panel.hit(rayOf(controller.aim))?.button?.control.id === id) this.tools.press(id); },
    };
  }

  /** The panel goes along with the person, so its place is meant within the space of the headset. */
  private carryPanel(controller: Controller, by: Deed['by'], view: Viewpoint): Deed {
    const { root } = this.tools.panel;
    const from = { position: root.position.clone(), rotation: root.quaternion.clone() };
    const hold = new Hold(controller.near, from);
    const length = controller.aim.position.distanceTo(root.getWorldPosition(new Vector3()));
    return {
      kind: 'panel', by, rebase: () => undefined, deepen: (way) => { hold.deepen(way); },
      length: () => controller.hit?.distance ?? length,
      step: () => {
        root.position.copy(hold.follow(controller.near).position);
        this.tools.panel.face(view.head);
        return true;
      },
      end: (meant) => { if (!meant) { root.position.copy(from.position); root.quaternion.copy(from.rotation); } },
    };
  }

  private grab(controller: Controller, by: Deed['by'], effector: Effector): Deed | null {
    const { host } = this.tools;
    const grabbing = host.grabbing();
    const start = grabbing?.take(effector);
    if (!grabbing || !start) return null;
    this.last = effector;
    const direct = by === 'squeeze';
    const hand = direct ? controller.grip : controller.aim;
    const hold = new Hold(hand, start);
    let strayed = false;
    return {
      kind: 'grab', by, id: effector, rebase: () => { hold.rebase(hand); },
      length: () => (direct ? null : hold.target.position.distanceTo(hand.position)),
      step: () => {
        // Somebody else may have come in her place, or her handles were put away.
        if (host.grabbing() !== grabbing || !grabbing.handles().some(handle => handle.effector === effector)) return false;
        const { position, rotation } = hold.follow(hand);
        strayed ||= position.distanceTo(start.position) > STILL.metres || (direct && rotation.angleTo(start.rotation) > STILL.radians);
        // On the far end of a ray every tremble would turn her wrist.
        grabbing.lead(effector, position, direct ? rotation : null);
        return true;
      },
      // Somebody who only pressed has chosen it, and moved nothing.
      end: (meant) => { grabbing.letGo(effector, meant && strayed); },
      ...(!direct && { deepen: (way: number) => { hold.deepen(way); } }),
    };
  }

  /** A thing in a hand goes along with it, and one on a ray keeps its turn until the stick says otherwise. */
  private carry(controller: Controller, by: Deed['by'], id: string): Deed | null {
    const { host } = this.tools;
    const things = host.things();
    const start = things?.take(id);
    if (!things || !start) return null;
    const direct = by === 'squeeze';
    const hand = direct ? controller.grip : controller.aim;
    const hold = new Hold(hand, start);
    const turn = start.rotation.clone();
    let strayed = false;
    return {
      kind: 'thing', by, id, rebase: () => { hold.rebase(hand); },
      length: () => (direct ? null : hold.target.position.distanceTo(hand.position)),
      step: () => {
        const { position, rotation } = hold.follow(hand);
        if (direct) turn.copy(rotation);
        strayed ||= position.distanceTo(start.position) > STILL.metres || turn.angleTo(start.rotation) > STILL.radians;
        return host.things() === things && things.lead(id, position, turn);
      },
      end: (meant) => { things.letGo(id, meant && strayed); },
      ...(!direct && {
        deepen: (way: number) => { hold.deepen(way); },
        spin: (angle: number) => { turn.premultiply(new Quaternion().setFromAxisAngle(UP, angle)); },
      }),
    };
  }

  /** One hand at a time: she knows one finger. */
  private touch(controller: Controller, by: Deed['by'], ray: Ray): Deed | null {
    const { touchable, standing } = this.tools.host;
    if (this.deeds('touch').length > 0) return null;
    const her = standing().at;
    const touching = Touching.on(touchable, ray, her);
    const length = Math.hypot(her.x - ray.origin.x, her.z - ray.origin.z);
    return touching && {
      kind: 'touch', by, length: () => length,
      step: () => { touching.follow(rayOf(controller.aim)); return this.tools.host.grabbing() === null; },
      end: (meant) => { touching.end(rayOf(controller.aim), meant); },
    };
  }

  /** The stick: depth for what hangs on the ray of this hand, and otherwise the way around. */
  private steer(controller: Controller, ray: Ray, dt: number): void {
    const { deed } = controller;
    const [x, y] = stickOf(controller.source);
    if (deed?.deepen) {
      if (Math.abs(y) > STICK.idle) deed.deepen(-y * DEPTH_SPEED * dt);
      if (Math.abs(x) > STICK.idle) deed.spin?.(-x * TURN_SPEED * dt);
      // A stick that is still pushed when the thing is let go shall not send anybody away.
      controller.stick = 'spent';
      return;
    }
    const { view, jump } = this.tools;
    const back = Math.hypot(x, y) < STICK.back;
    if (controller.stick === 'aims') this.aim(controller, ray, back);
    else if (controller.stick === 'spent') { if (back) controller.stick = 'free'; }
    else if (-y > STICK.pushed && -y > Math.abs(x)) { if (![...this.all.values()].some(({ stick }) => stick === 'aims')) controller.stick = 'aims'; }
    else if (Math.abs(x) > STICK.pushed) {
      controller.stick = 'spent';
      jump(() => { view.turn(-Math.sign(x) * TURN); });
    }
  }

  private aim(controller: Controller, ray: Ray, go: boolean): void {
    const { view, free, jump, host } = this.tools;
    const { points, lands } = arc(ray, host.standing().at.y);
    const may = lands !== null && free(lands.x, lands.z);
    if (!go) { this.landing.show(points, lands, may); return; }
    this.stopAiming(controller, 'free');
    if (may) jump(() => { view.goTo(lands.x, lands.z); });
  }

  private stopAiming(controller: Controller, next: Controller['stick']): void {
    if (controller.stick === 'aims') this.landing.hide();
    controller.stick = next;
  }

  private untaken(): readonly Handle[] {
    const { held } = this;
    return this.tools.host.grabbing()?.handles().filter(({ effector }) => !held.has(effector)) ?? [];
  }

  private loose(): readonly RoomThing[] {
    const held = this.deeds('thing').map(({ id }) => id);
    return this.tools.host.things()?.all().filter(({ object: { id } }) => !held.includes(id)) ?? [];
  }

  /** The thing that a press would take, in the same way. Handles lie over everything, and she herself comes before what is behind her. */
  private pickThing(controller: Controller, ray: Ray): RoomThing | null {
    const { host, panel } = this.tools;
    const hit = panel.hit(ray);
    if (controller.held) {
      const at = this.atHand(controller, hit);
      if (at) return 'object' in at ? at : null;
    }
    if (hit || controller.handle) return null;
    const along = thingAlong(this.loose(), ray);
    if (!along) return null;
    const { x, z } = host.standing().at;
    const her = Math.hypot(x - ray.origin.x, z - ray.origin.z);
    return along.distance > her - BEFORE_HER && host.touchable.region(ray) ? null : along.thing;
  }

  /** The handle that a press would take: by the hand that is at it, or else by the ray, unless the panel is in between. */
  private pick(controller: Controller, ray: Ray): Handle | null {
    const hit = this.tools.panel.hit(ray);
    const close = controller.held ? this.atHand(controller, hit) : null;
    if (close || hit) return close && 'effector' in close ? close : null;
    const handles = this.untaken();
    return nearest(handles, (at) => {
      const far = at.clone().sub(ray.origin).dot(ray.direction);
      return far > 0 ? ray.distanceToPoint(at) / Math.max(AIM.least, far * AIM.share) : Infinity;
    }, 1);
  }
}

function nearest(handles: readonly Handle[], away: (at: Vector3) => number, most: number): Handle | null {
  let [least, found]: [number, Handle | null] = [most, null];
  for (const handle of handles) {
    const now = away(handle.at);
    if (now <= least) { least = now; found = handle; }
  }
  return found;
}

const UP = new Vector3(0, 1, 0);
/** Whether it is about her or a thing, and not about the panel. */
const isHeld = (deed: Deed | null): deed is Deed => deed?.kind === 'grab' || deed?.kind === 'thing';

const rayOf = ({ position, rotation }: Pose): Ray => new Ray(position.clone(), new Vector3(0, 0, -1).applyQuaternion(rotation));

function copy({ position: { x, y, z }, orientation }: XRRigidTransform, into: Pose): void {
  into.position.set(x, y, z);
  into.rotation.set(orientation.x, orientation.y, orientation.z, orientation.w);
}

/** To the right and towards the person, from -1 to 1. The stick comes after the touchpad, where there are both. */
function stickOf({ gamepad }: XRInputSource): readonly [x: number, y: number] {
  const axes = gamepad?.axes ?? [];
  return axes.length >= 4 ? [axes[2]!, axes[3]!] : [axes[0] ?? 0, axes[1] ?? 0];
}
