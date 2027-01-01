/**
 * Two fox ears that stand out of her hair, and a tail that leaves her clothes above the skirt. Feelings turn their bones
 * and springs hang below those, so both answer to what she feels and to how she moves.
 */
import { limb, skinOf, union, without } from './field.mjs';
import { add, aroundAxis, clamp, colour, cross, curve, dot, lerp, mix, multiply, normalize, scale, smoothstep, sub } from './math.mjs';
import { dress, grid, joined, mirrored, normalsOf } from './part.mjs';
import { onSkull } from './hair.mjs';
import { chain, enlarged, hang, shares } from './skeleton.mjs';

const [DEEP, BODY, TIP] = ['#6b2a20', '#b34a2c', '#d9733f'].map(colour);
const CREAM = colour('#fbeedd');
const ROSE = colour('#eeb09c');

/* ---- Ears ---- */

/** Her left ear: where it grows out of her hair, its height, and its ways up, aside and to the front. */
const ROOT = onSkull(80, 47, -0.004);
const TALL = 0.112;
const UP = normalize([0.36, 0.93, -0.05]);
const ASIDE = normalize(cross(UP, normalize([0.3, 0, 1])));
const AHEAD = cross(ASIDE, UP);
const seen = (place) => { const from = sub(place, ROOT); return [dot(from, ASIDE), dot(from, UP), dot(from, AHEAD)]; };
/** An ear is flat, so its depth is measured larger than it is. */
const FLAT = 1.75;
const outer = union(0.02, limb([0, -0.01, 0], [0.004, TALL - 0.0125, -0.008], 0.047, 0.0115), limb([0, 0.02, 0], [0.002, 0.066, -0.004], 0.041, 0.027));
const bowl = limb([0, 0.002, 0.047], [0.003, TALL - 0.037, 0.026], 0.036, 0.013);
const flattened = field => (x, y, z) => { const [a, b, c] = seen([x, y, z]); return field(a, b, c * FLAT) / FLAT; };
const ear = without(flattened(outer), flattened(bowl), 0.004);

function makeEar(detail) {
  const places = [0.0, 0.42, 0.97].map(share => add(ROOT, scale(UP, TALL * share)));
  const bones = chain('ear-left', 'head', places.map(enlarged), 2);
  const box = [[-0.06, -0.035, -0.06], [0.06, 0.03, 0.06]];
  const from = [0, 1, 2].map(axis => Math.min(ROOT[axis], places[2][axis]) + box[0][axis]);
  const to = [0, 1, 2].map(axis => Math.max(ROOT[axis], places[2][axis]) + box[1][axis]);
  const skin = dress(skinOf(ear, from, to, 0.0042 * detail), { colors: (place) => {
    const [, up] = seen(place);
    const back = mix(mix(DEEP, BODY, smoothstep(-0.005, 0.03, up)), DEEP, 0.85 * smoothstep(0.07, 0.096, up));
    const inside = smoothstep(0.0024, 0.0006, flattened(bowl)(...place));
    return mix(back, mix(CREAM, ROSE, 0.55 * smoothstep(0.045, 0.02, up)), inside);
  }, weights: place => shares(hang(bones, 'head', clamp(seen(place)[1] / TALL) * 0.97)) });
  return { bones, skin: { ...skin, positions: skin.positions.map(enlarged) } };
}
const otherSide = ({ names, places, bones }) => {
  const other = name => name.replace('left', 'right');
  const across = ([x, y, z]) => [-x, y, z];
  return { names: names.map(other), places: places.map(across), bones: bones.map(([name, parent, place]) => [other(name), other(parent), across(place)]) };
};

/* ---- Tail ---- */

/** It comes out of the ribbed hem, passes over the skirt in an arc, and its tip rises on her left, where one sees it from the front. */
const PATH = [[0, 0.926, -0.052], [0, 0.92, -0.118], [0.012, 0.876, -0.196], [0.045, 0.806, -0.256], [0.098, 0.746, -0.298], [0.158, 0.722, -0.33], [0.212, 0.75, -0.35], [0.24, 0.81, -0.356]];
const LINKS = 6;
/** Half its width from root to tip: slim where it grows, full in the last third. */
const wide = at => lerp(0.0165, 0.052, smoothstep(0.1, 0.66, at)) * Math.sqrt(Math.max(0.0004, 1 - Math.max(0, (at - 0.7) / 0.3) ** 2.2));

