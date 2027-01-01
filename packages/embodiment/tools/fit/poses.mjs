/** The poses in which clothes are checked, told like the motions of the sample figure: feet and hands are goals. */
import { solve, STAND } from '../../sample/figure/pose.mjs';

const both = (name, value) => ({ [`left${name}`]: value, [`right${name}`]: value });
const POSES = {
  stand: {},
  squat: {
    hips: [0, -0.33, -0.13], turn: [24, 0, 0], spine: [8, 0, 0], head: [-24, 0, 0],
    leftFoot: [0.03, 0, 0], rightFoot: [-0.03, 0, 0], leftToe: [16, 0], rightToe: [-16, 0],
    ...both('Hand', [0.0, -0.06, 0.33]), ...both('Point', [0, 0, 1]), ...both('Palm', [0, -1, 0]), ...both('Elbow', [1, -0.5, 0]),
  },
  crossed: {
    leftHand: [-0.16, -0.14, 0.17], rightHand: [-0.15, -0.185, 0.14], ...both('Elbow', [0.9, -0.7, 0.1]),
    leftPoint: [-1, 0.15, 0], rightPoint: [-1, 0.1, 0], ...both('Palm', [0, -0.2, -1]), ...both('Shoulder', [0, 8]),
  },
  overhead: { ...both('Hand', [0.03, 0.375, 0.04]), ...both('Shoulder', [22, 0]), ...both('Elbow', [1, 0, 0.3]), ...both('Point', [0, 1, 0]), ...both('Palm', [-0.3, 0, 1]), head: [-14, 0, 0] },
  twist: { turn: [0, 12, 0], spine: [0, 16, 0], chest: [0, 16, 0], upperChest: [0, 14, 0], neck: [0, 8, 0], head: [0, 8, 0] },
};
export const POSE_NAMES = Object.keys(POSES);

/** Rotations of her normalized bones, and the place of her hips. */
export function poseOf(name) {
  const { turns, hips } = solve({ ...STAND, ...POSES[name] });
  return { turns: Object.fromEntries(turns), hips };
}
