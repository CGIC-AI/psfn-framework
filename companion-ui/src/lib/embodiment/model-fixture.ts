/** Small in-memory glTF fixtures; no third-party character assets or network requests. */
export function modelBuffer(document: unknown, binary = new Uint8Array(0)): ArrayBuffer {
  const text = new TextEncoder().encode(JSON.stringify(document));
  const jsonLength = Math.ceil(text.length / 4) * 4;
  const binLength = Math.ceil(binary.length / 4) * 4;
  const result = new ArrayBuffer(20 + jsonLength + (binLength ? 8 + binLength : 0));
  const view = new DataView(result);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, result.byteLength, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(result, 20, jsonLength).fill(32);
  new Uint8Array(result, 20, text.length).set(text);
  if (binLength) {
    view.setUint32(20 + jsonLength, binLength, true);
    view.setUint32(24 + jsonLength, 0x004e4942, true);
    new Uint8Array(result, 28 + jsonLength, binary.length).set(binary);
  }
  return result;
}

/** Collects number arrays into one binary chunk with its views and accessors. */
function packer() {
  const parts: Uint8Array[] = [];
  const bufferViews: object[] = [];
  const accessors: object[] = [];
  let byteLength = 0;
  function append(values: Float32Array | Uint32Array | Uint16Array, accessor: object): number {
    const bytes = new Uint8Array(values.buffer);
    bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: bytes.length });
    parts.push(bytes);
    byteLength += bytes.length;
    return accessors.push({ bufferView: bufferViews.length - 1, ...accessor }) - 1;
  }
  return {
    add: (values: readonly number[], type: 'SCALAR' | 'VEC3' | 'VEC4' | 'MAT4', bounds: object = {}): number =>
      append(new Float32Array(values), { componentType: 5126, count: values.length / { SCALAR: 1, VEC3: 3, VEC4: 4, MAT4: 16 }[type], type, ...bounds }),
    indices: (values: readonly number[]): number =>
      append(new Uint32Array(values), { componentType: 5125, count: values.length, type: 'SCALAR' }),
    joints: (values: readonly number[]): number =>
      append(new Uint16Array(values), { componentType: 5123, count: values.length / 4, type: 'VEC4' }),
    file(document: object): ArrayBuffer {
      const bytes = new Uint8Array(byteLength);
      let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.length; }
      return modelBuffer({ asset: { version: '2.0' }, scene: 0, bufferViews, accessors, buffers: [{ byteLength }], ...document }, bytes);
    },
  };
}

/** One triangle, two metres high. */
export function triangleModel(): ArrayBuffer {
  const pack = packer();
  const position = pack.add([-1, 0, 0, 1, 0, 0, 0, 2, 0], 'VEC3', { min: [-1, 0, 0], max: [1, 2, 0] });
  return pack.file({ scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], materials: MATERIALS,
    meshes: [{ primitives: [{ attributes: { POSITION: position }, material: 0 }] }] });
}

const MATERIALS = [{ name: 'Cloth', doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [.5, .25, .8, 1], metallicFactor: 0 } }];

type Bone = readonly [name: string, parent: string, x: number, y: number, z: number];
const BONES: readonly Bone[] = [
  ['hips', '', 0, 1, 0], ['spine', 'hips', 0, .2, 0], ['chest', 'spine', 0, .2, 0],
  ['neck', 'chest', 0, .15, 0], ['head', 'neck', 0, .15, 0],
  ['leftEye', 'head', .03, .08, .06], ['rightEye', 'head', -.03, .08, .06],
  ['leftUpperArm', 'chest', .2, .1, 0], ['leftLowerArm', 'leftUpperArm', .3, 0, 0], ['leftHand', 'leftLowerArm', .25, 0, 0],
  ['rightUpperArm', 'chest', -.2, .1, 0], ['rightLowerArm', 'rightUpperArm', -.3, 0, 0], ['rightHand', 'rightLowerArm', -.25, 0, 0],
  ['leftUpperLeg', 'hips', .1, -.1, 0], ['leftLowerLeg', 'leftUpperLeg', 0, -.4, 0], ['leftFoot', 'leftLowerLeg', 0, -.4, 0],
  ['rightUpperLeg', 'hips', -.1, -.1, 0], ['rightLowerLeg', 'rightUpperLeg', 0, -.4, 0], ['rightFoot', 'rightLowerLeg', 0, -.4, 0],
  ...(['left', 'right'] as const).flatMap((side) => {
    const out = side === 'left' ? 1 : -1;
    return [
      ['ThumbMetacarpal', 'ThumbProximal', 'ThumbDistal'],
      ...['Index', 'Middle', 'Ring', 'Little'].map(finger => ['Proximal', 'Intermediate', 'Distal'].map(joint => `${finger}${joint}`)),
    ].flatMap((joints, at) => joints.map((joint, depth): Bone => depth === 0
      ? [`${side}${joint}`, `${side}Hand`, out * .08, 0, .04 - at * .02] : [`${side}${joint}`, `${side}${joints[depth - 1]}`, out * .025, 0, 0]));
  }),
];
/** VRM 0 counts the joints of a thumb from another one. */
const OLD_NAMES: Readonly<Record<string, string>> = { ThumbMetacarpal: 'ThumbProximal', ThumbProximal: 'ThumbIntermediate' };
const oldName = (bone: string): string => bone.replace(/Thumb(?:Metacarpal|Proximal)$/u, name => OLD_NAMES[name]!);
/** An ear that only poses, and a tail that also swings. */
const EXTRAS: readonly Bone[] = [
  ['ear', 'head', .08, .15, 0], ['tail', 'hips', 0, 0, -.1], ['tail-mid', 'tail', 0, -.2, 0], ['tail-tip', 'tail-mid', 0, -.2, 0],
];

