/** Her hair: a cap that covers the skull, and thick locks that lie on it. The long ones hang on springs. */
import { ball, skinOf, union, without } from './field.mjs';
import { add, colour, cross, curve, dot, lerp, mix, normalize, scale, smoothstep, sub } from './math.mjs';
import { grid, joined, normalsOf } from './part.mjs';
import { chain, CHIN, enlarged, hang, shares } from './skeleton.mjs';
import { skull } from './head.mjs';

const MIDDLE = [0, CHIN + 0.14, -0.01];
/** A place on her skull: `way` degrees around her (0 in front, 90 on her left), `up` degrees above the middle, `off` metres above the skin. */
export function onSkull(way, up, off) {
  const [a, b] = [way * Math.PI / 180, up * Math.PI / 180];
  const ray = [Math.sin(a) * Math.cos(b), Math.sin(b), Math.cos(a) * Math.cos(b)];
  let [low, high] = [0.02, 0.2];
  for (let turn = 0; turn < 30; turn += 1) {
    const middle = (low + high) / 2;
    if (skull(...add(MIDDLE, scale(ray, middle))) < 0) low = middle; else high = middle;
  }
  return add(MIDDLE, scale(ray, low + off));
}

const mass = union(0.03,
  (x, y, z) => skull(x, y, z) - 0.014, ball([0, CHIN + 0.118, -0.03], [0.106, 0.1, 0.092]));
const cap = without(mass, union(0.02,
  ball([0, CHIN + 0.085, 0.1], [0.094, 0.113, 0.104]), ball([0, CHIN - 0.02, 0.03], [0.1, 0.075, 0.09])), 0.012);

/**
 * A lock along `path`. `wide` and `thick` are half its size in metres at its fullest place. Flat on the side of the head,
 * round outside, and its tip is blunt like that of a brush.
 */
function lock(path, wide, thick, { blunt = 0.62, root = 0.55, rows = 18 } = {}) {
  const around = 14;
  const shape = grid(rows, around, true, (row, step) => [row, step, 0]);
  const frames = Array.from({ length: rows }, (_, row) => {
    const at = 1 - (1 - row / (rows - 1)) ** 1.3;
    const middle = curve(path, at);
    const tangent = normalize(sub(curve(path, Math.min(1, at + 0.02)), curve(path, Math.max(0, at - 0.02))));
    const out = normalize(sub(middle, [0, lerp(middle[1], MIDDLE[1], smoothstep(CHIN + 0.1, CHIN + 0.2, middle[1])), MIDDLE[2]]));
    const aside = normalize(cross(out, tangent));
    const full = lerp(root, 1, smoothstep(0, 0.3, at)) * Math.max(0.03, (1 - Math.max(0, (at - blunt) / (1 - blunt)) ** 1.9) ** 0.62);
    return { at, middle, aside, out: cross(tangent, aside), full };
  });
  const positions = frames.flatMap(({ middle, aside, out, full }) => Array.from({ length: around }, (_, step) => {
    const turn = step / around * 2 * Math.PI;
    const [a, b] = [Math.cos(turn), Math.sin(turn)];
    const round = b > 0 ? b : b * 0.55;
    return add(middle, add(scale(aside, a * wide * full), scale(out, round * thick * Math.max(full, 0.12))));
  }));
  return { positions: positions.map(enlarged), indices: shape.indices, spots: frames.flatMap(({ at }) => Array.from({ length: around }, (_, step) => [at, step / around])) };
}

const [DEEP, BODY, TIP] = ['#7a2f22', '#b34a2c', '#d9733f'].map(colour);
const shade = (at, outside) => mix(mix(DEEP, BODY, smoothstep(-0.9, 0.35, outside)), TIP, 0.6 * smoothstep(0.55, 1, at));

/**
 * Locks that hang from the widest part of her head. Those at the sides end above her shoulders: one that stood on a
 * shoulder when she tilts her head would fold outwards. [way, from up, down to, half width, half thickness, flick of the tip, turn of the tip in degrees].
 */
const HANGING = [
  [160, 22, -0.03, 0.036, 0.014, -0.02, 8], [200, 22, -0.03, 0.036, 0.014, -0.02, -8],
  [180, 88, -0.016, 0.043, 0.0205, -0.004, 0], [138, 84, -0.012, 0.043, 0.0205, -0.002, 9], [222, 84, -0.012, 0.043, 0.0205, -0.002, -9],
  [99, 82, 0.026, 0.043, 0.019, -0.006, 7], [261, 82, 0.026, 0.043, 0.019, -0.006, -7],
];
/** Short ones in front, as [way, up, height above the skin] from the parting to the tip, with half width and half thickness. */
const BANGS = [
  [[[27, 84, 0.006], [22, 64, 0.014], [17, 48, 0.0165], [14, 35, 0.015], [12, 25, 0.011]], 0.03, 0.0125],
  [[[28, 86, 0.01], [-26, 62, 0.021], [-46, 40, 0.023], [-58, 20, 0.02], [-66, -2, 0.016]], 0.031, 0.015],
  [[[28, 84, 0.01], [44, 62, 0.021], [56, 40, 0.022], [62, 20, 0.02], [68, -4, 0.016]], 0.03, 0.015],
  [[[26, 84, 0.012], [0, 60, 0.023], [-22, 40, 0.026], [-36, 23, 0.023], [-47, 8, 0.016]], 0.03, 0.0145],
  [[[27, 82, 0.012], [30, 58, 0.023], [32, 40, 0.025], [36, 24, 0.022], [44, 9, 0.016]], 0.027, 0.014],
  [[[26, 82, 0.012], [14, 58, 0.024], [0, 40, 0.027], [-10, 25, 0.024], [-20, 11, 0.016]], 0.027, 0.014],
];
/** Two long ones beside her cheeks. */
const FRAMING = [[66, -0.018], [-66, -0.018]];
const TUFT = [[20, 86, 0.006], [8, 84, 0.026], [-20, 76, 0.043], [-38, 66, 0.047], [-44, 56, 0.04]];

