import { Box3, Mesh, Quaternion, SkinnedMesh, Vector3, type AnimationClip, type Object3D, type Ray } from 'three';
import type { VRM, VRMHumanBoneName, VRMSpringBoneColliderGroup, VRMSpringBoneJoint } from '@pixiv/three-vrm';
import { Accessories } from './accessories.js';
import type { Touch } from './actions/policy.js';
import type { EmbodimentActionPayload, EmbodimentExpression, EmbodimentGesture } from './protocol.js';
import { Between } from './between.js';
import { Blink } from './blink.js';
import { COMMON, Contact } from './contact/contact.js';
import { SURFACE } from './contact/strands.js';
import { Flush, markCheeks } from './cheeks.js';
import { Walk, type Stride } from './walk.js';
import { Body, standingClip } from './body.js';
import { Director, type GestureState, type MotionInfo, type Reaction, type TurnState } from './director.js';
import { approach, clamp } from './ease.js';
import { FaceRig, parseLidPlan, type LidPlan } from './face-rig.js';
import type { Figure } from './framing.js';
import { Gaze, type Look } from './gaze.js';
import { Hands, SIDES } from './hands.js';
import { Lean } from './lean.js';
import { loadMotion, type LoadedModel } from './load-model.js';
import { AvatarModelError } from './model-file.js';
import { Mouth } from './mouth.js';
import { OneArm, type OneArmGestures } from './one-arm.js';
import { PhotoPoses } from './photo-poses.js';
import type { Physics } from './physics/physics.js';
import { Poise } from './poise.js';
import { PERSON, Posing, type ReachOptions } from './reach/posing.js';
import { parsePose, type SavedPose } from './reach/saved-pose.js';
import type { Effector } from './reach/effectors.js';
import { POINTER, touchedRegion, type BodyRegion } from './touch.js';
import { Stoop } from './stoop.js';
import { Upright } from './upright.js';
import type { Legs } from './world/legs.js';
import { turnTo, type Standing } from './world/place.js';
import type { FigureBody } from './objects/figure.js';
import type { LiveObjects } from './objects/live.js';
import type { Sidecars } from './sidecars/formats.js';
import type { Places } from './wardrobe/places.js';
import type * as World from './world/index.js';
import type { Lap } from './world/lap.js';
import type { Room } from './world/room.js';
import type { Going, Order, Posture, Travel } from './world/travel.js';

const STANDING = 'standing';
/** The smile that comes and goes by itself: whose it is, and how strong at most. */
const HINT = { mood: 'approval', share: 0.3 } as const;

/** She lives in steps of this length, in seconds, on every screen. */
const STEP = 1 / 60;
/** What a slow device has to make up for at most in one picture. The rest is left out and counted, and what she does jumps over it. */
const MOST_STEPS = 6;

/** Milliseconds that the clock on the wall has to be ahead before she heeds it: nobody was drawing her then. */
const UNSEEN = 500;

/** How firm a touch is that nobody can measure. */
const PRESSED = 0.5;

/** From her eyes up to where her head is taken, so that her face stays free, in metres for a figure of common size. */
const BROW = 0.07;

/** Where a hand makes her lean into it. */
const LEANS_FROM: readonly (BodyRegion | null)[] = ['head', 'forehead', 'nose', 'cheek', 'lips', 'chin', 'ear'];

/** Whoever takes her hand on a seat does not pull her off it. */
const SEAT = 'seat';
/** Eyes and head follow a place she looks at so far by themselves, in degrees; her neck does the rest, up to its own end. */
const AIM = { yaw: 30, pitch: 18, neck: { yaw: 38, pitch: 42 }, seconds: 0.25 } as const;
/** A pin that is this close to where a pose had it has not been moved, as a share of the height of her hips. */
const UNMOVED = 2e-3;
const UP = new Vector3(0, 1, 0);
const HOME: Standing = { x: 0, z: 0, yaw: 0 };

export interface CompanionOptions {
  /** What each material is, by its name. */
  readonly roles?: Readonly<Record<string, string>>;
  /** Simulates cloth and soft tissue instead of letting them follow the bones. */
  readonly physics?: boolean;
  /** Keeps her hands, arms and hair out of her body. Off only to see what the motions alone would do. */
  readonly contact?: boolean;
  /** Where her small habits get their chance from, 0 to 1. The same numbers make the same life. */
  readonly random?: () => number;
  /** What her package says about her beside the model. What it does not say stays as with everybody. */
  readonly traits?: Pick<Partial<Sidecars>, 'body' | 'expressions' | 'behavior'>;
  /** The places on her that the package names. */
  readonly places?: Places | null;
}

/** A VRM animation and what it is for. */
export interface StageMotion extends Omit<MotionInfo, 'duration'> {
  readonly data: ArrayBuffer;
}

/** A room, and what it takes to live in one. */
export type Home = Pick<typeof World, 'Lap' | 'Legs' | 'Travel'> & { readonly room: Room };
/** Where she is held up: on both feet, or by a seat. */
export interface Support { readonly at: Standing; readonly seat: string | null }