/** Nodes for the bones, starting at `first`; the parents point at their children. */
function rig(bones: readonly Bone[], first: number): { name: string; translation: number[]; children?: number[]; mesh?: number; skin?: number }[] {
  return bones.map(([name, , x, y, z]) => ({
    name, translation: [x, y, z],
    children: bones.flatMap(([, parent], index) => (parent === name ? [index + first] : [])),
  }));
}
const nodeOf = (bones: readonly Bone[], first: number, name: string): number => bones.findIndex(bone => bone[0] === name) + first;

/** A bare rig without a face, in either version of the format. */
export function humanoidModel(version: '0' | '1'): ArrayBuffer {
  const pack = packer();
  const position = pack.add([-.2, 0, 0, .2, 0, 0, 0, 1.9, 0], 'VEC3', { min: [-.2, 0, 0], max: [.2, 1.9, 0] });
  // VRM 0 looks the other way.
  const bones = version === '1' ? BONES : BONES.map(([name, parent, x, y, z]): Bone => [name, parent, -x, y, -z]);
  const extension = version === '0' ? 'VRM' : 'VRMC_vrm';
  const description = version === '0' ? {
    specVersion: '0.0', meta: { title: 'Fixture', author: 'Fixture', licenseName: 'CC0' },
    humanoid: { humanBones: bones.map(([bone], index) => ({ bone: oldName(bone), node: index + 1 })) },
  } : {
    specVersion: '1.0', meta: META,
    humanoid: { humanBones: Object.fromEntries(bones.map(([bone], index) => [bone, { node: index + 1 }])) },
  };
  return pack.file({
    scenes: [{ nodes: [0, 1] }], nodes: [{ mesh: 0 }, ...rig(bones, 1)], materials: MATERIALS,
    meshes: [{ primitives: [{ attributes: { POSITION: position }, material: 0 }] }],
    extensionsUsed: [extension], extensions: { [extension]: description },
  });
}
const META = { name: 'Fixture', authors: ['Fixture'], licenseUrl: 'https://vrm.dev/licenses/1.0/' };

/** Rows of the fixture face, two vertices each. */
export const FACE = { mouth: [0, 1], lids: [2, 3], brows: [4, 5] } as const;
/** How far each shape moves the mouth, the lids and the brows. */
const SHAPES: Readonly<Record<string, readonly [mouth: number, lids: number, brows: number]>> = {
  aa: [-.02, 0, 0], ih: [-.005, 0, 0], ou: [-.008, 0, 0], ee: [-.01, 0, 0], oh: [-.015, 0, 0], blink: [0, -.02, 0],
  happy: [.01, -.004, .006], sad: [-.006, 0, .01], joy: [.012, 0, .01], grief: [0, -.02, -.01],
};