/** Two round brass clips over her left ear. They show what metal looks like, and which side is which. */
function clip() {
  const buttons = [[50, 31, 0.0345, 0.0098], [57, 20, 0.0335, 0.0075]].map(([way, up, off, radius]) => {
    const middle = onSkull(way, up, off);
    const out = normalize(sub(middle, MIDDLE));
    const field = (x, y, z) => {
      const from = sub([x, y, z], middle);
      const high = dot(from, out);
      const wide = Math.sqrt(Math.max(0, dot(from, from) - high * high));
      return Math.sqrt(Math.max(0, wide - radius + 0.003) ** 2 + high * high) - 0.003;
    };
    const reach = [radius + 0.004, radius + 0.004, radius + 0.004];
    return skinOf(field, sub(middle, reach), add(middle, reach), 0.0016);
  });
  const all = joined(...buttons);
  return { ...all, positions: all.positions.map(enlarged), weights: all.positions.map(() => [['head', 1]]) };
}

export function makeHair(detail = 1) {
  const head = skinOf(cap, [-0.13, CHIN - 0.03, -0.15], [0.13, CHIN + 0.29, 0.13], 0.0056 * detail);
  const parts = [{
    ...head, positions: head.positions.map(enlarged), weights: head.positions.map(() => [['head', 1]]),
    colors: head.positions.map(([, y]) => mix(DEEP, BODY, 0.15 + 0.6 * smoothstep(CHIN + 0.1, CHIN + 0.24, y))),
  }];
  const chains = [];
  const put = (strand, swing) => {
    const weights = strand.spots.map(([at]) => shares(swing ? hang(swing.chain, 'head', Math.max(0, (at - swing.from) / (1 - swing.from))) : [['head', 1]]));
    const positions = strand.positions;
    const normals = normalsOf(positions, strand.indices);
    parts.push({ positions, normals, indices: strand.indices, weights, colors: strand.spots.map(([at, step]) => shade(at, Math.sin(step * 2 * Math.PI))) });
  };
  const swinging = (name, path, from, joints) => {
    const row = chain(name, 'head', Array.from({ length: 9 }, (_, step) => enlarged(curve(path, lerp(from, 0.97, step / 8)))), joints);
    chains.push(row);
    return { chain: row, from };
  };
  for (const [number, [way, up, down, wide, thick, flick, turn]] of HANGING.entries()) {
    const side = onSkull(way, 2, up < 30 ? 0.008 : 0.019);
    const fall = [0.3, 0.68, 1].map((share) => {
      const angle = (way + turn * share) * Math.PI / 180;
      const radius = Math.hypot(side[0], side[2] - MIDDLE[2]) - 0.008 * Math.sin(share * 2.4) + flick * share ** 3;
      return [Math.sin(angle) * radius, lerp(side[1], CHIN + down, share), MIDDLE[2] + Math.cos(angle) * radius];
    });
    const path = [onSkull(way, up, 0.004), onSkull(way, up * 0.62, up < 30 ? 0.006 : 0.0185), side, ...fall];
    put(lock(path, wide, thick, { rows: 22 }), swinging(`lock-${number + 1}`, path, 0.42, 3));
  }
  for (const [number, [way, down]] of FRAMING.entries()) {
    const sign = Math.sign(way);
    const top = [onSkull(way * 0.5, 66, 0.01), onSkull(way * 0.86, 42, 0.022), onSkull(way, 16, 0.02)];
    const path = [...top, [sign * 0.098, CHIN + 0.1, 0.034], [sign * 0.09, CHIN + 0.045, 0.042], [sign * 0.078, CHIN + down, 0.05]];
    put(lock(path, 0.025, 0.0145, { rows: 24, blunt: 0.6 }), swinging(`front-${number + 1}`, path, 0.5, 3));
  }
  for (const [path, wide, thick] of BANGS) put(lock(path.map(place => onSkull(...place)), wide, thick, { blunt: 0.55 }), null);
  const tuft = TUFT.map(place => onSkull(...place));
  put(lock(tuft, 0.0085, 0.0065, { rows: 14, blunt: 0.35, root: 1 }), swinging('tuft', tuft, 0.15, 3));
  return { chains, materials: { Hair: { part: joined(...parts) }, Clip: { part: clip(), color: colour('#e2b04e'), metallic: 0.9 } } };
}