type Roles = Readonly<Record<string, string>>;
/** What knows her outside. */
interface Senses { readonly contact: Contact | null; readonly physics: Physics | null }
type Spring = readonly [joint: VRMSpringBoneJoint, obstacles: VRMSpringBoneColliderGroup[]];
const springsOf = ({ springBoneManager }: VRM): readonly Spring[] => [...springBoneManager?.joints ?? []].map(joint => [joint, joint.colliderGroups]);

/** One companion on the stage: what she is asked to do, says and looks at, as a pose for every frame. */
export class Companion {
  readonly poses: PhotoPoses;
  readonly mouth = new Mouth();
  /** Takes her by hands, feet, hips and head, and holds poses; null for a figure without all of her limbs. */
  readonly posing: Posing | null;
  /** The ray through the finger that lies on her right now, in the room she stands in; null while there is none. */
  hand: Ray | null = null;
  private handOn: BodyRegion | null = null;
  /** What she looks at instead of the person, in the room; null for the person. */
  focus: Vector3 | null = null;
  /** Makes of her own feelings what her face shows, while somebody else has a say in it, such as a clip. */
  mask: ((own: ReadonlyMap<EmbodimentExpression, number>) => ReadonlyMap<EmbodimentExpression, number>) | null = null;
  /** Whether she can see what she looks at without turning round. */
  sees = true;
  private readonly crane: Look = { yaw: 0, pitch: 0 };
  private readonly lean = new Lean();
  private director!: Director;
  private gaze!: Gaze;
  private blink!: Blink;
  private flush = new Flush();
  private poise!: Poise;
  private hands!: Hands;
  private readonly face: FaceRig;
  private readonly body: Body;
  private readonly walk: Walk;
  private readonly single: OneArm;
  private readonly upright: Upright;
  private readonly stoop: Stoop;
  /** Measured when she first needs them to get around a room. */
  private legs: Legs | null = null;
  private readonly restingHead: Vector3;
  /** How the file places her, and her head in there. */
  private readonly rest: { readonly place: Vector3; readonly turn: Quaternion; readonly head: Vector3 };
  /** Her way through a room, and where she stood after her last two steps. Without a room she stands where the file puts her. */
  private travel: Travel | null = null;
  private room: Room | null = null;
  private lap: Lap | null = null;
  /** The things of that room in her hands. Null until they are there, and without a room. */
  private live: LiveObjects | null = null;
  /** Where her hands are led there. */
  private handling: FigureBody['goals'] | null = null;
  /** Counts what was asked for, because things take a moment to come. */
  private taking = 0;
  private soft = false;
  /** Where she was held up last. */
  support: Support = { at: HOME, seat: null };
  private stood: { before: Standing; after: Standing } = { before: HOME, after: HOME };
  private stray = false;
  /** What she sits on, for simulated cloth. */
  private bench: Physics['seat'] = null;
  /** How far she is from where the file has her, in the last picture. */
  readonly travelled = new Vector3();
  private jump = false;
  /** The saved pose that she took, and holds instead of her motion. */
  private posed: SavedPose | null = null;
  /** Hair and cloth, and what they normally cannot pass. */
  private springs: readonly Spring[];
  /** The time she has reached, in milliseconds since 1970. */
  private clock = Date.now();
  private readonly between: Between;
  /** What she can do, for when she begins anew. */
  private readonly learned: MotionInfo[] = [];
  /** Steps of 1/60 s that she has taken so far, and those that were left out. Her body moves with no other clock. */
  steps = 0;
  dropped = 0;
  /** Called after each step, when her bones are where it has put them and no picture lies in between. */
  stepped: (() => void) | null = null;
  /** Seconds that have passed since her last step; less than none after one that came early. */
  private owed = 0;

  private constructor(private readonly vrm: VRM, private readonly accessories: Accessories, readonly figure: Figure, private senses: Senses, private readonly learnAgain: (roles: Roles) => Promise<Senses>, lids: LidPlan, private readonly random: () => number, private readonly traits: NonNullable<CompanionOptions['traits']>, private readonly places: Places | null) {
    this.wake();
    this.between = new Between(vrm.scene, vrm.humanoid.normalizedHumanBonesRoot);
    this.restingHead = this.headPlace();
    this.springs = springsOf(vrm);
    this.walk = new Walk(vrm);
    this.single = new OneArm(vrm.humanoid);
    this.upright = new Upright(vrm);
    this.stoop = new Stoop(vrm, this.size);
    this.body = new Body(vrm, this.figure, places?.sight);
    this.posing = Posing.of(vrm, this.figure);
    const { position, quaternion } = vrm.scene;
    this.rest = { place: position.clone(), turn: quaternion.clone(), head: vrm.scene.worldToLocal(this.restingHead.clone()) };
    this.face = new FaceRig(vrm, lids, traits.expressions);
    markCheeks(vrm);
    const standing = standingClip(vrm);
    const rest = { id: STANDING, kind: 'idle', loop: true, duration: standing.duration } as const;
    const cheer = { ...rest, id: '@photo-cheer' };
    this.poses = new PhotoPoses(rest, cheer);
    this.add(rest, standing);
    this.body.addClip(cheer.id, standingClip(vrm, true));
  }

