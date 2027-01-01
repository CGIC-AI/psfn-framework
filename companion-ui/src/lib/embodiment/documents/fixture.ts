import { POSE_SCHEMA, type SavedPose } from '../reach/saved-pose.js';
import { STUDIO } from '../world/studio.js';
import { CLIP_SCHEMA, type Clip } from './clip.js';
import { firstSnapshot } from './snapshot.js';
import type { World } from './world.js';

/** A right arm that is raised by this angle, and a left foot that stays where it is. */
export const armPose = (angle: number, more: Partial<SavedPose> = {}): SavedPose => ({
  schema: POSE_SCHEMA, height: 0.9, hips: [0, 0, 0], bones: { rightUpperArm: [0, 0, Math.sin(angle / 2), Math.cos(angle / 2)] },
  pins: [{ effector: 'leftFoot', at: [0.1, 0.08, 0], turn: [0, 0, 0, 1] }], ...more,
});

export const GREETING: Clip = {
  schema: CLIP_SCHEMA, id: 'greeting', duration: 120,
  keys: [
    { tick: 0, pose: 'low', focus: 'viewer', expressions: [{ id: 'joy', weight: 0.2 }] },
    { tick: 60, pose: 'high', focus: 'cupGrip', expressions: [{ id: 'joy', weight: 1 }, { id: 'surprise', weight: 0.5 }] },
    { tick: 90, pose: 'low', expressions: [] },
  ],
};

/** For tests: she sits on the bench of the studio, the cup stands elsewhere on the desk, and she does something until `until`. */
export function sampleWorld(model: { readonly bytes: number; readonly sha256: string }, until = 1_000_000): World {
  return {
    snapshot: {
      ...firstSnapshot('sample', STUDIO), posture: 'seated', seat: 'benchSeat', pose: 'low', garments: ['jacket'], shape: { sleeves: 0.5 },
      props: [{ id: 'cup', world: { p: [1.54, 0.81, -0.12], q: [0, 0, 0, 1] } }], activity: { clip: 'greeting', until },
    },
    avatar: { id: 'sample', version: 1, model: 'figure.vrm', rigId: 'sampleRig', license: 'AGPL-3.0-only', files: [{ path: 'figure.vrm', sha256: model.sha256 }] },
    scene: STUDIO,
    poses: new Map([['low', armPose(0)], ['high', armPose(2)]]),
    clips: [GREETING],
    files: [{ ownerKind: 'avatar', ownerId: 'sample', path: 'figure.vrm', ...model, mayShare: true }],
  };
}
