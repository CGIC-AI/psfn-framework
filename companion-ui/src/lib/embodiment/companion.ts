import { Box3, Mesh, Quaternion, SkinnedMesh, Vector3, type AnimationClip, type Object3D, type Ray } from 'three';
import type { VRM, VRMHumanBoneName, VRMSpringBoneColliderGroup, VRMSpringBoneJoint } from '@pixiv/three-vrm';
import { Accessories } from './accessories.js';
import type { EmbodimentActionPayload, EmbodimentGesture } from './protocol.js';
import { Between } from './between.js';
import { Blink } from './blink.js';
import { COMMON, Contact } from './contact/contact.js';
import { SURFACE } from './contact/strands.js';
import { Flush, markCheeks } from './cheeks.js';
import { Walk, type Stride } from './walk.js';
import { Body, standingClip } from './body.js';
import { Director, type GestureState, type MotionInfo, type Reaction, type TurnState } from './director.js';
import { clamp } from './ease.js';
import { FaceRig, parseLidPlan, type LidPlan } from './face-rig.js';
import type { Figure } from './framing.js';
import { Gaze } from './gaze.js';
import { Hands } from './hands.js';
import { Lean } from './lean.js';
import { loadMotion, type LoadedModel } from './load-model.js';
import { AvatarModelError } from './model-file.js';
import { Mouth } from './mouth.js';
import { PhotoPoses } from './photo-poses.js';
import type { Physics } from './physics/physics.js';
import { Poise } from './poise.js';
import { Posing } from './reach/posing.js';
import type { Effector } from './reach/solver.js';
import { touchedRegion, type BodyRegion } from './touch.js';

const STANDING = 'standing';
/** The smile that comes and goes by itself: whose it is, and how strong at most. */
const HINT = { mood: 'approval', share: 0.3 } as const;

/** She lives in steps of this length, in seconds, on every screen. */
const STEP = 1 / 60;
/** What a slow device has to make up for at most in one picture; the clock skips the rest. */
const MOST_STEPS = 6;

/** Milliseconds without a picture after which nobody is drawing her. */
const UNSEEN = 500;

/** From her eyes up to where her head is taken, so that her face stays free, in metres for a figure of common size. */
const BROW = 0.07;

/** Where a hand makes her lean into it. */
const LEANS_FROM: readonly (BodyRegion | null)[] = ['head', 'forehead', 'nose', 'cheek', 'lips', 'chin', 'ear'];

export interface CompanionOptions {
  /** What each material is, by its name. */
  readonly roles?: Readonly<Record<string, string>>;
  /** Simulates cloth and soft tissue instead of letting them follow the bones. */
  readonly physics?: boolean;
  /** Keeps her hands, arms and hair out of her body. Off only to see what the motions alone would do. */
  readonly contact?: boolean;
  /** Where her small habits get their chance from, 0 to 1. The same numbers make the same life. */
  readonly random?: () => number;
}

/** A VRM animation and what it is for. */
export interface StageMotion extends Omit<MotionInfo, 'duration'> {
  readonly data: ArrayBuffer;
}

/** One companion on the stage: what she is asked to do, says and looks at, as a pose for every frame. */
export class Companion {
  readonly poses: PhotoPoses;
  readonly mouth = new Mouth();
  /** Takes her by hands, feet, hips and head, and holds poses; null for a figure without all of her limbs. */
  readonly posing: Posing | null;
  /** The ray through the finger that lies on her right now, in the room she stands in; null while there is none. */
  hand: Ray | null = null;
  private handOn: BodyRegion | null = null;
  private readonly lean = new Lean();
  private readonly director: Director;
  private readonly gaze: Gaze;
  private readonly blink: Blink;
  private readonly flush = new Flush();
  private readonly poise: Poise;
  private readonly hands: Hands;
  private readonly face: FaceRig;
  private readonly body: Body;
  private readonly walk: Walk;
  private readonly restingHead: Vector3;
  /** Hair and cloth, and what they normally cannot pass. */
  private readonly springs: readonly (readonly [joint: VRMSpringBoneJoint, obstacles: VRMSpringBoneColliderGroup[]])[];
  /** The time she has reached, in milliseconds since 1970. */
  private clock = Date.now();
  private readonly between: Between;
  /** Steps that she has taken so far. Her body moves with no other clock. */
  steps = 0;
  /** Seconds that have passed since her last step. */
  private owed = 0;