  /** Her habits, as on her first day. */
  private wake(): void {
    const { random, traits } = this;
    this.director = new Director(random, traits.behavior);
    for (const motion of this.learned) this.director.addMotion(motion);
    this.gaze = new Gaze(random, traits.behavior?.eyeContact);
    this.blink = new Blink(random);
    this.poise = new Poise(random);
    this.hands = new Hands(random);
  }

  /**
   * As she was when she came: no pose, no pins, nothing that she was asked for, and no steps taken. She keeps her motions and
   * her clothes, and stands where the file has her until `enter`. With the same numbers from `random` she lives the same life.
   */
  reset(): void {
    this.enter(null);
    this.feel(null);
    this.focus = null;
    this.posed = null;
    this.posing?.reset();
    this.poses.choose('');
    this.single.reset();
    this.mouth.cue(null);
    this.wake();
    this.accessories.reset();
    this.senses.contact?.reset();
    this.lean.rest();
    this.flush = new Flush();
    Object.assign(this.crane, { yaw: 0, pitch: 0 });
    this.steps = this.dropped = this.owed = 0;
    this.clock = Date.now();
  }

  static async from({ gltf }: LoadedModel, vrm: VRM, { roles = {}, physics = false, contact: feels = true, random = Math.random, traits = {}, places = null }: CompanionOptions = {}): Promise<Companion> {
    const accessories = await Accessories.read(gltf, vrm, random, traits.body?.joints);
    const figure = measure(vrm.scene, vrm);
    const size = (figure.eyes - figure.hips) / COMMON;
    const free = springsOf(vrm);
    const learn = async (materials: Roles): Promise<Senses> => {
      // Contact gives every spring obstacles of its own. What she wore before shall not stay among them.
      for (const [joint, obstacles] of free) joint.colliderGroups = obstacles;
      const contact = feels ? await Contact.of(vrm, materials, size).catch((error: unknown) => {
        console.error('She cannot feel her own body; her hands follow the motions alone.', error);
        return null;
      }) : null;
      const simulated = physics ? await import('./physics/physics.js').then(({ Physics }) => Physics.from(gltf, vrm, materials, size)).catch((error: unknown) => {
        // She is worth showing without it.
        console.error('The physics could not be started; everything follows the bones.', error);
        return null;
      }) : null;
      // Simulated flesh gives way further than springs do.
      if (simulated && contact) contact.softness = 0.024;
      return { contact, physics: simulated };
    };
    return new Companion(vrm, accessories, figure, await learn(roles), learn, parseLidPlan(gltf.parser.json.extras), random, traits, places);
  }

  /** What simulates her cloth and flesh. */
  get physics(): Physics | null { return this.senses.physics; }

  /** Settled while nobody changes what she looks like. */
  private fitting: Promise<unknown> = Promise.resolve();
  private gone = false;
  private still = false;
  /** True while she must neither be moved nor drawn, because she gets a new outside. */
  refitting = false;

  /** Changes what she looks like from outside, and lets hands, hair and cloth learn it. Nobody may draw or move her until it is done. */
  async refit(swap: () => void, roles: Roles): Promise<void> {
    await this.fitting;
    if (this.gone) { swap(); return; }
    this.refitting = true;
    const done = this.learnOutside(swap, roles).finally(() => { this.refitting = false; });
    this.fitting = done.catch(() => undefined);
    await done;
  }

  private async learnOutside(swap: () => void, roles: Roles): Promise<void> {
    this.restore();
    this.physics?.leave();
    const back = this.beAtRest();
    try {
      this.vrm.springBoneManager?.reset();
      this.vrm.scene.updateMatrixWorld(true);
      swap();
      this.senses = await this.learnAgain(roles);
    } finally {
      back();
      this.springs = springsOf(this.vrm);
      this.jump = true;
      if (this.gone) this.physics?.dispose();
    }
  }

  /** Puts her where the file has her, at rest, to measure something. Gives back what ends that. */
  private beAtRest(): () => void {
    const { vrm: { scene, humanoid }, rest } = this;
    // Somebody is already measuring her.
    if (this.still) return () => undefined;
    this.still = true;
    this.restore();
    const pose = humanoid.getNormalizedPose();
    humanoid.resetNormalizedPose();
    scene.position.copy(rest.place);
    scene.quaternion.copy(rest.turn);
    humanoid.update();
    scene.updateMatrixWorld(true);
    return () => {
      this.still = false;
      humanoid.setNormalizedPose(pose);
      humanoid.update();
      this.stand(1);
    };
  }

  /** Learns motions one after the other; she can use each of them as soon as it is read. */
  async learn(motions: readonly StageMotion[], signal: AbortSignal): Promise<void> {
    for (const { data, ...motion } of motions) {
      this.add(motion, await loadMotion(data, this.vrm, signal));
      if (motion.kind !== 'idle') continue;
      this.director.dropMotion(STANDING);
      const own = this.learned.findIndex(({ id }) => id === STANDING);
      if (own >= 0) this.learned.splice(own, 1);
    }
  }