/** A small companion with a face, eyes, a right hand, an ear and a tail; `moods: false` leaves only the VRM presets, `skirt` is loose cloth. */
export function companionModel({ moods = true, skirt = false }: { moods?: boolean; skirt?: boolean } = {}): ArrayBuffer {
  const pack = packer();
  const body = pack.add([-.2, 0, 0, .2, 0, 0, 0, 1.9, 0], 'VEC3', { min: [-.2, 0, 0], max: [.2, 1.9, 0] });
  const face = pack.add([-.04, 0, .1, .04, 0, .1, -.04, .06, .1, .04, .06, .1, -.04, .1, .1, .04, .1, .1], 'VEC3', { min: [-.04, 0, .1], max: [.04, .1, .1] });
  const indices = pack.indices([0, 1, 2, 2, 1, 3, 2, 3, 4, 4, 3, 5]);
  const hand = pack.add([-.06, -.06, 0, .06, -.06, 0, 0, .06, 0], 'VEC3', { min: [-.06, -.06, 0], max: [.06, .06, 0] });
  const names = Object.keys(SHAPES);
  const targets = Object.values(SHAPES).map(rows => ({
    POSITION: pack.add(rows.flatMap(move => [0, move, 0, 0, move, 0]), 'VEC3', { min: [0, Math.min(...rows), 0], max: [0, Math.max(...rows), 0] }),
  }));
  const bones = [...BONES, ...EXTRAS];
  const node = (name: string): number => nodeOf(bones, 1, name);
  const expression = (name: string): object => ({ morphTargetBinds: [{ node: bones.length + 1, index: names.indexOf(name), weight: 1 }] });
  const pick = (...chosen: string[]): object => Object.fromEntries(chosen.map(name => [name, expression(name)]));
  const nodes = [{ mesh: 0 }, ...rig(bones, 1), { name: 'face', mesh: 1 }, { name: 'hand', mesh: 2 }];
  rigChildren(nodes[node('head')]).push(bones.length + 1);
  rigChildren(nodes[node('rightHand')]).push(bones.length + 2);
  if (skirt) nodes.push({ name: 'skirt', mesh: 3, skin: 0 });
  const turned = Math.SQRT1_2;
  return pack.file({
    scenes: [{ nodes: skirt ? [0, 1, nodes.length - 1] : [0, 1] }], nodes, materials: [...MATERIALS, { ...MATERIALS[0], name: 'Skirt' }],
    ...(skirt && { skins: [{ joints: [node('hips')], inverseBindMatrices: pack.add([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1], 'MAT4') }] }),
    meshes: [
      { primitives: [{ attributes: { POSITION: body }, material: 0 }] },
      { primitives: [{ attributes: { POSITION: face }, indices, targets, material: 0 }], extras: { targetNames: names } },
      { primitives: [{ attributes: { POSITION: hand }, material: 0 }] },
      ...(skirt ? [{ primitives: [skirtAround(pack)] }] : []),
    ],
    extensionsUsed: ['VRMC_vrm', 'VRMC_springBone'],
    extensions: {
      VRMC_vrm: {
        specVersion: '1.0', meta: META,
        humanoid: { humanBones: Object.fromEntries(BONES.map(([bone], index) => [bone, { node: index + 1 }])) },
        lookAt: { type: 'bone', offsetFromHeadBone: [0, .08, .06], ...Object.fromEntries(
          ['HorizontalInner', 'HorizontalOuter', 'VerticalDown', 'VerticalUp'].map(map => [`rangeMap${map}`, { inputMaxValue: 90, outputScale: 10 }])) },
        expressions: { preset: pick('aa', 'ih', 'ou', 'ee', 'oh', 'blink', 'happy', 'sad'), custom: moods ? pick('joy', 'grief') : {} },
      },
      VRMC_springBone: { specVersion: '1.0', springs: [{ joints: ['tail', 'tail-mid', 'tail-tip'].map(name => ({ node: node(name), stiffness: 2, dragForce: .5 })) }] },
    },
    extras: { ...(skirt && { psfnPhysics: {
      schema: 'psfn.physics/1', garments: [{ material: 'Skirt', loose: [{ bone: 'hips', from: 0, to: 0.1 }] }],
    } }), ...(moods && { psfnCompanion: {
      schema: 'psfn.companion-motion/1',
      bones: { ear: { node: node('ear') }, tail: { node: node('tail') }, 'tail-mid': { node: node('tail-mid') } },
      poses: { joy: { ear: [0, 0, turned, turned], tail: [turned, 0, 0, turned], 'tail-mid': [0, 0, 0, 1] } },
    } }) },
  });
}