  private constructor(private readonly vrm: VRM, private readonly accessories: Accessories, readonly figure: Figure, private readonly contact: Contact | null, readonly physics: Physics | null, lids: LidPlan, random: () => number) {
    this.director = new Director(random);
    this.gaze = new Gaze(random);
    this.blink = new Blink(random);
    this.poise = new Poise(random);
    this.hands = new Hands(random);
    this.between = new Between(vrm.scene, vrm.humanoid.normalizedHumanBonesRoot);
    this.restingHead = this.headPlace();
    this.springs = [...vrm.springBoneManager?.joints ?? []].map(joint => [joint, joint.colliderGroups]);
    this.walk = new Walk(vrm);
    this.body = new Body(vrm, this.figure);
    this.posing = Posing.of(vrm, this.figure);
    this.face = new FaceRig(vrm, lids);
    markCheeks(vrm);
    const standing = standingClip(vrm);
    const rest = { id: STANDING, kind: 'idle', loop: true, duration: standing.duration } as const;
    const cheer = { ...rest, id: '@photo-cheer' };
    this.poses = new PhotoPoses(rest, cheer);
    this.add(rest, standing);
    this.body.addClip(cheer.id, standingClip(vrm, true));
  }

  static async from({ gltf }: LoadedModel, vrm: VRM, { roles = {}, physics = false, contact: feels = true, random = Math.random }: CompanionOptions = {}): Promise<Companion> {
    const accessories = await Accessories.read(gltf, vrm, random);
    const figure = measure(vrm.scene, vrm);
    const size = (figure.eyes - figure.hips) / COMMON;
    const contact = feels ? await Contact.of(vrm, roles, size).catch((error: unknown) => {
      console.error('She cannot feel her own body; her hands follow the motions alone.', error);
      return null;
    }) : null;
    const simulated = physics ? await import('./physics/physics.js').then(({ Physics }) => Physics.from(gltf, vrm, roles, size)).catch((error: unknown) => {
      // She is worth showing without it.
      console.error('The physics could not be started; everything follows the bones.', error);
      return null;
    }) : null;
    // Simulated flesh gives way further than springs do.
    if (simulated && contact) contact.softness = 0.024;
    return new Companion(vrm, accessories, figure, contact, simulated, parseLidPlan(gltf.parser.json.extras), random);
  }

  /** Learns motions one after the other; she can use each of them as soon as it is read. */
  async learn(motions: readonly StageMotion[], signal: AbortSignal): Promise<void> {
    for (const { data, ...motion } of motions) {
      this.add(motion, await loadMotion(data, this.vrm, signal));
      if (motion.kind === 'idle') this.director.dropMotion(STANDING);
    }
  }

