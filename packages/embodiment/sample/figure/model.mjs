/** Puts skeleton, surfaces, expressions and springs into one VRM 1.0 file. */
import { normalize, sub } from './math.mjs';
import { makeClothes } from './clothes.mjs';
import { EXPRESSIONS } from './face-shapes.mjs';
import { feelings, makeFur } from './fur.mjs';
import { Pack } from './glb.mjs';
import { makeHair } from './hair.mjs';
import { makeHands } from './hands.mjs';
import { makeHead, tone } from './head.mjs';
import { reduced } from './reduce.mjs';
import { enlarged, EYES, HUMAN, placeOf, SIDES } from './skeleton.mjs';
import { geometryOf, keyed, movesOf, palette, round, skeletonOf } from './surface.mjs';

export const ROLES = {
  Skin: 'skin', Hair: 'hair', Fur: 'fur', Clip: 'metal', Brows: 'hair', Eyes: 'eye', Mouth: 'teeth', Teeth: 'teeth',
  // Thin and close to the leg: the cloth above has to feel it as a leg.
  Tights: 'skin', Jumper: 'cloth', Knit: 'cloth', Skirt: 'cloth', Boots: 'cloth',
};
/** How rough each surface is, from 0 for a mirror to 1. */
const ROUGH = { Skin: 0.62, Hair: 0.5, Fur: 0.8, Clip: 0.3, Brows: 0.8, Eyes: 0.18, Mouth: 0.45, Teeth: 0.25, Tights: 0.85, Jumper: 0.95, Knit: 0.95, Skirt: 0.85, Boots: 0.5 };
/** The most triangles of each part. With both garments on, all that is visible stays below 35,000, which is what a phone is given. */
const MOST = { Skin: 4200, Mouth: 400, Teeth: 120, Brows: 620, Hands: 3200, Eyes: 1100, Hair: 6600, Fur: 2100, Clip: 260, Jumper: 4300, Knit: 3900, Tights: 1100, Boots: 2500 };
/** What an expression moves meets its neighbours at open edges. */
const MEETS = new Set(['Skin', 'Mouth', 'Teeth', 'Brows']);

const META = {
  name: 'PSFN sample figure', version: '1', authors: ['PSFN contributors'], copyrightInformation: 'Copyright PSFN contributors',
  licenseUrl: 'https://vrm.dev/licenses/1.0/', otherLicenseUrl: 'https://www.gnu.org/licenses/agpl-3.0.html',
  avatarPermission: 'everyone', allowExcessivelyViolentUsage: false, allowExcessivelySexualUsage: false, commercialUsage: 'corporation',
  allowPoliticalOrReligiousUsage: false, allowAntisocialOrHateUsage: false, creditNotation: 'required', allowRedistribution: true,
  modification: 'allowModificationRedistribution',
};

