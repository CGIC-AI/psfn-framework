/**
 * The sliders of her build: where a place goes when one of them is at 1; at -1 it goes the other way. They are functions of
 * the place alone, so whatever lies over something else still does so afterwards. No joint moves, and they end before neck,
 * wrists and boots.
 */
import { clamp, lerp, mix, scale, smoothstep } from './math.mjs';

/** How much wider trunk and limbs become, as a share of their width. */
const WIDER = 0.11;

function trunk([x, y, z]) {
  return scale([x, 0, z + 0.004], WIDER * (1 - smoothstep(1.1, 1.17, y)));
}
function arm([x, y, z]) {
  return scale([0, y - 1.1425, z + 0.008], WIDER * (1 - smoothstep(0.42, 0.47, Math.abs(x))));
}
function leg([x, y, z]) {
  const [side, far] = [Math.sign(x), Math.abs(x)];
  const middle = lerp(-0.01, 0.002, clamp((y - 0.2) / 0.245));
  // The insides of the thighs stay where they nearly meet.
  return scale([side * (far - 0.0725) * smoothstep(0, 0.03, far), 0, z - middle], WIDER * smoothstep(0.24, 0.36, y));
}

/** Slender to sturdy. */
const build = (place) => {
  const [x, y] = place;
  const upper = mix(trunk(place), arm(place), smoothstep(0.1, 0.17, Math.abs(x)) * smoothstep(1.02, 1.08, y));
  return mix(upper, leg(place), 1 - smoothstep(0.74, 0.86, y));
};
/** Sloping to square. */
const shoulders = ([x, y]) => {
  const near = Math.exp(-(((Math.abs(x) - 0.118) / 0.05) ** 2) - ((y - 1.15) / 0.06) ** 2) * smoothstep(1.1, 1.16, y);
  return scale([Math.sign(x) * 0.35, 0.9, 0], 0.011 * near);
};
export const SHAPES = { build, shoulders };
/** A skirt hangs around both legs: only its waist gets as wide as she does. */
export const HANGING = { build: ([x, y, z]) => scale([x, 0, z + 0.004], lerp(WIDER, 0.05, smoothstep(0.93, 0.8, y))), shoulders: () => [0, 0, 0] };
