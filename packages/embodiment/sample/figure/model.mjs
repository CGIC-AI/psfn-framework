/** Puts skeleton, surfaces, expressions and springs into one VRM 1.0 file. */
import { normalize, sub } from './math.mjs';
import { makeClothes } from './clothes.mjs';
import { EXPRESSIONS } from './face-shapes.mjs';
import { Pack } from './glb.mjs';
import { makeHair } from './hair.mjs';
import { makeHands } from './hands.mjs';
import { makeHead, tone } from './head.mjs';
import { enlarged, EYES, HUMAN, placeOf, SIDES } from './skeleton.mjs';
import { geometryOf, keyed, movesOf, palette, round, skeletonOf } from './surface.mjs';

export const ROLES = {
  Skin: 'skin', Hair: 'hair', Clip: 'metal', Brows: 'hair', Eyes: 'eye', Mouth: 'teeth', Teeth: 'teeth',
  // Thin and close to the leg: the cloth above has to feel it as a leg.
  Tights: 'skin', Jumper: 'cloth', Knit: 'cloth', Skirt: 'cloth', Boots: 'cloth',
};
/** How rough each surface is, from 0 for a mirror to 1. */
const ROUGH = { Skin: 0.62, Hair: 0.5, Clip: 0.3, Brows: 0.8, Eyes: 0.18, Mouth: 0.45, Teeth: 0.25, Tights: 0.85, Jumper: 0.95, Knit: 0.95, Skirt: 0.85, Boots: 0.5 };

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
  legs: SIDES.flatMap(([side]) => [
    [`${side}UpperLeg`, 0.062, [0, 0, 0], sub(placeOf(`${side}LowerLeg`), placeOf(`${side}UpperLeg`))],
    [`${side}LowerLeg`, 0.046, [0, 0, 0], sub(placeOf(`${side}Foot`), placeOf(`${side}LowerLeg`))],
  ]),
};
const SPRINGS = {
  hair: { hitRadius: 0.012, stiffness: 1.1, gravityPower: 0.12, dragForce: 0.42, groups: ['head', 'torso'] },
  tuft: { hitRadius: 0.004, stiffness: 1.6, gravityPower: 0, dragForce: 0.3, groups: [] },
  skirt: { hitRadius: 0.012, stiffness: 2.6, gravityPower: 0.1, dragForce: 0.45, groups: ['legs'] },
};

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
  const swinging = [...hair.chains, ...clothes.chains];
  const bones = [...human, ...swinging.flatMap(row => row.bones)];
  const { nodes, numbers, skin } = skeletonOf(pack, bones);

  const colours = palette(pack);
  const primitive = (name, { part, ...look }, shapes = null) => {
    const material = colours.add(name, look, ROUGH[name]);
    return { ...geometryOf(pack, part, numbers), material, ...(shapes && { targets: shapes(part) }) };
  };
  const expressing = part => faces.map(shape => ({ POSITION: pack.moves(part[`move ${shape}`].flat()), NORMAL: pack.moves(part[`turn ${shape}`].flat()) }));
  const mesh = (name, primitives, extra = {}) => { meshes.push({ name, primitives, ...extra }); nodes.push({ name, mesh: meshes.length - 1, skin: 0 }); return nodes.length - 1; };
  const meshes = [];
  const { Skin, Mouth, Teeth, Brows, Eyes } = makeHead();
  const face = mesh('Face', [['Skin', Skin], ['Mouth', Mouth], ['Teeth', Teeth], ['Brows', Brows]].map(([name, one]) => primitive(name, one, expressing)), keyed(faces));
  const hands = mesh('Hands', [{ ...geometryOf(pack, mine(makeHands(tone, detail)), numbers), material: 0 }]);
  const shown = [face, hands, mesh('Eyes', [primitive('Eyes', { ...Eyes, part: mine(Eyes.part) })]),
    ...Object.entries({ ...hair.materials, ...clothes.materials }).map(([name, { shapes, ...one }]) =>
      mesh(name, [primitive(name, { ...one, part: mine(one.part) }, shapes && (() => movesOf(pack, one.part, shapes)))], shapes && keyed(Object.keys(shapes))))];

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
    extensionsUsed: ['VRMC_vrm', 'VRMC_springBone'],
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
          const { groups: wanted, ...settings } = SPRINGS[names[0].startsWith('skirt') ? 'skirt' : names[0].startsWith('tuft') ? 'tuft' : 'hair'];
          return { name: names[0], joints: names.map(name => ({ node: numbers.get(name), ...settings, gravityDir: [0, -1, 0] })), colliderGroups: wanted.map(name => groups.get(name)) };
        }),
      },
    },
  });
}