/** Round limbs of the solid fixture: the bone that carries each, where it begins and ends as that bone sees it, and its radius. */
const LIMBS: readonly (readonly [bone: string, from: readonly [number, number, number], to: readonly [number, number, number], radius: number])[] = [
  ['hips', [0, -.15, 0], [0, .1, 0], .13], ['spine', [0, -.1, 0], [0, .1, 0], .12], ['chest', [0, -.1, 0], [0, .15, 0], .13], ['head', [0, 0, 0], [0, .18, 0], .09],
  ...(['left', 'right'] as const).flatMap((side) => {
    const out = side === 'left' ? 1 : -1;
    return [
      [`${side}UpperLeg`, [0, 0, 0], [0, -.4, 0], .07], [`${side}LowerLeg`, [0, 0, 0], [0, -.4, 0], .05],
      [`${side}UpperArm`, [0, 0, 0], [out * .3, 0, 0], .04], [`${side}LowerArm`, [0, 0, 0], [out * .25, 0, 0], .03], [`${side}Hand`, [0, 0, 0], [out * .08, 0, 0], .012],
      ...['Index', 'Middle', 'Ring', 'Little'].map(finger => [`${side}${finger}Proximal`, [0, 0, 0], [out * .065, 0, 0], .007] as const),
    ] as const;
  }),
];

/** A figure with a round body, and a lock of hair at the back of her head that swings on three joints. */
export function solidModel(): ArrayBuffer {
  const pack = packer();
  const bones: readonly Bone[] = [...BONES, ['lock', 'head', 0, 0, -.16], ['lock-mid', 'lock', 0, -.12, 0], ['lock-low', 'lock-mid', 0, -.12, 0], ['lock-end', 'lock-low', 0, -.12, 0]];
  const places = new Map<string, readonly [number, number, number]>([['', [0, 0, 0]]]);
  for (const [name, parent, x, y, z] of bones) { const [a, b, c] = places.get(parent)!; places.set(name, [a + x, b + y, c + z]); }
  const tubes = (limbs: typeof LIMBS): object => {
    const [positions, normals, joints, indices]: [number[], number[], number[], number[]] = [[], [], [], []];
    const [rows, around] = [9, 12];
    for (const [bone, from, to, radius] of limbs) {
      const first = positions.length / 3;
      const origin = places.get(bone)!;
      const upright = from[1] !== to[1];
      for (let row = 0; row < rows; row += 1) for (let step = 0; step < around; step += 1) {
        const turn = step / around * Math.PI * 2;
        const side = upright ? [Math.cos(turn), 0, -Math.sin(turn)] : [0, Math.cos(turn), Math.sin(turn)];
        positions.push(...[0, 1, 2].map(axis => origin[axis]! + from[axis]! + (to[axis]! - from[axis]!) * row / (rows - 1) + side[axis]! * radius));
        normals.push(...side);
        joints.push(bones.findIndex(([name]) => name === bone), 0, 0, 0);
        if (row === rows - 1) continue;
        const [a, b] = [first + row * around + step, first + row * around + (step + 1) % around];
        indices.push(a, b, a + around, b, b + around, a + around);
      }
    }
    return {
      attributes: {
        POSITION: pack.add(positions, 'VEC3', { min: [-1, 0, -1], max: [1, 2, 1] }), NORMAL: pack.add(normals, 'VEC3'),
        JOINTS_0: pack.joints(joints), WEIGHTS_0: pack.add(joints.map((_, at) => (at % 4 === 0 ? 1 : 0)), 'VEC4'),
      },
      indices: pack.indices(indices),
    };
  };
  const body = tubes(LIMBS);
  const hair = tubes([['lock', [0, 0, 0], [0, -.12, 0], .01], ['lock-mid', [0, 0, 0], [0, -.12, 0], .01], ['lock-low', [0, 0, 0], [0, -.12, 0], .01]]);
  const inverse = pack.add(bones.flatMap(([name]) => { const [x, y, z] = places.get(name)!; return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -x, -y, -z, 1]; }), 'MAT4');
  return pack.file({
    scenes: [{ nodes: [0, bones.length, bones.length + 1] }], nodes: [...rig(bones, 0), { name: 'body', mesh: 0, skin: 0 }, { name: 'hair', mesh: 1, skin: 0 }],
    materials: [{ ...MATERIALS[0], name: 'Skin' }, { ...MATERIALS[0], name: 'Hair' }], skins: [{ joints: bones.map((_, at) => at), inverseBindMatrices: inverse }],
    meshes: [{ primitives: [{ ...body, material: 0 }] }, { primitives: [{ ...hair, material: 1 }] }],
    extensionsUsed: ['VRMC_vrm', 'VRMC_springBone'],
    extensions: {
      VRMC_vrm: { specVersion: '1.0', meta: META, humanoid: { humanBones: Object.fromEntries(BONES.map(([bone], node) => [bone, { node }])) } },
      VRMC_springBone: { specVersion: '1.0', springs: [{ joints: ['lock', 'lock-mid', 'lock-low', 'lock-end'].map(name => ({ node: nodeOf(bones, 0, name), stiffness: .2, dragForce: .4, gravityPower: .3, gravityDir: [0, -1, 0] })) }] },
    },
  });
}