  private add(motion: Omit<MotionInfo, 'duration'>, clip: AnimationClip): void {
    this.body.addClip(motion.id, clip);
    const info = { ...motion, duration: clip.duration };
    this.learned.push(info);
    this.director.addMotion(info);
    this.single.add(info, clip);
    this.poses.add(info);
  }

  setTurn(turn: TurnState): void { this.director.setTurn(turn); }

  act(action: EmbodimentActionPayload): boolean {
    this.catchUp();
    return this.director.act(action);
  }

  react(reaction: Reaction): boolean {
    this.catchUp();
    return this.director.react(reaction);
  }

  /** The idle motion of her package that she is in or goes back to. Null while she has only the quiet stand that everybody has. */
  get idle(): string | null { return this.director.idle === STANDING ? null : this.director.idle; }

  /** Goes on with one of her idle motions. False when she does not have it. */
  settle(id: string): boolean { return this.director.settle(id); }

  /** The gestures she knows. */
  get gestures(): readonly EmbodimentGesture[] { return this.director.gestures; }

  /** How her newest gesture is going. */
  get gesture(): GestureState {
    this.catchUp();
    return this.director.gesture;
  }

  dropGesture(): void { this.director.dropGesture(); }

  /** Her gestures of one arm, beside what the rest of her does. */
  get arms(): OneArmGestures {
    if (this.single.active) this.catchUp();
    return this.single;
  }

  /** What she does goes on by the clock, also while nobody draws her. It gets there in one jump, whatever it was. */
  private catchUp(): void {
    const missed = Date.now() - this.clock;
    // The clock on the wall does not tick as evenly as the screen, and somebody may set it back.
    if (missed <= UNSEEN && missed >= -1_000) return;
    this.clock += missed;
    if (missed > 0) this.skip(missed / 1000);
  }

  private skip(seconds: number): void {
    this.director.skip(seconds);
    this.single.skip(seconds);
  }

  /**
   * Puts her into a room at once, or back to where the file has her: where it says, at a seat to sit down on, or where
   * somebody new comes in. False when she has no legs to walk there.
   */
  enter(home: Home | null, where: Standing | null = null, seat: string | null = null): boolean {
    this.leaveHands();
    this.leaveThings();
    this.room = home?.room ?? null;
    if (home && !this.legs) {
      const back = this.beAtRest();
      this.vrm.springBoneManager?.reset();
      this.legs = home.Legs.of(this.vrm, this.figure);
      if (this.legs) this.lap = new home.Lap(this.vrm, this.legs.build.under);
      back();
    }
    const { legs } = this;
    this.travel = home && legs && new home.Travel(home.room, legs.build, where, seat);
    const start = this.travel?.at ?? HOME;
    this.stood = { before: start, after: start };
    this.support = { at: start, seat: this.travel?.seatId ?? null };
    this.jump = true;
    return this.travel !== null || home === null;
  }

  /** Gives her hands the things of her room. What makes them solid is large and comes only now, and not for an empty room. */
  async takeUp(): Promise<void> {
    const { room, posing } = this;
    const mine = this.taking += 1;
    if (!room || !posing || room.objects.length === 0) return;
    const { FigureBody, LiveObjects } = await import('./objects/index.js');
    await this.fitting;
    if (mine !== this.taking) return;
    // Measured in the middle of a motion, she would be another one every time.
    const back = this.beAtRest();
    const body = new FigureBody(this.vrm, posing, this.size);
    back();
    const live = await LiveObjects.open(room, body);
    if (mine !== this.taking) { live.dispose(); return; }
    this.live = live;
    this.handling = body.goals;
    for (const side of SIDES) live.hands.yields(side, this.soft);
  }

  /** What her hands can do with the things around her; null while there are none. */
  get things(): LiveObjects['hands'] | null { return this.stray ? null : this.live?.hands ?? null; }
  /** The same with the room, for where a thing stands when nobody holds it. */
  get objects(): LiveObjects | null { return this.live; }

  /** Lets her arms give way to whoever pushes them, in a room with things. */
  set yielding(on: boolean) {
    this.soft = on;
    for (const side of SIDES) this.live?.hands.yields(side, on);
  }
  /** False also when the forces got out of hand and were switched off. */
  get yielding(): boolean { return this.live ? SIDES.every(side => this.live!.hands.yielding(side)) : this.soft; }

  private leaveThings(): void {
    this.taking += 1;
    this.live?.dispose();
    this.live = null;
    this.handling = null;
  }

  /** While somebody else says where she is, such as a camera in a real room, she stands as the file has her, and does not travel. */
  set away(away: boolean) {
    if (away === this.stray) return;
    if (away) this.halt();
    for (const side of SIDES) {
      if (away) this.live?.hands.drop(side);
      this.live?.hands.yields(side, !away && this.soft);
    }
    this.stray = away;
    this.jump = true;
  }