  private add(motion: Omit<MotionInfo, 'duration'>, clip: AnimationClip): void {
    this.body.addClip(motion.id, clip);
    const info = { ...motion, duration: clip.duration };
    this.director.addMotion(info);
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

  /** The gestures she knows. */
  get gestures(): readonly EmbodimentGesture[] { return this.director.gestures; }

  /** How her newest gesture is going. */
  get gesture(): GestureState {
    if (Date.now() - this.clock > UNSEEN) this.catchUp();
    return this.director.gesture;
  }

  dropGesture(): void { this.director.dropGesture(); }

  /** What she does goes on by the clock, also while nobody draws her and where a picture takes long. */
  private catchUp(): void {
    const missed = Date.now() - this.clock;
    // Her time runs a little ahead between two pictures. More than that is a clock that was set back.
    if (missed > 0 || missed < -1_000) this.clock += missed;
    if (missed > 0) this.director.skip(missed / 1000);
  }

  touched(ray: Ray): BodyRegion | null {
    return touchedRegion(ray, this.vrm, this.figure.crown - this.restingHead.y, this.accessories.spots);
  }

  /** The finger that took hold of her, for every frame anew. Beside her body it may still lie on loose cloth or hair. */
  feel(ray: Ray | null): void {
    this.handOn = ray && this.touched(ray);
    this.hand = ray;
    this.hands.hold(ray && this.handOn === 'hand' ? this.body.handNear(ray) : null);
  }

  /** Poses her for the next frame. `eye` is where the person watching looks from. */
  advance(seconds: number, eye: Vector3, still: boolean, stride?: Stride): void {
    const shown = Math.min(seconds, STEP * MOST_STEPS);
    this.clock += shown * 1000;
    this.catchUp();
    const { between } = this;
    // A pose somebody asked for shall be there at once, and feet on a walk belong to the floor of this very picture.
    if (still || this.poses.layer || stride) {
      between.restore();
      const steps = clamp(Math.round(shown / STEP), 1, MOST_STEPS);
      for (let step = 0; step < steps; step += 1) this.move(shown / steps, eye, still, stride);
      between.keep(true);
      this.owed = 0;
    } else {
      this.owed += shown;
      // A screen with the same rhythm shall not miss a step because of the last digit.
      const steps = Math.max(between.begun ? 0 : 1, Math.floor(this.owed / STEP + 1e-6));
      if (steps > 0) between.restore();
      for (let step = 0; step < steps; step += 1) { this.move(STEP, eye, still); between.keep(); }
      this.owed = Math.max(0, this.owed - steps * STEP);
      between.show(this.owed / STEP);
    }
    if (this.physics) {
      this.vrm.scene.updateMatrixWorld();
      this.physics.advance(shown, still, this.hand);
    }
  }

  private move(dt: number, eye: Vector3, still: boolean, stride?: Stride): void {
    const { body, director, gaze, blink, flush, mouth, poise, hands, posing } = this;
    this.steps += 1;
    director.advance(dt, still);
    mouth.advance(dt);
    this.walk.restore();
    posing?.restore();
    const pose = this.poses.layer;
    body.pose(pose ? [pose] : director.layers);
    posing?.begin(dt);
    if (stride && !still) this.walk.pose(stride);
    const moods = director.moods.weights();
    if (!still && !pose) {
      poise.advance(dt, director.state, moods);
      body.breathe(poise.breath);
      hands.advance(dt, director.state, poise.haste);
      body.moveHands(hands);
    }
    flush.advance(dt, moods, director.face);
    const partner = body.lookTo(eye);
    if (still || pose) { gaze.rest(partner); blink.rest(); }
    else {
      if (gaze.advance(dt, director.gaze, director.state, partner)) blink.now();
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
    body.turnHead({ yaw: gaze.head.yaw + gesture.yaw, pitch: gaze.head.pitch + gesture.pitch }, tilt);
    const eyes = { yaw: gaze.eyes.yaw - gesture.yaw, pitch: gaze.eyes.pitch - gesture.pitch };
    body.turnEyes(eyes, this.headPlace().distanceTo(eye));
    const smile = pose ? 1 : still ? 0 : poise.smile;
    const face = smile < 0.01 ? moods : new Map(moods).set(HINT.mood, (moods.get(HINT.mood) ?? 0) + smile * HINT.share);
    // The upper lid follows an eye that looks down.
    this.face.apply(face, mouth, Math.max(blink.value, flush.lids, clamp(eyes.pitch / 11, 0, 1) * 0.25));
    this.accessories.apply(moods, dt, still, director.state, director.wish);
    // Hair that fell over a shoulder while she bent down would stay on the balls of the file. It slides past them as she
    // rises, over her real surface.
    for (const [joint, obstacles] of this.springs) joint.colliderGroups = director.recovering ? obstacles.filter(({ name }) => name === SURFACE) : obstacles;
    posing?.solve(dt, stride !== undefined && !still);
    // What the motion asks for goes to her own bones first, where her body can still object.
    const { humanoid } = this.vrm;
    humanoid.update();
    this.contact?.advance(dt, still || pose ? null : hands);
    humanoid.autoUpdateHumanBones = false;
    this.vrm.update(dt);
    humanoid.autoUpdateHumanBones = true;
  }

  /** How much she blushes, 0 to 1. */
  get blush(): number { return this.flush.blush; }

  /** True while face, ears and tail are on their way from one expression to another. */
  get expressing(): boolean { return this.director.moods.moving || this.mouth.open > 0 || this.accessories.moving || this.flush.moving; }

  /** How far she has carried her head from where it is when she stands upright. */
  get headMoved(): Vector3 { return this.headPlace().sub(this.restingHead); }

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
    if (!this.poses.layer && !this.director.performing) return null;
    return (['left', 'right'] as const).flatMap((side) => {
      const elbow = this.place(`${side}LowerArm`);
      const forearm = elbow && this.place(`${side}Hand`)?.sub(elbow);
      // An arm on its way up or down sweeps far out to the side; only a hand held up is meant to be seen.
      return forearm && forearm.y > forearm.length() * 0.6 ? [elbow.addScaledVector(forearm, 1.6)] : [];
    });
  }

  dispose(): void {
    this.feel(null);
    this.physics?.dispose();
    this.body.dispose();
  }

  private headPlace(): Vector3 { return this.place('head') ?? new Vector3(0, this.figure.eyes, 0); }

  private place(bone: VRMHumanBoneName): Vector3 | null {
    return this.vrm.humanoid.getRawBoneNode(bone)?.getWorldPosition(new Vector3()) ?? null;
  }
}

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