function makeTail() {
  const bones = chain('tail', 'hips', PATH, LINKS);
  const [rows, around] = [30, 20];
  const shape = grid(rows, around, true, (row, step) => {
    const at = 1 - (1 - row) ** 1.25;
    const middle = curve(PATH, at);
    const way = normalize(sub(curve(PATH, Math.min(1, at + 0.02)), curve(PATH, Math.max(0, at - 0.02))));
    const aside = normalize(cross(way, [0, 1, 0]));
    const turn = -step * 2 * Math.PI;
    // Tufts run slantwise around it, like a brush that was combed.
    const tufts = 1 + 0.075 * Math.cos(5 * turn + 9 * at) * smoothstep(0.15, 0.5, at);
    return add(middle, scale(add(scale(aside, Math.cos(turn)), scale(cross(aside, way), Math.sin(turn))), wide(at) * tufts));
  });
  const colors = shape.spots.map(([row, step]) => {
    const at = 1 - (1 - row) ** 1.25;
    const jagged = 0.72 + 0.035 * Math.cos(5 * step * 2 * Math.PI + 1);
    return mix(mix(DEEP, mix(BODY, TIP, 0.35), smoothstep(0.02, 0.3, at)), CREAM, smoothstep(jagged - 0.02, jagged + 0.02, at));
  });
  const weights = shape.spots.map(([row]) => shares(hang(bones, 'hips', 1 - (1 - row) ** 1.25)));
  return { bones, skin: { positions: shape.positions, normals: normalsOf(shape.positions, shape.indices), indices: shape.indices, colors, weights } };
}
/** A knitted ring where it leaves her clothes. It belongs to the tail, so it stays whatever she wears there. */
function tailRing() {
  const [middle, way] = [curve(PATH, 0.12), normalize(sub(curve(PATH, 0.15), curve(PATH, 0.09)))];
  const aside = [1, 0, 0];
  const up = cross(way, aside);
  const ring = grid(9, 30, true, (row, step) => {
    const [round, turn] = [row * 2 * Math.PI, step * 2 * Math.PI];
    const radius = 0.02 + Math.cos(round) * 0.0068 * (1 + 0.16 * Math.cos(turn * 10));
    return add(add(middle, scale(way, Math.sin(round) * 0.013)), scale(add(scale(aside, Math.cos(turn)), scale(up, Math.sin(turn))), radius));
  });
  return { positions: ring.positions, normals: ring.normals, indices: ring.indices, colors: ring.positions.map(() => CREAM), weights: ring.positions.map(() => [['hips', 1]]) };
}

/* ---- What feelings do with them ---- */

/** Turns of her left ear in degrees: forwards, and towards her other ear. The right ear mirrors them. */
const EARS = {
  up: [7, 9], tall: [3, 5], back: [-34, -14], flat: [-26, -46], droop: [10, -34], half: [2, -16], tender: [-8, -12], one: [8, 4],
};
/** Turns of the tail from link to link in degrees, upwards and to her left. */
const TAILS = {
  up: [[14, 0], [20, 0], [16, 0], [10, 0], [6, 0], [4, 0]], high: [[9, 0], [13, 0], [10, 0], [6, 0], [3, 0], [2, 0]],
  low: [[-5, 0], [-9, 0], [-8, 0], [-10, 0], [-14, 0], [-14, 0]], curl: [[8, 4], [10, 8], [6, 14], [6, 20], [8, 24], [10, 26]],
  stiff: [[10, -4], [6, -6], [0, -6], [-4, -8], [-6, -8], [-6, -8]], tucked: [[-6, 6], [-10, 10], [-6, 16], [-4, 18], [-4, 18], [-4, 18]],
};
const FELT = {
  joy: ['tall', 'up'], excitement: ['up', 'up'], amusement: ['tall', 'high'], optimism: ['tall', 'high'], pride: ['tall', 'up'], gratitude: ['tender', 'high'], admiration: ['up', 'high'], approval: ['tall', 'high'],
  love: ['tender', 'curl'], caring: ['tender', 'curl'], desire: ['tender', 'curl'], relief: ['half', 'high'],
  surprise: ['up', 'stiff'], realization: ['up', 'high'], curiosity: ['up', 'high'], confusion: ['one', 'high'],
  anger: ['back', 'stiff'], annoyance: ['back', 'stiff'], disapproval: ['back', 'stiff'], disgust: ['back', 'low'],
  fear: ['flat', 'tucked'], nervousness: ['half', 'tucked'], embarrassment: ['flat', 'tucked'],
  grief: ['droop', 'low'], sadness: ['droop', 'low'], remorse: ['droop', 'low'], disappointment: ['half', 'low'],
};
const DEGREE = Math.PI / 180;
const turn = values => values.map(value => Math.round(value * 1e6) / 1e6);
const earTurn = ([ahead, inwards], side) => turn(multiply(aroundAxis([0, 0, 1], side * inwards * DEGREE), aroundAxis([1, 0, 0], ahead * DEGREE)));
const tailTurn = ([up, left]) => turn(multiply(aroundAxis([0, 1, 0], left * DEGREE), aroundAxis([1, 0, 0], up * DEGREE)));
/** The joints that feelings turn. */
export const CONTROLS = ['ear-left-1', 'ear-right-1', ...Array.from({ length: LINKS }, (_, at) => `tail-${at + 1}`)];
/** What the engine reads about them in the file. `numbers` are those of the nodes. */
export const feelings = numbers => ({
  schema: 'psfn.companion-motion/1',
  bones: Object.fromEntries(CONTROLS.map(name => [name, { node: numbers.get(name) }])),
  poses: Object.fromEntries(Object.entries(FELT).map(([mood, [ears, tail]]) => [mood, {
    'ear-left-1': earTurn(EARS[ears], 1), 'ear-right-1': earTurn(EARS[mood === 'confusion' ? 'droop' : ears], -1),
    ...Object.fromEntries(TAILS[tail].map((one, at) => [`tail-${at + 1}`, tailTurn(one)])),
  }])),
});

/** Ears and tail with their chains. */
export function makeFur(detail = 1) {
  const left = makeEar(detail);
  const right = { bones: otherSide(left.bones), skin: mirrored(left.skin) };
  const skin = { ...right.skin, weights: left.skin.weights.map(list => list.map(([bone, share]) => [bone.replace('left', 'right'), share])) };
  const tail = makeTail();
  return { chains: [left.bones, right.bones, tail.bones], materials: { Fur: { part: joined(left.skin, skin, tail.skin, tailRing()) } } };
}
