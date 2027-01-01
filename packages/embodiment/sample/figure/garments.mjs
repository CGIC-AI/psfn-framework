/**
 * Clothes that she can change into, each in a file of its own that hangs on the same bones. They are cut as solid bodies
 * that reach a little into the jumper: their edges close on it, and from no side can one look in under them.
 */
import { bands, jumper, legs } from './clothes.mjs';
import { ball, both, limb, skinOf, union, without } from './field.mjs';
import { Pack } from './glb.mjs';
import { clamp, colour, lerp, smoothstep } from './math.mjs';
import { dress, joined, mirrored } from './part.mjs';
import { reduced } from './reduce.mjs';
import { blend, HUMAN, lowerBody, placeOf, shares, upperBody } from './skeleton.mjs';
import { SHAPES } from './shapes.mjs';
import { geometryOf, keyed, movesOf, palette, skeletonOf } from './surface.mjs';

const CREAM = colour('#f3e7d3');
const PINE = colour('#3f6b58');
const DARK = colour('#2b4c40');
const DENIM = colour('#486a9b');
const SEAM = colour('#33507c');
const BRASS = colour('#e2b04e');

/** Leaves out the triangles that lie entirely within something else, deeper than `deep`. */
function shown({ positions, normals, indices }, inner, deep) {
  const buried = positions.map(place => inner(...place) < -deep);
  const kept = [];
  for (let at = 0; at < indices.length; at += 3) {
    const three = indices.slice(at, at + 3);
    if (!three.every(corner => buried[corner])) kept.push(...three);
  }
  const numbers = new Map([...new Set(kept)].sort((a, b) => a - b).map((corner, at) => [corner, at]));
  const pick = values => [...numbers.keys()].map(corner => values[corner]);
  return { positions: pick(positions), normals: pick(normals), indices: kept.map(corner => numbers.get(corner)) };
}
const shell = (field, off) => (x, y, z) => field(x, y, z) - off;
/** How deep into the jumper an edge reaches. */
const SUNK = 0.008;

/* ---- Jacket: short, open in front, and its sleeves end before the cuffs, which show her left from her right ---- */

const SLEEVE = 0.462;
const HEM = 0.974;
const half = y => lerp(0.05, 0.03, smoothstep(HEM, 1.17, y));
/** Distance from the round of the neckline. */
const neckline = (x, y, z) => Math.max(Math.hypot(x, z + 0.006) - 0.08, 1.12 - y);
/** The opening in front, down to just below the jumper. */
const opening = (x, y, z) => Math.max(Math.abs(x) - half(y), -z, -(jumper(x, y, z) + SUNK));
const jacket = without(without(without(without(shell(jumper, 0.0165), opening, 0.006),
  neckline, 0.008), (x, y) => y - HEM, 0.008), x => SLEEVE - Math.abs(x), 0.008);
/** In front the jacket follows the trunk for longer than the jumper does, so that it stays outside where the cloth folds before the armpits. */
const STAYS = 0.016;
const jacketBones = ([x, y, z]) => {
  const side = Math.abs(x);
  const before = smoothstep(0.02, 0.05, z) * smoothstep(0.05, 0.08, side) * (1 - smoothstep(0.12, 0.2, side));
  return upperBody([Math.sign(x) * (side - STAYS * before), y, z]);
};
/** How far a place is from the nearest edge, as 0 to 1 on a picture of its ribbing. */
const trim = ([x, y, z]) => {
  const front = z > 0.02 ? Math.abs(x) - half(y) : 1;
  return [0.5, clamp(Math.min(front, neckline(x, y, z), y - HEM, SLEEVE - Math.abs(x)) / 0.05, 0.004, 0.996)];
};
const JACKET = [[0.2, CREAM], [0.235, DARK], [0.38, PINE], [0.4, DARK], [1, PINE]];

/* ---- Dungarees: trousers over the tights, a bib and two straps ---- */