/** Round volumes that springs keep out of: a bone, a radius, and one end or both as the bone sees them. */
const COLLIDERS = {
  head: [['head', 0.106, [0, 0.153, -0.006]], ['head', 0.084, [0, 0.076, 0.02]], ['neck', 0.05, [0, 0, 0], [0, 0.05, 0]]],
  torso: [['upperChest', 0.085, [-0.05, -0.02, 0], [0.05, -0.02, 0]], ['upperChest', 0.05, [-0.1, 0.07, 0], [0.1, 0.07, 0]], ['upperChest', 0.062, [0, 0.13, 0.002]], ['hips', 0.085, [-0.03, 0, 0], [0.03, 0, 0]]],
  // Her hips and the skirt below them, for a tail that hangs over it.
  behind: [['hips', 0.1, [-0.03, 0.02, 0], [0.03, 0.02, 0]], ['hips', 0.155, [0, -0.1, 0.01]], ['hips', 0.195, [-0.02, -0.25, 0], [0.02, -0.25, 0]]],
  legs: SIDES.flatMap(([side]) => [
    [`${side}UpperLeg`, 0.062, [0, 0, 0], sub(placeOf(`${side}LowerLeg`), placeOf(`${side}UpperLeg`))],
    [`${side}LowerLeg`, 0.046, [0, 0, 0], sub(placeOf(`${side}Foot`), placeOf(`${side}LowerLeg`))],
  ]),
};
const SPRINGS = {
  hair: { hitRadius: 0.012, stiffness: 1.1, gravityPower: 0.12, dragForce: 0.42, groups: ['head', 'torso'] },
  tuft: { hitRadius: 0.004, stiffness: 1.6, gravityPower: 0, dragForce: 0.3, groups: [] },
  skirt: { hitRadius: 0.012, stiffness: 2.6, gravityPower: 0.1, dragForce: 0.45, groups: ['legs'] },
  ear: { hitRadius: 0.01, stiffness: 2.4, gravityPower: 0, dragForce: 0.35, groups: [] },
  tail: { hitRadius: 0.04, stiffness: 1.5, gravityPower: 0.06, dragForce: 0.45, groups: ['behind', 'legs'] },
};
const springsOf = name => SPRINGS[Object.keys(SPRINGS).find(kind => name.startsWith(kind)) ?? 'hair'];
/** Feelings turn the first joint of an ear. Only what is above it swings. */
const swingingJoints = names => (names[0].startsWith('ear') ? names.slice(1) : names);

/** Vowels are for lips, and the sparse figure keeps hers closed. */
const VOWELS = /^(?:aa|ih|ou|ee|oh)$/u;
/** The arms of the sparse figure end this much earlier, as a share of their length. */
const SHORTER = 0.18;
const [SHOULDER, WRIST] = [0.14, 0.49];
/** From where something is on the full figure to where it is on the sparse one. */
function shortened([x, y, z]) {
  const far = Math.abs(x);
  return y < 1 || far < SHOULDER ? [x, y, z] : [Math.sign(x) * (far - Math.min(far - SHOULDER, WRIST - SHOULDER) * SHORTER), y, z];
}
const shortenedPart = part => ({
  ...part, positions: part.positions.map(shortened),
  normals: part.normals.map(([x, y, z], at) => { const [far, high] = [Math.abs(part.positions[at][0]), part.positions[at][1]]; return high < 1 || far < SHOULDER || far > WRIST ? [x, y, z] : normalize([x / (1 - SHORTER), y, z]); }),
  weights: part.weights.map(list => list.map(([bone, share]) => [/Eye$/u.test(bone) ? 'head' : bone, share])),
});
/**
 * The sample figure. `sparse` makes another one of her: shorter arms, no bones for her eyes, no shapes for her mouth, no
 * sliders and a coarser mesh. An engine has to get along with that too.
 */
