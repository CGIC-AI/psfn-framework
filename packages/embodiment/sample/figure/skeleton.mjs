/** Her bones, where they stand in the T-pose, and how skin and clothes share them. Metres; she faces +Z and her left is +X. */
import { across, add, clamp, curve, dot, normalize, scale, smoothstep, sub } from './math.mjs';

export const SIDES = [['left', 1], ['right', -1]];
/** The height of her chin. Everything on her head is measured from here. */
export const CHIN = 1.243;
/** Her head is modelled in the size of a person and then enlarged, as a toy or a drawing would have it. */
const LARGER = 1.13;
export const enlarged = ([x, y, z]) => [x * LARGER, CHIN + (y - CHIN) * LARGER, z * LARGER];
export const EYES = { x: 0.037, y: CHIN + 0.0985, z: 0.0485, radius: 0.04 };

const TRUNK = [
  ['hips', '', [0, 0.835, 0]], ['spine', 'hips', [0, 0.9, 0]], ['chest', 'spine', [0, 0.985, -0.004]], ['upperChest', 'chest', [0, 1.075, -0.008]],
  ['neck', 'upperChest', [0, 1.185, -0.01]], ['head', 'neck', [0, CHIN + 0.012, -0.006]], ['jaw', 'head', enlarged([0, CHIN + 0.055, 0.012])],
];
/** Of her left side; the right one is its mirror image. */
const LIMBS = [
  ['Eye', 'head', enlarged([EYES.x, EYES.y, EYES.z])],
  ['Shoulder', 'upperChest', [0.026, 1.15, -0.008]], ['UpperArm', 'Shoulder', [0.112, 1.145, -0.008]],
  ['LowerArm', 'UpperArm', [0.322, 1.145, -0.008]], ['Hand', 'LowerArm', [0.516, 1.145, -0.008]],
  ['UpperLeg', 'hips', [0.07, 0.8, 0]], ['LowerLeg', 'UpperLeg', [0.073, 0.445, 0.002]], ['Foot', 'LowerLeg', [0.075, 0.085, -0.014]], ['Toes', 'Foot', [0.077, 0.03, 0.07]],
];
/** Each finger from the knuckle to the tip, with its thickness there and at the end. */
export const FINGERS = [
  { name: 'Thumb', joints: ['Metacarpal', 'Proximal', 'Distal'], points: [[0.533, 1.139, 0.012], [0.558, 1.134, 0.036], [0.58, 1.132, 0.054], [0.598, 1.131, 0.067]], radii: [0.0105, 0.0078] },
  { name: 'Index', joints: ['Proximal', 'Intermediate', 'Distal'], points: [[0.587, 1.145, 0.0155], [0.614, 1.1445, 0.0175], [0.633, 1.1435, 0.0185], [0.65, 1.142, 0.0193]], radii: [0.0082, 0.0066] },
  { name: 'Middle', joints: ['Proximal', 'Intermediate', 'Distal'], points: [[0.59, 1.146, -0.0015], [0.619, 1.1455, -0.0015], [0.639, 1.1445, -0.0015], [0.658, 1.143, -0.0015]], radii: [0.0084, 0.0067] },
  { name: 'Ring', joints: ['Proximal', 'Intermediate', 'Distal'], points: [[0.587, 1.145, -0.018], [0.613, 1.1445, -0.0195], [0.632, 1.1435, -0.0205], [0.649, 1.142, -0.0213]], radii: [0.0081, 0.0064] },
  { name: 'Little', joints: ['Proximal', 'Intermediate', 'Distal'], points: [[0.58, 1.143, -0.0325], [0.6, 1.1425, -0.0355], [0.615, 1.1415, -0.0375], [0.629, 1.14, -0.039]], radii: [0.0074, 0.0058] },
];

export const HUMAN = [
  ...TRUNK,
  ...SIDES.flatMap(([side, sign]) => [
    ...LIMBS.map(([name, parent, place]) => [`${side}${name}`, /^(?:head|hips|upperChest)$/u.test(parent) ? parent : `${side}${parent}`, across(place, sign)]),
    ...FINGERS.flatMap(({ name, joints, points }) => joints.map((joint, at) =>
      [`${side}${name}${joint}`, at === 0 ? `${side}Hand` : `${side}${name}${joints[at - 1]}`, across(points[at], sign)])),
  ]),
];
export const PLACES = new Map(HUMAN.map(([name, , place]) => [name, place]));
export const placeOf = name => PLACES.get(name);

