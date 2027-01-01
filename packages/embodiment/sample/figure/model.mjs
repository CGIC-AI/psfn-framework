/** Puts skeleton, surfaces, expressions and springs into one VRM 1.0 file. */
import { sub } from './math.mjs';
import { makeClothes } from './clothes.mjs';
import { EXPRESSIONS } from './face-shapes.mjs';
import { Pack } from './glb.mjs';
import { makeHair } from './hair.mjs';
import { makeHands } from './hands.mjs';
import { makeHead, tone } from './head.mjs';
import { enlarged, EYES, HUMAN, placeOf, SIDES } from './skeleton.mjs';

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

export function makeModel() {
  const pack = new Pack();
  const hair = makeHair();
  const clothes = makeClothes();
  const swinging = [...hair.chains, ...clothes.chains];
  const bones = [...HUMAN, ...swinging.flatMap(row => row.bones)];
  const numbers = new Map(bones.map(([name], at) => [name, at]));
  const places = new Map(bones.map(([name, , place]) => [name, place]));
  const nodes = bones.map(([name, parent, place]) => ({
    name, translation: round(sub(place, places.get(parent) ?? [0, 0, 0])), ...children(bones.flatMap(([, above], at) => (above === name ? [at] : []))),
  }));
  const skin = { joints: bones.map((_, at) => at), skeleton: 0, inverseBindMatrices: pack.floats(bones.flatMap(([, , [x, y, z]]) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -x, -y, -z, 1]), 'MAT4') };

  const images = [];
  const materials = [];
  const primitive = (name, { part, picture, color, metallic = 0, doubleSided = false }, moving = false) => {
    materials.push({
      name, ...(doubleSided && { doubleSided }),
      pbrMetallicRoughness: {
        ...(color && { baseColorFactor: [...round(color), 1] }), ...(picture && { baseColorTexture: { index: images.length } }),
        metallicFactor: metallic, roughnessFactor: ROUGH[name],
      },
    });
    if (picture) images.push({ name, mimeType: 'image/png', bufferView: pack.picture(picture) });
    return {
      attributes: {
        POSITION: pack.floats(part.positions.flat(), 'VEC3', true, 34962), NORMAL: pack.floats(part.normals.flat(), 'VEC3', false, 34962),
        ...(part.colors && { COLOR_0: pack.shares(part.colors.flatMap(one => [...one, 1]), 'VEC4') }),
        ...(part.uvs && { TEXCOORD_0: pack.floats(part.uvs.flat(), 'VEC2', false, 34962) }),
        JOINTS_0: pack.joints(part.weights.flatMap(list => lanes(list, ([bone]) => numbers.get(bone)))),
        WEIGHTS_0: pack.shares(part.weights.flatMap(list => lanes(whole(list), ([, share]) => share)), 'VEC4'),
      },
      indices: pack.indices(part.indices), material: materials.length - 1,
      ...(moving && { targets: Object.keys(EXPRESSIONS).map(shape => ({ POSITION: pack.moves(part[`move ${shape}`].flat()), NORMAL: pack.moves(part[`turn ${shape}`].flat()) })) }),
    };
  };
  const mesh = (name, primitives, extra = {}) => { meshes.push({ name, primitives, ...extra }); nodes.push({ name, mesh: meshes.length - 1, skin: 0 }); return nodes.length - 1; };
  const meshes = [];
  const { Skin, Mouth, Teeth, Brows, Eyes } = makeHead();
  const face = mesh('Face', [['Skin', Skin], ['Mouth', Mouth], ['Teeth', Teeth], ['Brows', Brows]].map(([name, one]) => primitive(name, one, true)),
    { extras: { targetNames: Object.keys(EXPRESSIONS) }, weights: Object.keys(EXPRESSIONS).map(() => 0) });
  const hands = primitive('Skin', { part: makeHands(tone) });
  materials.pop();
  const shown = [face, mesh('Hands', [{ ...hands, material: 0 }]), mesh('Eyes', [primitive('Eyes', Eyes)]),
    ...Object.entries({ ...hair.materials, ...clothes.materials }).map(([name, one]) => mesh(name, [primitive(name, one)]))];

  const colliders = [];
  const groups = new Map();
  const colliderGroups = Object.entries(COLLIDERS).map(([name, list], at) => {
    groups.set(name, at);
    return { name, colliders: list.map(([bone, radius, offset, tail]) => colliders.push({
      node: numbers.get(bone), shape: tail ? { capsule: { offset, radius, tail: round(tail) } } : { sphere: { offset, radius } },
    }) - 1) };
  });
  const expression = (...shapes) => ({ morphTargetBinds: shapes.map(shape => ({ node: face, index: Object.keys(EXPRESSIONS).indexOf(shape), weight: 1 })) });
  const range = (inputMaxValue, outputScale) => ({ inputMaxValue, outputScale });
  return pack.file({
    scenes: [{ nodes: [0, ...shown] }], nodes, meshes, materials, skins: [skin], images, textures: images.map((_, source) => ({ source, sampler: 0 })),
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }],
    extensionsUsed: ['VRMC_vrm', 'VRMC_springBone'],
    extensions: {
      VRMC_vrm: {
        specVersion: '1.0', meta: META, humanoid: { humanBones: Object.fromEntries(HUMAN.map(([name]) => [name, { node: numbers.get(name) }])) },
        lookAt: {
          type: 'bone', offsetFromHeadBone: round(sub(enlarged([0, EYES.y, EYES.z]), placeOf('head'))),
          rangeMapHorizontalInner: range(90, 14), rangeMapHorizontalOuter: range(90, 16), rangeMapVerticalDown: range(90, 12), rangeMapVerticalUp: range(90, 12),
        },
        expressions: { preset: { ...Object.fromEntries(Object.keys(EXPRESSIONS).map(name => [name, expression(name)])), blink: expression('blinkLeft', 'blinkRight') } },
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

const round = values => values.map(value => Math.round(value * 1e6) / 1e6);
const children = list => (list.length > 0 ? { children: list } : {});
const lanes = (list, pick) => [0, 1, 2, 3].map(lane => (list[lane] ? pick(list[lane]) : 0));
/** Shares in steps of a byte that still add up to 1. */
function whole(list) {
  const steps = list.map(([bone, share]) => [bone, Math.round(share * 255)]);
  steps[0][1] += 255 - steps.reduce((sum, [, share]) => sum + share, 0);
  return steps.map(([bone, share]) => [bone, share / 255]);
}
