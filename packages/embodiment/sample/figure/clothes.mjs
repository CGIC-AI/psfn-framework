import { ball, both, limb, skinOf, union, without } from './field.mjs';
import { dress, grid, joined, mirrored } from './part.mjs';
import { clamp, colour, lerp, mix, smoothstep } from './math.mjs';
import { blend, chain, hang, lowerBody, shares, upperBody } from './skeleton.mjs';
import { drawPng } from './png.mjs';
import { HANGING, SHAPES } from './shapes.mjs';

const CREAM = colour('#f3e7d3');
const TEAL = colour('#2e7f86');
const DEEP = colour('#1f5b66');
const CORAL = colour('#ef7a5c');
const HONEY = colour('#e9b04a');

/** A picture of bands across. `bands` are [end, colour] from 0 to 1. */
export const bands = (height, list) => drawPng(4, height, (_, at) => list.find(([end]) => at <= end)[1]);

/* ---- The jumper ---- */

export const jumper = union(0.05,
  limb([0, 1.16, -0.008], [0, 1.188, -0.008], 0.046, 0.045),
  limb([0, 1.1, -0.006], [0, 0.985, 0], 0.083, 0.086, 1.28),
  limb([0, 0.985, 0], [0, 0.915, 0], 0.088, 0.08, 1.3),
  both(limb([0.02, 1.168, -0.01], [0.112, 1.143, -0.008], 0.042, 0.047)),
  both(limb([0.1, 1.143, -0.008], [0.322, 1.142, -0.008], 0.047, 0.042)),
  both(limb([0.322, 1.142, -0.008], [0.455, 1.138, -0.008], 0.042, 0.046)),
  both(limb([0.455, 1.138, -0.008], [0.494, 1.143, -0.008], 0.046, 0.022)));

/** How far down from the neck a place lies, as 0 to 1 on the picture of the jumper: the pattern runs around the yoke. */
const yoke = ([x, y, z]) => [0.5, clamp(Math.hypot(x, (y - 1.2) * 0.95, z * 0.6) / 0.32, 0.002, 0.998)];
const JUMPER = [
  [0.345, CREAM], [0.36, CORAL], [0.385, CREAM], [0.44, TEAL], [0.465, CREAM], [0.48, HONEY], [1, CREAM],
];

/** A knitted ring with ribs, rolled over: `profile` gives [radius, height] from its inner to its outer edge. */
function ribbed(profile, ribs, deep, place) {
  const rows = profile.length;
  return grid(rows, ribs * 5, true, (row, step) => {
    const [radius, height] = profile[Math.round(row * (rows - 1))];
    const rib = Math.cos(step * ribs * 2 * Math.PI);
    return place(step * 2 * Math.PI, radius + deep * (rib > 0 ? rib : rib * 0.7) * smoothstep(0.22, 0.5, row) * smoothstep(0.92, 0.65, row), height);
  });
}
const roll = (radius, height, thick, tall, count) => Array.from({ length: count }, (_, at) => {
  const turn = lerp(-0.15, 1.15, at / (count - 1)) * Math.PI;
  return [radius + Math.sin(turn) * thick, height - Math.cos(turn) * tall];
});

function collar() {
  const ring = ribbed(roll(0.05, 1.209, 0.021, 0.027, 11), 34, 0.0022, (turn, radius, height) =>
    [Math.sin(turn) * radius * 1.06, height + Math.cos(turn) * -0.008, Math.cos(turn) * radius - 0.006]);
  return dress(ring, { weights: ([, y]) => shares(blend([['upperChest', 1]], [['neck', 1]], 0.25 + 0.5 * smoothstep(1.18, 1.235, y))) });
}
const hem = () => dress(ribbed(roll(0.078, 0.922, 0.0155, 0.026, 11), 48, 0.0018, (turn, radius, height) =>
  [Math.sin(turn) * radius * 1.27, height, Math.cos(turn) * radius]), { weights: ([, y]) => shares(blend([['hips', 1]], [['spine', 1]], smoothstep(0.895, 0.95, y))) });

const CUFF = { from: 0.478, to: 0.522 };
/** The cuff at her left wrist; the one at the other wrist is plain. The stripes show which of her sides is which. */
function cuff(striped) {
  const ring = ribbed(roll(0.0225, 0, 0.0095, 0.022, 17), 20, 0.0012, (turn, radius, height) =>
    [lerp(CUFF.from, CUFF.to, 0.5) + height, 1.144 + Math.cos(turn) * radius, -0.008 + Math.sin(turn) * radius]);
  const weights = ([x]) => shares(blend([['leftLowerArm', 1]], [['leftHand', 1]], 0.35 * smoothstep(0.5, 0.525, x)));
  return dress(ring, { weights, uvs: ([x]) => [0.5, striped ? clamp((x - CUFF.from + 0.002) / (CUFF.to - CUFF.from + 0.004), 0.01, 0.99) * 0.5 + 0.5 : 0.25] });
}
const STRIPES = [[0.5, CREAM], ...Array.from({ length: 7 }, (_, at) => [0.5 + (at + 1) / 14, at % 2 === 0 ? TEAL : at % 4 === 1 ? CREAM : HONEY])];

/* ---- Skirt ---- */

