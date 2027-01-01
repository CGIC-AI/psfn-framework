import { ball, block, limb, melt, skinOf, union } from './field.mjs';
import { FINGERS, handShares } from './skeleton.mjs';
import { dress, joined, mirrored } from './part.mjs';
import { clamp, mix, smoothstep } from './math.mjs';

const fingers = FINGERS.map(({ points, radii: [from, to] }) => {
  const thick = [0, 0.4, 0.72, 1].map(at => from + (to - from) * at);
  return union(0.002, ...[0, 1, 2].map(at => limb(points[at], points[at + 1], thick[at], thick[at + 1])));
});
/** Where each finger grows out of the palm: the piece between the wrist and its knuckle. */
const roots = FINGERS.map(({ points, radii }, at) => limb(at === 0 ? [0.524, 1.143, 0.004] : mix([0.53, 1.145, -0.008], points[0], 0.45), points[0], at === 0 ? 0.0125 : 0.0115, radii[0] * 1.02));
const palm = union(0.016,
  block([0.556, 1.145, -0.0085], [0.03, 0.0115, 0.0285], 0.0112),
  limb([0.47, 1.145, -0.008], [0.535, 1.145, -0.008], 0.0185, 0.0165, 1),
  ball([0.548, 1.139, 0.009], [0.02, 0.011, 0.013]), ...roots.slice(1), roots[0]);
/** Fingers melt into the palm but never into each other. */
const hand = (x, y, z) => {
  const base = palm(x, y, z);
  return Math.min(...fingers.map(finger => melt(finger(x, y, z), base, 0.008)));
};

function weigh(place) {
  let nearest = 0;
  const distances = fingers.map(finger => finger(...place));
  distances.forEach((far, at) => { if (far < distances[nearest]) nearest = at; });
  const { points } = FINGERS[nearest];
  const beyond = nearest === 0 ? clamp(1 - distances[0] / 0.01) : smoothstep(points[0][0] - 0.014, points[0][0] + 0.004, place[0]);
  return handShares(place, 'left', 1, nearest, beyond * clamp(1.6 - distances[nearest] / 0.006));
}

/** Both hands, from inside the cuffs to the tips of the fingers. `tone` colours a place on the skin. */
export function makeHands(tone, detail = 1) {
  const left = dress(skinOf(hand, [0.476, 1.11, -0.056], [0.676, 1.172, 0.084], 0.0035 * detail), { weights: weigh, colors: tone });
  return joined(left, mirrored(left));
}