  /** Whether she can go somewhere. */
  get travels(): boolean { return this.travel !== null && !this.stray; }
  get going(): Going { return this.travel?.going ?? 'none'; }
  get posture(): Posture { return this.stray ? 'standing' : this.travel?.posture ?? 'standing'; }
  get seat(): string | null { return this.stray ? null : this.travel?.seatId ?? null; }
  /** Where she stands in the room, and how she is turned. */
  get standing(): Standing { return this.stray ? HOME : this.stood.after; }
  /** She stands where she cannot get away from, and refuses to go anywhere. */
  get stuck(): boolean { return this.travels && this.travel!.stuck; }
  /** The closest place where she has room. Null when she does not travel. */
  get aside(): Standing | null { return this.travels ? this.travel!.aside : null; }
  /** True while her legs are busy. */
  get moving(): boolean { return this.travels && this.travel!.moving; }

  /** Sends her somewhere; `going` tells how that is. False when a foot, her hips or her whole body are held or pinned, her hands are busy with a thing, or there is no room. */
  go(order: Order): boolean {
    if (!this.travels || this.travel!.stuck || this.rooted || SIDES.some(side => this.live?.hands.busy(side))) return false;
    this.leaveHands();
    this.travel!.go(order);
    return true;
  }
  /** Takes that back. She goes on to the closer place where she is safe. */
  halt(): void { this.travel?.halt(); }

  /** No program leads her any more, and nothing she was doing with her hands or feet goes on. Pins, a pose and what she carries stay. */
  letGo(): void {
    this.posing?.stop();
    for (const side of SIDES) this.live?.hands.interrupt(side);
    this.halt();
  }

  /** As `Posing.reach`, but nobody leads her hand somewhere while she walks. */
  reach(effector: Effector, target: Vector3 | null, options?: ReachOptions): boolean {
    if (target && this.travel?.busy && !this.stray) return false;
    return this.posing?.reach(effector, target, options) ?? false;
  }

  /** As `Posing.assume`. A saved pose stands on its own feet, so she has to stand too. */
  assume(pose: unknown, keepsPins = false): boolean {
    if (pose !== null && this.posture !== 'standing') return false;
    const taken = this.posing?.assume(pose, keepsPins) ?? false;
    if (taken) this.posed = parsePose(pose);
    return taken;
  }

  /** The pose that she holds instead of her motion, as JSON, or null. An arm that is busy with a thing is saved as she took the pose. */
  get pose(): SavedPose | null {
    const { posed } = this;
    if (!posed || SIDES.some(side => this.live?.hands.busy(side))) return posed;
    // Only pins change a pose for good. Without another one it is still the very pose she took.
    const now = this.posing!.saved();
    const same = now.pins.length === posed.pins.length && now.pins.every(({ effector, at, frame, turn }) => posed.pins.some(pin =>
      pin.effector === effector && pin.frame === frame && !pin.turn === !turn
      && Math.hypot(...pin.at.map((one, axis) => one * (frame ? 1 : now.height / posed.height) - at[axis]!)) < UNMOVED * now.height));
    return same ? posed : now;
  }

  /** How many touches there are: of the person, and of things in the room. */
  get contacts(): number { return Math.max(this.touches.length, this.live?.hands.touches.length ?? 0); }

  /** What holds her legs, so that she cannot go anywhere. */
  private get rooted(): boolean {
    return this.posed !== null || this.posing?.score != null || (this.posing?.held.some(({ effector, owner, frame }) => owner !== SEAT && (isFoot(effector) || effector === 'hips' || frame === 'world')) ?? false);
  }

  /** Programs let go of her before she moves away from what they made her reach for. */
  private leaveHands(): void {
    for (const { effector, owner } of this.posing?.held ?? []) if (owner && owner !== PERSON) this.posing!.reach(effector, null, { owner });
  }

  touched(ray: Ray): BodyRegion | null {
    return touchedRegion(ray, this.vrm, this.figure.crown - this.restingHead.y, [...this.accessories.spots, ...this.places?.spots ?? []]);
  }

  /** The finger that took hold of her, for every frame anew. Beside her body it may still lie on loose cloth or hair. */
  feel(ray: Ray | null): void {
    this.handOn = ray && this.touched(ray);
    this.hand = ray;
    this.hands.hold(ray && this.handOn === 'hand' ? this.body.handNear(ray) : null);
  }

  /** What the person touches right now, and how firmly where a room makes her solid. */
  get touches(): readonly Touch[] {
    if (!this.hand || !this.handOn) return [];
    const pressed = this.live?.hands.touches.filter(({ source }) => source === POINTER).map(({ intensity }) => intensity) ?? [];
    return [{ source: POINTER, region: this.handOn, intensity: pressed.length > 0 ? Math.max(...pressed) : PRESSED }];
  }

