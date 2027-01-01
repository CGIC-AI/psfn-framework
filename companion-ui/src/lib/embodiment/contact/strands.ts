import { Matrix4, Quaternion, SkinnedMesh, Vector3, type Object3D } from 'three';
import { VRMSpringBoneCollider, VRMSpringBoneColliderShape, type VRM, type VRMSpringBoneJoint } from '@pixiv/three-vrm';
import type { Region, Swinging } from './figure.js';
import { Probe, type Shell } from './shell.js';

/** Metres between her and a lock that lies on her, for a figure of common size. */
const GAP = 0.003;
/** Half the thickness of a strand that carries no mesh of its own. */
const USUAL = 0.012;
/** So many points speak for the mesh around one joint. */
const POINTS = 10;
/** A point close to the joint can hardly be moved by turning it. */
const SHORTEST = 0.3;
/** Cosine between two ways out that still lead to the same side of her. */
const SAME_SIDE = 0.3;
/** Hair falls over shoulders and chest. A forearm stays out of it: a lock would lie on one like on a shelf. */
const UNDER_HAIR: readonly Region[] = ['torso', 'leftUpperArm', 'rightUpperArm'];
/** What hangs from the waist meets the legs. */
const UNDER_SKIRT: readonly Region[] = ['leftLeg', 'rightLeg'];

/** `side` is where out was when the point was last outside, as her chest sees it. Deep inside her the nearest way out may be the wrong one. */
interface Point { readonly place: Vector3; readonly room: number; readonly side: Vector3 }

/** Her real surface, as one piece of a strand meets it with the mesh it carries. */
class SurfaceShape extends VRMSpringBoneColliderShape {
  private readonly probe = new Probe();
  /** Nothing of the mesh is further from the middle of the piece than this. */
  private readonly around: number;
  /** The last end that was free: a collider is asked several times for each picture. */
  private readonly free = new Vector3(Infinity, 0, 0);

  get type(): 'surface' { return 'surface'; }

  /** `tail` is where the piece ends and `points` are on its mesh, both as the bone sees them. */
  constructor(private readonly shell: Shell, private readonly bone: Object3D, private readonly tail: Vector3, private readonly points: readonly Point[], private readonly regions: readonly Region[], private readonly chest: Object3D) {
    super();
    const middle = tail.clone().multiplyScalar(0.5);
    this.around = Math.max(...points.map(({ place, room }) => place.distanceTo(middle) + room));
  }

  calculateCollision(_place: Matrix4, end: Vector3, _radius: number, target: Vector3): number {
    const { shell, regions, probe, bone: { matrixWorld }, points } = this;
    if (this.free.equals(end)) return 0;
    joint.setFromMatrixPosition(matrixWorld);
    if (shell.ask(spot.copy(joint).add(end).multiplyScalar(0.5), regions, probe) && probe.distance > this.around) { this.free.copy(end); return 0; }
    was.copy(this.tail).applyMatrix4(matrixWorld).sub(joint);
    now.copy(end).sub(joint);
    const length = now.length();
    turn.setFromUnitVectors(was.normalize(), now.normalize());
    const chest = this.chest.matrixWorld;
    let deep = 0;
    for (const { place, room, side } of points) {
      spot.copy(place).applyMatrix4(matrixWorld).sub(joint).applyQuaternion(turn);
      const share = Math.max(SHORTEST, spot.dot(now) / length);
      if (!shell.ask(spot.add(joint), regions, probe)) continue;
      // The end has further to go than a point in the middle.
      const way = (room - probe.distance) / share;
      if (probe.distance > 0) side.copy(probe.out).transformDirection(back.copy(chest).invert());
      if (way <= deep) continue;
      deep = way;
      target.copy(probe.out);
      if (probe.distance > 0 || side.lengthSq() === 0) continue;
      was.copy(side).transformDirection(chest);
      if (was.dot(target) < SAME_SIDE) target.copy(was);
    }
    if (deep === 0) this.free.copy(end);
    return -Math.min(deep, length);
  }
}
const [joint, was, now, spot, turn, back] = [new Vector3(), new Vector3(), new Vector3(), new Vector3(), new Quaternion(), new Matrix4()];