export function makeModel({ sparse = false } = {}) {
  const pack = new Pack();
  const detail = sparse ? 1.45 : 1;
  const mine = sparse ? shortenedPart : part => part;
  const faces = Object.keys(EXPRESSIONS).filter(name => !sparse || !VOWELS.test(name));
  const human = sparse ? HUMAN.filter(([name]) => !name.endsWith('Eye')).map(([name, parent, place]) => [name, parent, shortened(place)]) : HUMAN;
  const hair = makeHair(detail);
  const clothes = makeClothes({ detail, shaped: !sparse });
  // The sparse figure has neither ears that move nor a tail.
  const fur = sparse ? { chains: [], materials: {} } : makeFur(detail);
  const swinging = [...hair.chains, ...fur.chains, ...clothes.chains];
  const bones = [...human, ...swinging.flatMap(row => row.bones)];
  const { nodes, numbers, skin } = skeletonOf(pack, bones);

  const places = new Map(bones.map(([name, , place]) => [name, place]));
  const light = (name, part) => (name in MOST ? reduced(part, Math.round(MOST[name] * (sparse ? 0.7 : 1)), { hold: MEETS.has(name), placeOf: bone => places.get(bone) }) : part);

  const colours = palette(pack);
  const primitive = (name, { part: whole, ...look }, shapes = null) => {
    const material = colours.add(name, look, ROUGH[name]);
    const part = light(name, whole);
    return { ...geometryOf(pack, part, numbers), material, ...(shapes && { targets: shapes(part) }) };
  };
  const expressing = part => faces.map(shape => ({ POSITION: pack.moves(part[`move ${shape}`].flat()), NORMAL: pack.moves(part[`turn ${shape}`].flat()) }));
  const mesh = (name, primitives, extra = {}) => { meshes.push({ name, primitives, ...extra }); nodes.push({ name, mesh: meshes.length - 1, skin: 0 }); return nodes.length - 1; };
  const meshes = [];
  const { Skin, Mouth, Teeth, Brows, Eyes } = makeHead();
  const face = mesh('Face', [['Skin', Skin], ['Mouth', Mouth], ['Teeth', Teeth], ['Brows', Brows]].map(([name, one]) => primitive(name, one, expressing)), keyed(faces));
  const hands = mesh('Hands', [{ ...geometryOf(pack, light('Hands', mine(makeHands(tone, detail))), numbers), material: 0 }]);
  const shown = [face, hands, mesh('Eyes', [primitive('Eyes', { ...Eyes, part: mine(Eyes.part) })]),
    ...Object.entries({ ...hair.materials, ...fur.materials, ...clothes.materials }).map(([name, { shapes, ...one }]) =>
      mesh(name, [primitive(name, { ...one, part: mine(one.part) }, shapes && (part => movesOf(pack, part, shapes)))], shapes && keyed(Object.keys(shapes))))];

  const colliders = [];
  const groups = new Map();
  const colliderGroups = Object.entries(COLLIDERS).map(([name, list], at) => {
    groups.set(name, at);
    return { name, colliders: list.map(([bone, radius, offset, tail]) => colliders.push({
      node: numbers.get(bone), shape: tail ? { capsule: { offset, radius, tail: round(tail) } } : { sphere: { offset, radius } },
    }) - 1) };
  });
  const expression = (...shapes) => ({ morphTargetBinds: shapes.map(shape => ({ node: face, index: faces.indexOf(shape), weight: 1 })) });
  const range = (inputMaxValue, outputScale) => ({ inputMaxValue, outputScale });
  return pack.file({
    scenes: [{ nodes: [0, ...shown] }], nodes, meshes, skins: [skin], ...colours.document(),
    extensionsUsed: ['VRMC_vrm', 'VRMC_springBone'], ...(!sparse && { extras: { psfnCompanion: feelings(numbers) } }),
    extensions: {
      VRMC_vrm: {
        specVersion: '1.0', meta: { ...META, ...(sparse && { name: `${META.name}, sparse` }) }, humanoid: { humanBones: Object.fromEntries(human.map(([name]) => [name, { node: numbers.get(name) }])) },
        ...(!sparse && { lookAt: {
          type: 'bone', offsetFromHeadBone: round(sub(enlarged([0, EYES.y, EYES.z]), placeOf('head'))),
          rangeMapHorizontalInner: range(90, 14), rangeMapHorizontalOuter: range(90, 16), rangeMapVerticalDown: range(90, 12), rangeMapVerticalUp: range(90, 12),
        } }),
        expressions: { preset: { ...Object.fromEntries(faces.map(name => [name, expression(name)])), blink: expression('blinkLeft', 'blinkRight') } },
      },
      VRMC_springBone: {
        specVersion: '1.0', colliders, colliderGroups,
        springs: swinging.map(({ names }) => {
          const { groups: wanted, ...settings } = springsOf(names[0]);
          return { name: names[0], joints: swingingJoints(names).map(name => ({ node: numbers.get(name), ...settings, gravityDir: [0, -1, 0] })), colliderGroups: wanted.map(name => groups.get(name)) };
        }),
      },
    },
  });
}