  /** Poses her for the next frame. `eye` is where the person watching looks from. */
  advance(seconds: number, eye: Vector3, still: boolean, stride?: Stride): void {
    const { between, jump } = this;
    this.clock += seconds * 1000;
    this.catchUp();
    this.owed += seconds;
    // A screen with the same rhythm shall not miss a step because of the last digit.
    const due = Math.max(0, Math.floor(this.owed / STEP + 1e-6));
    const late = Math.max(0, due - MOST_STEPS);
    if (late > 0) { this.dropped += late; this.skip(late * STEP); }
    const shown = seconds - late * STEP;
    this.owed -= due * STEP;
    if (jump) this.land(still);
    // What somebody asked to see shall be there at once, and nothing leads over to it.
    const fixed = (still || this.poses.layer !== undefined) && !this.moving;
    if (stride) {
      this.restore();
      // Feet on a walk belong to the floor of this very picture, so here alone the steps are as long as the picture.
      const steps = clamp(Math.round(shown / STEP), 1, MOST_STEPS);
      for (let step = 0; step < steps; step += 1) this.move(shown / steps, eye, still, stride);
      this.steps += due - late;
      between.keep(true);
      this.show(1);
    } else {
      const steps = Math.max(jump || !between.begun ? 1 : 0, due - late);
      if (steps > 0) this.restore();
      else if (fixed && seconds === 0) { this.restore(); this.move(0, eye, still); between.keep(true); }
      for (let step = 0; step < steps; step += 1) {
        this.move(STEP, eye, still);
        between.keep(fixed || (jump && step === 0));
        this.steps += 1;
        this.stepped?.();
      }
      // A step that came early is missing later, so that she keeps the time of the screen.
      if (steps > due - late) this.owed = Math.max(-STEP, this.owed - STEP);
      this.show(fixed ? 1 : Math.max(0, this.owed / STEP));
    }
    if (this.physics) {
      this.vrm.scene.updateMatrixWorld();
      this.physics.seat = this.bench;
      // Where a moment is held and no time passes, her cloth hangs as it did until somebody lets it fall anew.
      if (seconds > 0 || !still) this.physics.advance(shown, still, this.hand);
    }
  }

  /** Shows her somewhere between her last two steps, with all that she carries. */
  private show(share: number): void {
    this.between.show(share);
    this.stand(share);
    this.live?.show(share);
  }

  /** Back to where she was after her last step. */
  private restore(): void {
    this.between.restore();
    this.stand(1);
  }

  /** Stands her somewhere between her last two steps. */
  private stand(share: number): void {
    const { stood: { before, after }, rest, figure: { x, z, floor }, vrm: { scene } } = this;
    const at = this.stray ? HOME : { x: before.x + (after.x - before.x) * share, z: before.z + (after.z - before.z) * share, yaw: before.yaw + turnTo(before.yaw, after.yaw) * share };
    const turn = new Quaternion().setFromAxisAngle(UP, at.yaw);
    // In a room her soles are at 0, and she turns around the middle of her hips.
    this.travelled.set(at.x - x, -floor, at.z - z);
    if (!this.travels) this.travelled.set(0, 0, 0);
    scene.position.set(rest.place.x - x, rest.place.y, rest.place.z - z).applyQuaternion(turn).add(this.travelled);
    scene.position.x += x;
    scene.position.z += z;
    scene.quaternion.copy(turn).multiply(rest.turn);
  }

  /** She is suddenly somewhere else: nothing that hangs on her has flown there. */
  private land(still: boolean): void {
    this.jump = false;
    this.restore();
    this.lap?.reset();
    this.vrm.scene.updateMatrixWorld();
    this.vrm.springBoneManager?.reset();
    // A figure that keeps still forgets how her cloth hung, and lets it settle anew afterwards.
    if (!still) this.physics?.advance(0, true);
  }