/** Eight rows of sixteen points, half a metre long. */
function skirtAround(pack: ReturnType<typeof packer>): object {
  const [rows, around] = [8, 16];
  const points = Array.from({ length: rows * around }, (_, at) => {
    const [down, turn] = [Math.floor(at / around) / (rows - 1), (at % around) / around * Math.PI * 2];
    return { down, side: [Math.cos(turn), 0, Math.sin(turn)] };
  });
  return {
    attributes: {
      POSITION: pack.add(points.flatMap(({ down, side: [x, , z] }) => { const wide = .15 + .2 * down; return [x! * wide, 1 - down / 2, z! * wide]; }), 'VEC3', { min: [-.35, .5, -.35], max: [.35, 1, .35] }),
      NORMAL: pack.add(points.flatMap(({ side }) => side), 'VEC3'),
      JOINTS_0: pack.joints(points.flatMap(() => [0, 0, 0, 0])), WEIGHTS_0: pack.add(points.flatMap(() => [1, 0, 0, 0]), 'VEC4'),
    },
    indices: pack.indices(Array.from({ length: (rows - 1) * around }, (_, at) => {
      const next = at % around === around - 1 ? at + 1 - around : at + 1;
      return [at, next, at + around, next, next + around, at + around];
    }).flat()),
    material: 1,
  };
}
const rigChildren = (node: object | undefined): number[] => (node as { children: number[] }).children;

/**
 * A VRM animation that raises the right arm by `lift` radians and lowers it again. All the while the body is `rise`
 * higher and `forward` further to the front than it stands at rest, and at half time `hop` higher still. `grip` is how
 * many radians the right forefinger bends meanwhile, or all the time with `held`. With `face` it also smiles and looks aside.
 */
export function motionFile({ seconds = 1, lift = 1, rise = 0, hop = 0, forward = 0, grip = 0, held = false, face = false } = {}): ArrayBuffer {
  const pack = packer();
  const times = pack.add([0, seconds / 2, seconds], 'SCALAR', { min: [0], max: [seconds] });
  const turn = [0, 0, -Math.sin(lift / 2), Math.cos(lift / 2)];
  const rotation = pack.add([0, 0, 0, 1, ...turn, 0, 0, 0, 1], 'VEC4');
  const fist = [0, 0, Math.sin(grip / 2), Math.cos(grip / 2)];
  const open = held ? fist : [0, 0, 0, 1];
  const bent = pack.add([...open, ...fist, ...open], 'VEC4');
  const translation = pack.add([0, 1 + rise, forward, 0, 1 + rise + hop, forward, 0, 1 + rise, forward], 'VEC3');
  const smile = pack.add([0, 0, 0, 1, 0, 0, 0, 0, 0], 'VEC3');
  const [happy, eyes] = [BONES.length, BONES.length + 1];
  return pack.file({
    scenes: [{ nodes: face ? [0, happy, eyes] : [0] }], nodes: [...rig(BONES, 0), ...(face ? [{ name: 'happy' }, { name: 'eyes' }] : [])],
    animations: [{
      samplers: [{ input: times, output: rotation }, { input: times, output: translation }, { input: times, output: bent }, { input: times, output: smile }],
      channels: [
        { sampler: 0, target: { node: nodeOf(BONES, 0, 'rightUpperArm'), path: 'rotation' } },
        { sampler: 1, target: { node: 0, path: 'translation' } },
        ...(grip ? [{ sampler: 2, target: { node: nodeOf(BONES, 0, 'rightIndexProximal'), path: 'rotation' } }] : []),
        ...(face ? [{ sampler: 3, target: { node: happy, path: 'translation' } }, { sampler: 0, target: { node: eyes, path: 'rotation' } }] : []),
      ],
    }],
    extensionsUsed: ['VRMC_vrm_animation'],
    extensions: { VRMC_vrm_animation: { specVersion: '1.0',
      humanoid: { humanBones: Object.fromEntries(BONES.map(([bone], index) => [bone, { node: index }])) },
      ...(face && { expressions: { preset: { happy: { node: happy } } }, lookAt: { node: eyes, offsetFromHeadBone: [0, 0.08, 0.06] } }) } },
  });
}