const CHAINS = 12;
const COLUMNS = 48;
const ROWS = 15;
const WAIST = 0.945;
const HEM = 0.478;
/** Distance from the middle of her, in metres, at `down` from the waist (0) to the hem (1). */
const flare = down => 0.082 + 0.03 * smoothstep(0, 0.3, down) + 0.118 * down ** 1.15;
const skirtAt = (turn, down, fold = 0) => {
  const radius = flare(down) + fold * Math.cos(turn * 8) * 0.021 * smoothstep(0.12, 0.9, down);
  return [Math.sin(turn) * radius * lerp(1.26, 1.07, smoothstep(0, 0.5, down)), lerp(WAIST, HEM, down), Math.cos(turn) * radius];
};
const SKIRT = [[0.785, TEAL], [0.8, CREAM], [0.835, TEAL], [0.915, CREAM], [0.935, TEAL], [1, DEEP]];

function makeSkirt() {
  const chains = Array.from({ length: CHAINS }, (_, at) =>
    chain(`skirt-${at + 1}`, 'hips', [0.06, 0.3, 0.55, 0.78, 1].map(down => skirtAt(at / CHAINS * 2 * Math.PI, down)), 4));
  const cloth = grid(ROWS, COLUMNS, true, (up, step) => skirtAt(step * 2 * Math.PI, 1 - up, 1));
  const weights = cloth.spots.map(([up, step]) => {
    const [down, place] = [1 - up, step * CHAINS];
    const first = Math.floor(place + 1e-9);
    const loose = clamp((down - 0.06) / 0.94);
    return shares(blend(hang(chains[first % CHAINS], 'hips', loose), hang(chains[(first + 1) % CHAINS], 'hips', loose), place - first));
  });
  return {
    chains,
    part: { ...cloth, weights, uvs: cloth.spots.map(([up, step]) => [Math.abs(step - 0.5) * 2, clamp(1 - up, 0.002, 0.998)]) },
  };
}

/* ---- Legs and boots ---- */

export const legs = union(0.03,
  limb([0, 0.93, 0], [0, 0.84, -0.002], 0.07, 0.083, 1.24),
  both(ball([0.05, 0.83, -0.024], [0.058, 0.062, 0.062])),
  both(limb([0.068, 0.8, 0], [0.073, 0.445, 0.003], 0.064, 0.041)),
  both(limb([0.073, 0.445, 0.002], [0.075, 0.2, -0.01], 0.041, 0.034)),
  both(ball([0.075, 0.345, -0.014], [0.04, 0.085, 0.04])));

const boot = without(union(0.045,
  limb([0.075, 0.25, -0.011], [0.075, 0.13, -0.015], 0.05, 0.041), limb([0.075, 0.13, -0.015], [0.075, 0.05, -0.018], 0.041, 0.041),
  limb([0.076, 0.046, -0.01], [0.078, 0.046, 0.062], 0.04, 0.046, 1.06)), (x, y) => y - 0.012, 0.008);
const sole = limb([0.0755, 0.012, -0.024], [0.078, 0.012, 0.064], 0.042, 0.0475, 1.08);
/** Cut flat below and above. */
const flat = without(sole, (x, y) => 0.0125 - Math.abs(y - 0.013), 0.006);
const top = () => ribbed(roll(0.041, 0.25, 0.022, 0.024, 11), 9, 0.0012, (turn, radius, height) => [0.075 + Math.sin(turn) * radius, height, -0.011 + Math.cos(turn) * radius]);

const LEATHER = colour('#b5683a');
const SOLE = colour('#5a3a34');
const FLEECE = colour('#f6ecdc');
const tinted = tone => ({ weights: lowerBody, colors: place => (typeof tone === 'function' ? tone(place) : tone) });

const shoe = (detail) => {
  const left = joined(
    dress(skinOf(boot, [0.015, 0.006, -0.085], [0.135, 0.315, 0.13], 0.0068 * detail), tinted(([, y]) => mix(LEATHER, SOLE, 0.35 * smoothstep(0.05, 0.02, y)))),
    dress(skinOf(flat, [0.015, -0.008, -0.085], [0.135, 0.035, 0.13], 0.0055 * detail), tinted(SOLE)),
    dress(pick(top()), tinted(FLEECE)));
  return joined(left, mirrored(left));
};
const pick = ({ positions, normals, indices }) => ({ positions, normals, indices });

/** Everything she wears, by material. `detail` is how coarse the meshes are; `shaped` lets them follow the sliders. */
export function makeClothes({ detail = 1, shaped = true } = {}) {
  const [tight, hanging] = shaped ? [{ shapes: SHAPES }, { shapes: HANGING }] : [{}, {}];
  const { chains, part } = makeSkirt();
  const wrist = [cuff(true), cuff(false)];
  const knit = joined(...[collar(), hem()].map(ring => ({ ...pick(ring), weights: ring.weights, uvs: ring.positions.map(() => [0.5, 0.25]) })),
    ...[wrist[0], mirrored(wrist[1])].map(({ positions, normals, indices, weights, uvs }) => ({ positions, normals, indices, weights, uvs })));
  return {
    chains,
    materials: {
      Jumper: { part: dress(skinOf(jumper, [-0.55, 0.8, -0.16], [0.55, 1.24, 0.16], 0.0092 * detail), { weights: upperBody, uvs: yoke }), picture: bands(512, JUMPER), ...tight },
      Knit: { part: knit, picture: bands(256, STRIPES), ...tight },
      Skirt: { part: { positions: part.positions, normals: part.normals, indices: part.indices, weights: part.weights, uvs: part.uvs }, picture: bands(512, SKIRT), doubleSided: true, ...hanging },
      Tights: { part: dress(skinOf(legs, [-0.16, 0.1, -0.13], [0.16, 1.02, 0.12], 0.0105 * detail), { weights: lowerBody }), color: colour('#4a3b5c'), ...tight },
      Boots: { part: shoe(detail) },
    },
  };
}