  private move(dt: number, eye: Vector3, still: boolean, stride?: Stride): void {
    const { body, director, gaze, blink, flush, mouth, poise, hands, posing, legs } = this;
    const travel = this.travels ? this.travel : null;
    director.advance(dt, still);
    mouth.advance(dt);
    // In the reverse order of how they come on top of each other.
    this.single.restore();
    this.walk.restore();
    posing?.restore();
    this.stoop.restore();
    legs?.restore();
    this.upright.restore();
    const pose = this.poses.layer;
    body.pose(pose ? [pose] : director.layers);
    if (!pose) this.upright.pose();
    if (travel?.busy && this.rooted) travel.halt();
    const carriage = travel && legs ? travel.step(dt, legs.read()) : null;
    if (travel && legs && carriage) {
      legs.carry(dt, carriage);
      this.stood = { before: this.stood.after, after: travel.at };
      this.stand(1);
      this.keepSeat(carriage.seated === 1);
      if (!travel.busy) this.support = { at: travel.at, seat: travel.seatId };
    }
    // On a seat, on her way and in a pose her hips have something else to do.
    const stands = !pose && !this.posed && !this.stray && this.posture === 'standing';
    this.stoop.pose(dt, stands ? this.handling : null);
    posing?.begin(dt);
    if (stride && !still) this.walk.pose(stride);
    const moods = this.mask?.(director.moods.weights()) ?? director.moods.weights();
    if (!still && !pose) {
      poise.advance(dt, director.state, moods);
      body.breathe(poise.breath);
      hands.advance(dt, director.state, poise.haste);
      body.moveHands(hands);
      this.single.pose(dt);
    } else this.single.rest();
    flush.advance(dt, moods, director.face);
    const partner = body.lookTo(this.focus ?? eye);
    this.aim(dt, partner, still || Boolean(pose));
    if (still || pose) { gaze.rest(partner); blink.rest(); }
    else {
      if (gaze.advance(dt, this.focus ? 'partner' : director.gaze, director.state, partner)) blink.now();
      blink.advance(dt, flush.lids);
    }
    const { lean } = this;
    if (still || pose) lean.rest();
    else lean.advance(dt, this.hand && LEANS_FROM.includes(this.handOn) ? body.handOnHead(this.hand) : null);
    // Eyes stay on their mark while the head nods, shakes or leans around them.
    const gesture = pose ? { yaw: 0, pitch: 0 } : headTurn(director);
    gesture.yaw += lean.yaw;
    gesture.pitch += lean.pitch;
    const tilt = this.poses.selected === 'tilt' ? 13 : still || pose ? 0 : poise.tilt * (1 - lean.share) + lean.tilt;
    body.turnHead({ yaw: this.crane.yaw + gaze.head.yaw + gesture.yaw, pitch: this.crane.pitch + gaze.head.pitch + gesture.pitch }, tilt);
    const eyes = { yaw: gaze.eyes.yaw - gesture.yaw, pitch: gaze.eyes.pitch - gesture.pitch };
    body.turnEyes(eyes, this.headPlace().distanceTo(this.focus ?? eye));
    const smile = pose ? 1 : still ? 0 : poise.smile;
    const face = smile < 0.01 ? moods : new Map(moods).set(HINT.mood, (moods.get(HINT.mood) ?? 0) + smile * HINT.share);
    // The upper lid follows an eye that looks down.
    this.face.apply(face, mouth, Math.max(blink.value, flush.lids, clamp(eyes.pitch / 11, 0, 1) * 0.25));
    this.accessories.apply(moods, dt, still, director.state, director.wish);
    // Hair that fell over a shoulder while she bent down would stay on the balls of the file. It slides past them as she
    // rises, over her real surface.
    const seat = travel?.seatId ?? null;
    const sits = seat !== null && (travel!.posture === 'changing' || travel!.posture === 'seated') ? this.lap : null;
    for (const [joint, obstacles] of this.springs) {
      const around = director.recovering ? obstacles.filter(({ name }) => name === SURFACE) : obstacles;
      joint.colliderGroups = sits ? [...around, sits.group] : around;
    }
    posing?.solve(dt, stride !== undefined && !still);
    if (carriage && posing?.active && travel?.moving) legs!.plant(carriage, posing.held.flatMap(({ effector }) => effector === 'leftFoot' ? ['left'] : effector === 'rightFoot' ? ['right'] : []));
    // What the motion asks for goes to her own bones first, where her body can still object.
    const { humanoid } = this.vrm;
    humanoid.update();
    const { contact } = this.senses;
    if (contact) for (const side of SIDES) contact.working[side] = this.things?.busy(side) ?? false;
    contact?.advance(dt, still || pose ? null : hands);
    // What stands in the room has the last word on her arms.
    if (this.live && !this.stray) {
      this.live.press(this.hand);
      this.live.step();
    }
    if (sits) { this.vrm.scene.updateMatrixWorld(); sits.follow(this.room!, seat!); }
    this.bench = sits?.box(carriage?.seated ?? 0) ?? null;
    humanoid.autoUpdateHumanBones = false;
    this.vrm.update(dt);
    humanoid.autoUpdateHumanBones = true;
    this.lap?.lay(dt, sits !== null, this.physics !== null);
  }

  /** Takes off `partner` what her neck does to bring a place into view. */
  private aim(dt: number, partner: Look, still: boolean): void {
    const { focus, crane } = this;
    const part = (axis: keyof Look): number => {
      const far = focus ? Math.sign(partner[axis]) * Math.max(0, Math.abs(partner[axis]) - AIM[axis]) : 0;
      const most = AIM.neck[axis];
      crane[axis] = still ? 0 : approach(crane[axis], clamp(far, -most, most), dt, AIM.seconds);
      partner[axis] -= crane[axis];
      return Math.abs(far) - most;
    };
    this.sees = Math.max(part('yaw'), part('pitch')) < 1;
  }

  /** On a seat her hips stay where they are while somebody leads another part of her. */
  private keepSeat(seated: boolean): void {
    const { posing } = this;
    if (!posing?.active) return;
    const { held } = posing;
    const mine = held.find(({ owner }) => owner === SEAT);
    const needed = seated && held.some(({ effector }) => effector !== 'hips' && !isFoot(effector));
    if (needed && !mine) posing.reach('hips', posing.place('hips'), { owner: SEAT });
    else if (mine && !needed) posing.reach('hips', null, { owner: SEAT });
  }

  /** How much she blushes, 0 to 1. */
  get blush(): number { return this.flush.blush; }

  /** True while face, ears and tail are on their way from one expression to another. */
  get expressing(): boolean { return this.director.moods.moving || this.mouth.open > 0 || this.mouth.talking > 0.01 || this.accessories.moving || this.flush.moving; }

