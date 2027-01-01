import { Mesh, Quaternion, Vector3, type Object3D } from 'three';

interface Joint {
  readonly object: Object3D;
  readonly before: { readonly turn: Quaternion; readonly place: Vector3 };
  readonly after: { readonly turn: Quaternion; readonly place: Vector3 };
  /** Most of her stands still from one step to the next. */
  moves: boolean;
}
/** How far each shape of a face is in use. A mesh can get more shapes, and another list with them, at any time. */
interface Face { readonly mesh: Mesh; before: number[]; after: number[]; moves: boolean }

/**
 * The pictures between two moments of her life. She lives in even steps, whatever the screen does; a picture shows a
 * mixture of the last two of them, and the next step goes on from where she really was.
 */
export class Between {
  private readonly joints: Joint[] = [];
  private readonly faces: Face[] = [];
  private empty = true;

  /** Everything below `root` that can move, without what hangs on `unseen`. Where the root itself stands is not hers to say. */
  constructor(root: Object3D, unseen: Object3D) {
    const visit = (object: Object3D): void => {
      if (object === unseen) return;
      if (object instanceof Mesh) this.faces.push({ mesh: object, before: [], after: [], moves: false });
      if (object !== root) {
        const now = (): Joint['after'] => ({ turn: object.quaternion.clone(), place: object.position.clone() });
        this.joints.push({ object, before: now(), after: now(), moves: false });
      }
      object.children.forEach(visit);
    };
    visit(root);
  }

  /** False until she has taken her first step. */
  get begun(): boolean { return !this.empty; }

  /** Takes her back to her last step, before the next one. */
  restore(): void { if (!this.empty) this.show(1); }

  /** Keeps the step she has just taken. `jump` forgets the one before it, so that nothing leads over from there. */
  keep(jump = false): void {
    for (const joint of this.joints) {
      const { object, before, after } = joint;
      joint.moves = !object.quaternion.equals(after.turn) || !object.position.equals(after.place);
      before.turn.copy(after.turn);
      before.place.copy(after.place);
      after.turn.copy(object.quaternion);
      after.place.copy(object.position);
    }
    for (const face of this.faces) {
      const { mesh: { morphTargetInfluences: live }, before, after } = face;
      if (!live) continue;
      [face.before, face.after] = [after, before];
      face.moves = false;
      for (let at = 0; at < live.length; at += 1) {
        before[at] = live[at]!;
        face.moves ||= before[at] !== after[at];
      }
    }
    if (!jump && !this.empty) return;
    this.empty = false;
    this.keep();
  }

  /** `share` is how far the picture lies between the last two steps, 0 to 1. */
  show(share: number): void {
    for (const { object, before, after, moves } of this.joints) {
      if (!moves) continue;
      object.position.lerpVectors(before.place, after.place, share);
      // So small a turn needs no even pace.
      const { x, y, z, w } = before.turn;
      const { turn } = after;
      const near = x * turn.x + y * turn.y + z * turn.z + w * turn.w < 0 ? -1 : 1;
      const [first, last] = [1 - share, share * near];
      object.quaternion.set(x * first + turn.x * last, y * first + turn.y * last, z * first + turn.z * last, w * first + turn.w * last).normalize();
    }
    for (const { mesh: { morphTargetInfluences: live }, before, after, moves } of this.faces) {
      if (!live || !moves) continue;
      for (let at = 0; at < live.length; at += 1) {
        const last = after[at] ?? live[at]!;
        const first = before[at] ?? last;
        live[at] = first + (last - first) * share;
      }
    }
  }
}
