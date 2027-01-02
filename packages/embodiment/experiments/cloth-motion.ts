import { Quaternion, Vector3, type SkinnedMesh } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { Physics, type Engine } from '../../../companion-ui/src/lib/embodiment/physics/physics.js';
import type { FigureShape, Seat } from '../../../companion-ui/src/lib/embodiment/physics/solver.js';
import type { FromWorker, ToWorker } from '../../../companion-ui/src/lib/embodiment/physics/worker.js';
import { Lap } from '../../../companion-ui/src/lib/embodiment/world/lap.js';
import { Room } from '../../../companion-ui/src/lib/embodiment/world/room.js';
import { STUDIO } from '../../../companion-ui/src/lib/embodiment/world/studio.js';
import { chance } from './measure.js';
import { meshOf, openFigure } from './figure.js';

export const STEP = 1 / 60;
/** When each part of the motion begins, in seconds. The last one only waits: what swings needs about six seconds to come to rest. */
export const PARTS = { stand: 0, walk: 1, turn: 5, wait: 7, sit: 8, seated: 9, rise: 11, rest: 12, end: 20 } as const;
export const STEPS = PARTS.end / STEP;
/** Her skin is looked at only so often: it is there to check the rods, which are only a likeness of it. */
export const LOOK = 6;
/** Her hips come down this much, and are then this far above a bench of this width and depth, whose middle is so far behind her. */
const SEAT = { down: 0.3, below: 0.115, width: 1.2, depth: 0.45, behind: 0.3 } as const;
/** How thick her thighs are below the bone, in metres. */
const FLESH = 0.055;

const part = (time: number, from: number, to: number): number => { const share = Math.min(1, Math.max(0, (time - from) / (to - from))); return share * share * (3 - 2 * share); };
const around = (x: number, y: number, z: number): Quaternion => new Quaternion().setFromAxisAngle(new Vector3(x, y, z).normalize(), Math.hypot(x, y, z));

/** Puts her where she is at this time: she walks four metres, spins one and a half times around, and sits down and gets up again. */
export function pose(vrm: VRM, time: number, seed: number): void {
  const random = chance(seed);
  const phases = [random(), random(), random()].map(value => value * Math.PI * 2);
  const walking = part(time, PARTS.walk, PARTS.walk + 0.5) * (1 - part(time, PARTS.turn - 0.5, PARTS.turn));
  const sits = part(time, PARTS.sit, PARTS.seated) * (1 - part(time, PARTS.rise, PARTS.rest));
  const alive = time > PARTS.rest ? 1 - part(time, PARTS.rest, PARTS.rest + 0.5) : 1;
  const stride = (time - PARTS.walk) * Math.PI * 2 * 0.95;
  const turn = (name: VRMHumanBoneName, turned: Quaternion): void => { vrm.humanoid.getNormalizedBoneNode(name)?.quaternion.copy(turned); };
  const swing = Math.sin(stride) * 0.45 * walking;
  const knee = (ahead: number): number => Math.max(0, Math.cos(stride + ahead)) * 0.9 * walking;
  // In the normalized pose a leg swings to the front with a turn against x.
  turn('leftUpperLeg', around(-swing - sits * 1.45, 0, sits * 0.08));
  turn('rightUpperLeg', around(swing - sits * 1.45, 0, -sits * 0.08));
  turn('leftLowerLeg', around(knee(0) + sits * 1.45, 0, 0));
  turn('rightLowerLeg', around(knee(Math.PI) + sits * 1.45, 0, 0));
  turn('spine', around(0.03 * Math.sin(time * 1.3 + phases[0]!) * alive, Math.sin(stride) * 0.12 * walking, 0.03 * Math.sin(time * 1.1 + phases[1]!) * alive));
  const hips = vrm.humanoid.getNormalizedBoneNode('hips')!;
  const height = vrm.humanoid.normalizedRestPose.hips!.position![1];
  hips.position.set(0.02 * Math.sin(time * 0.9 + phases[2]!) * alive, height - Math.abs(Math.sin(stride)) * 0.03 * walking - sits * SEAT.down, -sits * 0.22);
  hips.quaternion.copy(around(0, 0, Math.sin(stride) * 0.05 * walking));
  vrm.scene.position.set(0, 0, part(time, PARTS.walk, PARTS.turn) * 4);
  vrm.scene.rotation.y = part(time, PARTS.turn, PARTS.wait) * Math.PI * 3;
  vrm.humanoid.update();
  vrm.scene.updateMatrixWorld(true);
}