const WAIST = 0.963;
const ANKLE = 0.292;
const trousers = without(without(union(0.03,
  limb([0, 0.99, 0], [0, 0.9, 0], 0.0985, 0.101, 1.26), limb([0, 0.9, 0], [0, 0.83, -0.004], 0.101, 0.097, 1.28),
  both(ball([0.056, 0.825, -0.026], [0.071, 0.075, 0.075])),
  both(limb([0.071, 0.8, 0], [0.0745, 0.445, 0.002], 0.078, 0.058)), both(limb([0.0745, 0.445, 0.002], [0.0755, 0.25, -0.008], 0.058, 0.057))),
(x, y) => WAIST - y, 0.006), (x, y) => y - ANKLE, 0.006);
const box = (from, to) => (from + to) / 2;
const plate = (wide, low, high) => (x, y, z) => Math.max(Math.abs(x) - wide, Math.abs(y - box(low, high)) - (high - low) / 2, -z);
const cut = (shape, off) => (x, y, z) => -Math.min(-(jumper(x, y, z) - off), -shape(x, y, z));
const strap = (x, y, z) => {
  const middle = z > 0 ? lerp(0.05, 0.079, smoothstep(1.06, 1.15, y)) : lerp(0.045, 0.079, smoothstep(0.98, 1.15, y));
  return Math.max(Math.abs(Math.abs(x) - middle) - 0.0125, 0.94 - y);
};
const bib = union(0.004, cut(plate(0.062, 0.93, 1.085), 0.0075), cut(strap, 0.0055), cut(plate(0.034, 1.0, 1.05), 0.0115));
const dungarees = union(0.006, trousers, bib);
const buttons = [1, -1].map(side => ball([0.052 * side, 1.075, 0], [0.0075, 0.0075, 0.2]));
const studs = (x, y, z) => Math.max(Math.min(...buttons.map(one => one(x, y, z))), -z, jumper(x, y, z) - 0.0125);
const seams = ([x, y, z]) => {
  const [side, pocket] = [Math.abs(x), Math.max(Math.abs(Math.abs(x) - 0), 0)];
  const edges = [Math.abs(y - WAIST), y - ANKLE];
  if (y > WAIST && z > 0 && y < 1.085 && side < 0.064) edges.push(0.062 - side, 1.085 - y, Math.max(pocket - 0.034, 1.0 - y, y - 1.05) + 0.0035 > 0 ? 1 : 0.004);
  return [0.5, clamp(Math.min(...edges) / 0.05, 0.004, 0.996)];
};
const DUNGAREES = [[0.09, DENIM], [0.13, SEAM], [0.3, DENIM], [0.33, CREAM], [1, DENIM]];
/** The trousers go with hips and legs, and what lies on the jumper goes with that. */
const wornOnBoth = (place) => shares(blend(lowerBody(place), upperBody(place), smoothstep(0.9, 0.96, place[1])));

/* ---- Files ---- */

const box3 = { jacket: [[-0.5, 0.93, -0.15], [0.5, 1.22, 0.16]], dungarees: [[-0.19, 0.26, -0.15], [0.19, 1.24, 0.15]] };
const GARMENTS = {
  jacket: () => ({
    Jacket: { part: dress(shown(skinOf(jacket, ...box3.jacket, 0.0084), jumper, 0.0025), { weights: jacketBones, uvs: trim }), picture: bands(128, JACKET), rough: 0.9 },
  }),
  dungarees: () => ({
    Denim: { part: dress(shown(skinOf(dungarees, ...box3.dungarees, 0.0088), (x, y, z) => Math.min(jumper(x, y, z), legs(x, y, z)), 0.0025), { weights: wornOnBoth, uvs: seams }), picture: bands(128, DUNGAREES), rough: 0.92 },
    Buttons: { part: dress(shown(skinOf(studs, [0.04, 1.06, 0], [0.065, 1.09, 0.13], 0.002), jumper, 0.002), { weights: upperBody }), color: BRASS, metallic: 0.9, rough: 0.35 },
  }),
};
/** The most triangles of each part. */
const MOST = { Jacket: 4200, Denim: 4600, Buttons: 260 };

/** One garment as a binary glTF. Its skeleton holds only the bones it needs, in an order of its own. */
export function makeGarment(name) {
  const pack = new Pack();
  const colours = palette(pack);
  const parts = Object.entries(GARMENTS[name]());
  if (name === 'dungarees') parts[1][1].part = joined(parts[1][1].part, mirrored(parts[1][1].part));
  for (const [material, one] of parts) one.part = reduced(one.part, MOST[material], { placeOf });
  const parents = new Map(HUMAN.map(([bone, parent]) => [bone, parent]));
  const used = new Set();
  for (const [, { part }] of parts) for (const list of part.weights) for (const [bone] of list) for (let at = bone; at; at = parents.get(at)) used.add(at);
  const { nodes, numbers, skin } = skeletonOf(pack, HUMAN.filter(([bone]) => used.has(bone)).sort(([a], [b]) => (a < b ? -1 : 1)));
  const meshes = parts.map(([material, { part, rough, ...look }]) => ({
    name: material, primitives: [{ ...geometryOf(pack, part, numbers), material: colours.add(material, look, rough), targets: movesOf(pack, part, SHAPES) }], ...keyed(Object.keys(SHAPES)),
  }));
  meshes.forEach((_, mesh) => nodes.push({ name: meshes[mesh].name, mesh, skin: 0 }));
  return pack.file({ scenes: [{ nodes: [numbers.get('hips'), ...meshes.map((_, at) => numbers.size + at)] }], nodes, meshes, skins: [skin], ...colours.document() });
}