/** At most four bones that carry a point, and their shares, which add up to 1. */
export function shares(entries) {
  const sums = new Map();
  for (const [bone, share] of entries) if (share > 0.002) sums.set(bone, (sums.get(bone) ?? 0) + share);
  const four = [...sums].sort((a, b) => b[1] - a[1]).slice(0, 4);
  const whole = four.reduce((sum, [, share]) => sum + share, 0);
  return four.map(([bone, share]) => [bone, share / whole]);
}
export const blend = (one, other, share) => [...one.map(([bone, part]) => [bone, part * (1 - share)]), ...other.map(([bone, part]) => [bone, part * share])];

/**
 * Shares along a row of joints: each bone carries what lies behind its own joint. `soft` is how far to both sides of a
 * joint, in metres, the two bones share the skin.
 */
export function along(place, bones, places, soft) {
  let rest = 1;
  const found = [];
  for (let at = bones.length - 1; at > 0; at -= 1) {
    const before = normalize(sub(places[at], places[at - 1]));
    const after = places[at + 1] ? normalize(sub(places[at + 1], places[at])) : before;
    const beyond = dot(sub(place, places[at]), normalize(add(before, after)));
    const width = Array.isArray(soft) ? soft[at - 1] : soft;
    const share = smoothstep(-width, width, beyond);
    found.push([bones[at], rest * share]);
    rest *= 1 - share;
  }
  return [...found, [bones[0], rest]];
}

const TORSO = ['hips', 'spine', 'chest', 'upperChest'];
const torso = place => along(place, TORSO, [[0, 0.8, 0], ...TORSO.slice(1).map(placeOf)], 0.045);

/** For what covers trunk and arms. */
export function upperBody(place) {
  const [side] = place[0] < 0 ? SIDES[1] : SIDES[0];
  const [x, y] = [Math.abs(place[0]), place[1]];
  const trunk = torso(place);
  const arm = along(place, ['UpperArm', 'LowerArm', 'Hand'].map(name => side + name), ['UpperArm', 'LowerArm', 'Hand'].map(name => placeOf(side + name)), [0.045, 0.03]);
  // The pit of the arm follows the trunk for longer than the top of the shoulder.
  const line = 0.112 + 0.5 * Math.max(0, 1.13 - y);
  const shoulder = smoothstep(0.02, 0.1, x) * smoothstep(1.02, 1.13, y);
  return shares(blend(blend(trunk, [[`${side}Shoulder`, 1]], shoulder * 0.75), arm, smoothstep(line - 0.045, line + 0.04, x)));
}

/** For what covers hips, legs and feet. */
export function lowerBody(place) {
  const names = ['UpperLeg', 'LowerLeg', 'Foot', 'Toes'];
  const legs = SIDES.map(([side]) => along(place, names.map(name => side + name), names.map(name => placeOf(side + name)), [0.05, 0.03, 0.02]));
  const leg = blend(legs[1], legs[0], smoothstep(-0.02, 0.02, place[0]));
  const trunk = blend([['hips', 1]], [['spine', 1]], smoothstep(0.86, 0.94, place[1]));
  return shares(blend(leg, trunk, smoothstep(0.72, 0.86, place[1] + Math.abs(place[0]) * 0.25)));
}

/** For a hand: `finger` is the number of the finger the point belongs to, and `share` how much. */
export function handShares(place, side, sign, finger, share) {
  const wrist = smoothstep(0.5, 0.53, Math.abs(place[0]));
  const palm = blend([[`${side}LowerArm`, 1]], [[`${side}Hand`, 1]], wrist);
  const { name, joints, points } = FINGERS[finger];
  const bones = [`${side}Hand`, ...joints.map(joint => `${side}${name}${joint}`)];
  const places = [scale(add(placeOf(`${side}Hand`), across(points[0], sign)), 0.5), ...points.slice(0, 3).map(point => across(point, sign))];
  return shares(blend(palm, along(place, bones, places, name === 'Thumb' ? [0.014, 0.008, 0.006] : [0.008, 0.006, 0.005]), share));
}

/** A row of spring bones along a curve. Returns bones as [name, parent, place] and the places themselves. */
export function chain(name, parent, points, joints) {
  const places = Array.from({ length: joints + 1 }, (_, at) => curve(points, at / joints));
  return { names: places.map((_, at) => `${name}-${at + 1}`), places, bones: places.map((place, at) => [`${name}-${at + 1}`, at === 0 ? parent : `${name}-${at}`, place]) };
}
/** How a point at `at` (0 to 1) along such a chain hangs on it: at the root entirely on the parent. */
export function hang({ names }, parent, at) {
  const place = clamp(at) * (names.length - 1);
  if (place < 0.5) return [[parent, 1 - place * 2], [names[0], place * 2]];
  // Each bone carries the middle of the piece that begins at its joint.
  const first = Math.min(names.length - 2, Math.floor(place - 0.5));
  const share = first === names.length - 2 ? 0 : smoothstep(0, 1, place - 0.5 - first);
  return [[names[first], 1 - share], [names[first + 1], share]];
}