/** Her lap and a bench behind the place where she ends up, which she feels from when she begins to sit down until she is up again. */
export class Bench {
  readonly lap: Lap;
  private readonly room: Room;
  /** She has to stand at rest. */
  constructor(vrm: VRM) {
    vrm.scene.updateMatrixWorld(true);
    this.lap = new Lap(vrm, FLESH);
    const height = vrm.humanoid.normalizedRestPose.hips!.position![1] - SEAT.down - SEAT.below;
    const objects = STUDIO.objects.filter(({ id }) => id === 'bench').map(object => ({ ...object, size: [SEAT.width, height, SEAT.depth] as const, world: { ...object.world, p: [0, height / 2, 4 + SEAT.behind] as const } }));
    this.room = new Room({ ...STUDIO, objects });
  }

  sits(time: number): boolean { return time >= PARTS.sit && time < PARTS.rest; }

  /** Lets her skirt fall onto it, and says where it is for cloth. */
  follow(time: number, lays: boolean): Seat | null {
    const sits = this.sits(time);
    if (sits) this.lap.follow(this.room, 'benchSeat');
    if (lays) this.lap.lay(STEP, sits, true);
    return sits ? this.lap.box(part(time, PARTS.sit, PARTS.seated) * (1 - part(time, PARTS.rise, PARTS.rest))) : null;
  }
}

/** Everything that the solvers get, step by step, and what her skin does meanwhile. */
export interface Recording {
  readonly figure: FigureShape;
  /** Number of the skirt among the meshes of the figure, and how many rods her body has. */
  readonly skirt: number;
  readonly body: number;
  readonly bones: readonly Float32Array<ArrayBuffer>[];
  readonly rods: readonly Float32Array<ArrayBuffer>[];
  /** What she sits on, while she feels it. */
  readonly seats: readonly (Seat | null)[];
  readonly skin: readonly { readonly places: Float32Array; readonly ways: Float32Array }[];
}

/** Takes what the engine hands to its solver and writes it down instead. */
class Recorder implements Engine {
  onmessage: Engine['onmessage'] = null;
  onerror: Engine['onerror'] = null;
  figure: FigureShape | null = null;
  readonly bones: Float32Array<ArrayBuffer>[] = [];
  readonly rods: Float32Array<ArrayBuffer>[] = [];
  terminate(): void { /* There is nothing to end. */ }
  postMessage(message: ToWorker): void {
    if (message.kind === 'build') {
      this.figure = message.figure;
      this.answer({ kind: 'built', parts: [], points: 0 });
      return;
    }
    this.bones.push(message.bones.slice());
    this.rods.push(message.capsules.slice());
    this.answer({ ...message, kind: 'stepped', moved: 0, milliseconds: 0 });
  }
  private answer(data: FromWorker): void { this.onmessage?.({ data } as MessageEvent<FromWorker>); }
}

/** Lets the engine itself say what her cloth is made of and where her limbs are. */
export async function record(file: Uint8Array, roles: Readonly<Record<string, string>>, seed: number): Promise<Recording> {
  const { gltf, vrm } = await openFigure(file);
  const recorder = new Recorder();
  const physics = await Physics.from(gltf, vrm, roles, 1, () => recorder);
  if (!physics || !recorder.figure) throw new Error('Nothing about the sample swings.');
  const tights = meshOf(vrm, 'Tights');
  const skin: { places: Float32Array; ways: Float32Array }[] = [];
  const bench = new Bench(vrm);
  const seats: (Seat | null)[] = [];
  for (let step = 0; step < STEPS; step += 1) {
    pose(vrm, step * STEP, seed);
    physics.seat = bench.follow(step * STEP, true);
    seats.push(physics.seat);
    vrm.scene.updateMatrixWorld(true);
    physics.advance(STEP, false);
    if (step % LOOK === 0) skin.push(skinned(tights));
  }
  const cloth = recorder.figure.meshes.findIndex(mesh => mesh.cloth);
  return { figure: { ...recorder.figure, breeze: [0, 0, 0] }, skirt: cloth, body: recorder.rods[0]!.length / 8, bones: recorder.bones, rods: recorder.rods, seats, skin };
}

/** Where the corners of a mesh are and how it looks there. */
export function skinned(mesh: SkinnedMesh): { places: Float32Array; ways: Float32Array } {
  const { position, normal } = mesh.geometry.attributes;
  const [places, ways] = [new Float32Array(position!.count * 3), new Float32Array(position!.count * 3)];
  const [place, end] = [new Vector3(), new Vector3()];
  for (let at = 0; at < position!.count; at += 1) {
    place.fromBufferAttribute(position!, at);
    end.fromBufferAttribute(normal!, at).multiplyScalar(0.001).add(place);
    mesh.applyBoneTransform(at, place).applyMatrix4(mesh.matrixWorld).toArray(places, at * 3);
    mesh.applyBoneTransform(at, end).applyMatrix4(mesh.matrixWorld).sub(place).normalize().toArray(ways, at * 3);
  }
  return { places, ways };
}