/** The colliders that stand for it among those of the file. */
export const SURFACE = 'her surface';

/** Gives every strand her real surface to lie on, besides the few balls that came with the file. She has to stand at rest. */
export function layStrands(vrm: VRM, shell: Shell, springs: Swinging, size: number): void {
  const head = vrm.humanoid.getRawBoneNode('head');
  const chest = vrm.humanoid.getRawBoneNode('chest') ?? vrm.humanoid.getRawBoneNode('spine') ?? vrm.scene;
  const joints = [...vrm.springBoneManager?.joints ?? []].filter(({ bone }) => springs.loose.has(bone));
  const meshes = meshesOf(vrm, joints);
  const probe = new Probe();
  for (const strand of joints) {
    const { bone, child } = strand;
    let ofHead = false;
    bone.traverseAncestors((ancestor) => { ofHead ||= ancestor === head; });
    const regions = ofHead ? UNDER_HAIR : UNDER_SKIRT;
    const tail = child ? child.position.clone() : bone.position.clone().normalize().multiplyScalar(0.07);
    const root = !bone.parent || !springs.loose.has(bone.parent);
    const own = spread((meshes.get(bone) ?? []).filter(place => place.dot(tail) > SHORTEST * tail.lengthSq()), POINTS);
    const thick = own.length > 0 ? GAP * size : USUAL * size;
    const points = (own.length > 0 ? own : [tail]).map((place): Point => {
      // Where a strand grows out of her it stays as close as it is at rest.
      const near = root && shell.ask(bone.localToWorld(spot.copy(place)), regions, probe) ? probe.distance : thick;
      return { place, room: Math.min(thick, near), side: new Vector3() };
    });
    const collider = new VRMSpringBoneCollider(new SurfaceShape(shell, bone, tail, points, regions, chest));
    // Several times, because a lock that was pushed out of her shoulder may have met her neck.
    strand.colliderGroups = [...strand.colliderGroups, { name: SURFACE, colliders: [collider, collider, collider] }];
  }
}

/** Where the mesh around each joint is, as its bone sees it. */
function meshesOf(vrm: VRM, joints: readonly VRMSpringBoneJoint[]): Map<Object3D, Vector3[]> {
  const places = new Map<Object3D, Vector3[]>(joints.map(({ bone }) => [bone, []]));
  vrm.scene.traverse((mesh) => {
    if (!(mesh instanceof SkinnedMesh)) return;
    const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
    // What hangs on the last bone of a strand is turned by the joint before it.
    const turned = mesh.skeleton.bones.map((bone) => {
      let at: Object3D | null = bone;
      while (at && !places.has(at)) at = at.parent;
      return at;
    });
    const mine = turned.map(bone => bone && places.get(bone));
    if (!position || !skinIndex || !skinWeight || !mine.some(list => list)) return;
    for (let vertex = 0; vertex < position.count; vertex += 1) {
      for (let lane = 0; lane < 4; lane += 1) {
        const bone = skinIndex.getComponent(vertex, lane);
        if (!mine[bone] || skinWeight.getComponent(vertex, lane) < 0.4) continue;
        mine[bone].push(mesh.applyBoneTransform(vertex, new Vector3().fromBufferAttribute(position, vertex)).applyMatrix4(mesh.matrixWorld).applyMatrix4(turned[bone]!.matrixWorld.clone().invert()));
        break;
      }
    }
  });
  return places;
}

/** A few of many points, as far apart from each other as can be. */
function spread(places: readonly Vector3[], count: number): Vector3[] {
  const chosen: Vector3[] = [];
  const far = places.map(place => place.lengthSq());
  while (chosen.length < Math.min(count, places.length)) {
    const next = places[far.reduce((best, distance, at) => (distance > far[best]! ? at : best), 0)]!;
    chosen.push(next);
    places.forEach((place, at) => { far[at] = Math.min(far[at]!, place.distanceToSquared(next)); });
  }
  return chosen;
}