  /** How far she has carried her head from where it is when she stands upright at the same spot. */
  get headMoved(): Vector3 {
    this.vrm.scene.updateWorldMatrix(true, false);
    return this.headPlace().sub(this.vrm.scene.localToWorld(this.rest.head.clone()));
  }

  /** 1 for a figure of common size. */
  get size(): number { return (this.figure.eyes - this.figure.hips) / COMMON; }

  /** Where a part of her can be taken: on the forehead, and otherwise at the joint that is led, so that it stays under the finger. */
  handle(effector: Effector): Vector3 | null {
    const place = this.place(effector);
    if (!place || effector !== 'head') return place;
    const turn = this.vrm.humanoid.getNormalizedBoneNode('head')!.getWorldQuaternion(new Quaternion());
    return place.add(new Vector3(0, this.figure.eyes - this.restingHead.y + BROW * this.size, 0).applyQuaternion(turn));
  }

  /** Where the soles touch the ground, for the shadows under them. */
  feet(): Vector3[] {
    return (['left', 'right'] as const).flatMap((side) => {
      const ankle = this.place(`${side}Foot`);
      const toes = this.place(`${side}Toes`);
      return ankle ? [toes ? toes.lerp(ankle, 0.6) : ankle] : [];
    });
  }

  /** The fingertips of the hands she lifts, for a camera that wants to show them; null while she makes no gesture. */
  liftedHands(): Vector3[] | null {
    if (!this.poses.layer && !this.director.performing && !this.single.active) return null;
    return (['left', 'right'] as const).flatMap((side) => {
      const elbow = this.place(`${side}LowerArm`);
      const forearm = elbow && this.place(`${side}Hand`)?.sub(elbow);
      // An arm on its way up or down sweeps far out to the side; only a hand held up is meant to be seen.
      return forearm && forearm.y > forearm.length() * 0.6 ? [elbow.addScaledVector(forearm, 1.6)] : [];
    });
  }

  dispose(): void {
    this.feel(null);
    this.gone = true;
    this.room = null;
    this.leaveThings();
    this.physics?.dispose();
    this.body.dispose();
  }

  private headPlace(): Vector3 { return this.place('head') ?? new Vector3(0, this.figure.eyes, 0); }

  private place(bone: VRMHumanBoneName): Vector3 | null {
    return this.vrm.humanoid.getRawBoneNode(bone)?.getWorldPosition(new Vector3()) ?? null;
  }
}

const isFoot = (effector: Effector): boolean => effector === 'leftFoot' || effector === 'rightFoot';

function headTurn({ headGesture, headShare }: Director): { yaw: number; pitch: number } {
  if (!headGesture) return { yaw: 0, pitch: 0 };
  const { gesture, progress } = headGesture;
  // Two strokes, the second one smaller.
  if (gesture === 'nod') return { yaw: 0, pitch: headShare * 11 * (0.5 - 0.5 * Math.cos(4 * Math.PI * progress)) * (1 - 0.4 * progress) };
  return { yaw: headShare * 13 * Math.sin(4 * Math.PI * progress) * Math.sin(Math.PI * progress), pitch: 0 };
}

/** Measures the resting figure from the bounds in the file, without touching a single vertex. */
export function measure(scene: Object3D, vrm: VRM | null): Figure {
  scene.updateMatrixWorld(true);
  const bounds = new Box3();
  scene.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    if (!object.geometry.boundingBox) object.geometry.computeBoundingBox();
    const place = object.matrixWorld.clone();
    if (object instanceof SkinnedMesh) {
      // At rest every bone moves the skin by the same amount, so the first one speaks for all.
      const { bones: [bone], boneInverses: [inverse] } = object.skeleton;
      if (bone && inverse) place.multiplyMatrices(bone.matrixWorld, inverse).multiply(object.bindMatrix);
    }
    bounds.union((object.geometry.boundingBox ?? new Box3()).clone().applyMatrix4(place));
  });
  const size = bounds.getSize(new Vector3());
  if (bounds.isEmpty() || !size.toArray().every(Number.isFinite) || size.length() === 0) {
    throw new AvatarModelError('The model does not contain visible geometry with valid dimensions.');
  }
  const { x, z } = bounds.getCenter(new Vector3());
  const at = (name: VRMHumanBoneName): Vector3 | null => vrm?.humanoid.getRawBoneNode(name)?.getWorldPosition(new Vector3()) ?? null;
  const [hips, head, eye, left, right] = [at('hips'), at('head'), at('leftEye'), at('leftUpperArm'), at('rightUpperArm')];
  return {
    x: hips?.x ?? x,
    z: hips?.z ?? z,
    floor: bounds.min.y,
    knees: at('leftLowerLeg')?.y ?? bounds.min.y + size.y * 0.27,
    hips: hips?.y ?? bounds.min.y + size.y / 2,
    shoulders: left?.y ?? bounds.min.y + size.y * 0.8,
    eyes: eye?.y ?? (head ? head.y + size.y * 0.05 : bounds.min.y + size.y * 0.9),
    crown: bounds.max.y,
    halfWidth: left && right ? left.distanceTo(right) / 2 + size.y * 0.065 : Math.max(size.x, size.z) / 2,
  };
}
