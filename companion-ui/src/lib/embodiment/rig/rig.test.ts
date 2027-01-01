import { Bone, BufferGeometry, Float32BufferAttribute, Group, Skeleton, SkinnedMesh, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { findHuman, placeOf } from './bones.js';
import { humanFrom } from './index.js';
import { readName } from './names.js';

type Row = readonly [name: string, parent: string, x: number, y: number, z?: number];

/** The same small skeleton in the words of different programs. `drop` is how far the arms hang down, in radians. */
interface Words {
  readonly trunk: readonly [hips: string, ...spine: string[]];
  readonly neck: string; readonly head: string;
  readonly limb: (side: 'left' | 'right') => Record<'shoulder' | 'upperArm' | 'lowerArm' | 'hand' | 'thigh' | 'shin' | 'foot' | 'toes' | 'thumb' | 'index', string>;
  readonly more?: (side: 'left' | 'right') => readonly Row[];
}
const short = (side: string): string => side[0]!;
const upper = (side: string): string => side[0]!.toUpperCase();
const long = (side: string): string => upper(side) + side.slice(1);
const STYLES: Readonly<Record<string, Words>> = {
  Mixamo: {
    trunk: ['mixamorig:Hips', 'mixamorig:Spine', 'mixamorig:Spine1', 'mixamorig:Spine2'], neck: 'mixamorig:Neck', head: 'mixamorig:Head',
    limb: (side) => { const of = (name: string): string => `mixamorig:${long(side)}${name}`; return { shoulder: of('Shoulder'), upperArm: of('Arm'), lowerArm: of('ForeArm'), hand: of('Hand'), thigh: of('UpLeg'), shin: of('Leg'), foot: of('Foot'), toes: of('ToeBase'), thumb: of('HandThumb#'), index: of('HandIndex#') }; },
  },
  Unreal: {
    trunk: ['pelvis', 'spine_01', 'spine_02', 'spine_03', 'spine_04', 'spine_05'], neck: 'neck_01', head: 'head',
    limb: (side) => { const of = (name: string): string => `${name}_${short(side)}`; return { shoulder: of('clavicle'), upperArm: of('upperarm'), lowerArm: of('lowerarm'), hand: of('hand'), thigh: of('thigh'), shin: of('calf'), foot: of('foot'), toes: of('ball'), thumb: of('thumb_0#'), index: of('index_0#') }; },
    more: side => [[`index_metacarpal_${short(side)}`, `hand_${short(side)}`, 0, 0], [`lowerarm_twist_01_${short(side)}`, `lowerarm_${short(side)}`, 0, 0]],
  },
  Biped: {
    trunk: ['Bip01 Pelvis', 'Bip01 Spine', 'Bip01 Spine1'], neck: 'Bip01 Neck', head: 'Bip01 Head',
    limb: (side) => { const of = (name: string): string => `Bip01 ${upper(side)} ${name}`; return { shoulder: of('Clavicle'), upperArm: of('UpperArm'), lowerArm: of('Forearm'), hand: of('Hand'), thigh: of('Thigh'), shin: of('Calf'), foot: of('Foot'), toes: of('Toe0'), thumb: of('Finger0#'), index: of('Finger1#') }; },
  },
  Blender: {
    trunk: ['hips', 'spine', 'chest'], neck: 'neck', head: 'head',
    limb: (side) => { const of = (name: string): string => `${name}.${upper(side)}`; return { shoulder: of('shoulder'), upperArm: of('upper_arm'), lowerArm: of('forearm'), hand: of('hand'), thigh: of('thigh'), shin: of('shin'), foot: of('foot'), toes: of('toe'), thumb: of('thumb.0#'), index: of('f_index.0#') }; },
  },
  'Unity, by hand': {
    trunk: ['Hips', 'Spine', 'Chest'], neck: 'Neck', head: 'Head',
    limb: (side) => { const of = (name: string): string => `${long(side)} ${name}`; return { shoulder: of('shoulder'), upperArm: of('arm'), lowerArm: of('elbow'), hand: of('wrist'), thigh: of('leg'), shin: of('knee'), foot: of('ankle'), toes: of('toe'), thumb: of('Thumb#'), index: of('IndexFinger#') }; },
  },
  Daz: {
    trunk: ['hip', 'abdomenLower', 'abdomenUpper', 'chestLower', 'chestUpper'], neck: 'neckLower', head: 'head',
    limb: (side) => { const of = (name: string): string => short(side) + name; return { shoulder: of('Collar'), upperArm: of('ShldrBend'), lowerArm: of('ForearmBend'), hand: of('Hand'), thigh: of('ThighBend'), shin: of('Shin'), foot: of('Foot'), toes: of('Toe'), thumb: of('Thumb#'), index: of('Index#') }; },
  },
};

function rowsOf({ trunk: [hips, ...spine], neck, head, limb, more }: Words, drop = 0): Row[] {
  const top = spine.at(-1)!;
  return [
    ['Armature', '', 0, 0], [hips, 'Armature', 0, 1],
    ...spine.map((name, at): Row => [name, spine[at - 1] ?? hips, 0, .35 / spine.length]),
    [neck, top, 0, .12], [head, neck, 0, .1], ['HeadTop_End', head, 0, .2], ['hair_front', head, 0, .15, .1], ['hair_front_end', 'hair_front', 0, -.1],
    ...(['left', 'right'] as const).flatMap((side): Row[] => {
      const out = side === 'left' ? 1 : -1;
      const w = limb(side);
      const arm = (length: number): [number, number] => [out * length * Math.cos(drop), -length * Math.sin(drop)];
      return [
        [w.shoulder, top, out * .05, .08], [w.upperArm, w.shoulder, out * .1, 0], [w.lowerArm, w.upperArm, ...arm(.27)], [w.hand, w.lowerArm, ...arm(.24)],
        ...[1, 2, 3].flatMap((joint): Row[] => [w.thumb, w.index].map((finger, at) => [
          finger.replace('#', String(joint)), joint === 1 ? w.hand : finger.replace('#', String(joint - 1)), ...arm(joint === 1 ? .08 : .03), joint === 1 ? .04 - at * .03 : 0])),
        [w.thigh, hips, out * .1, -.05], [w.shin, w.thigh, 0, -.42], [w.foot, w.shin, 0, -.42], [w.toes, w.foot, 0, -.05, .12],
        ...more?.(side) ?? [],
      ];
    }),
  ];
}

function sceneOf(rows: readonly Row[], size = 1): { scene: Group; bones: Map<string, Bone> } {
  const scene = new Group();
  const bones = new Map<string, Bone>();
  for (const [name, parent, x, y, z = 0] of rows) {
    const bone = new Bone();
    // As the loader does it: the name without dots and colons, the original next to it.
    bone.name = name.replace(/[.:]/gu, '').replace(/\s/gu, '_');
    bone.userData.name = name;
    bone.position.set(x, y, z).multiplyScalar(size);
    bones.set(name, bone);
    (bones.get(parent) ?? scene).add(bone);
  }
  scene.updateMatrixWorld(true);
  const mesh = new SkinnedMesh(new BufferGeometry().setAttribute('position', new Float32BufferAttribute([0, 0, 0], 3)));
  scene.add(mesh);
  mesh.bind(new Skeleton([...bones.values()].filter(bone => bone.name !== 'Armature')));
  return { scene, bones };
}

describe('the names of bones', () => {
  it.each([
    ['mixamorig:LeftForeArm', ['fore', 'arm'], 'left', null], ['forearm.L.001', ['forearm'], 'left', 1], ['Bip001 R Forearm', ['forearm'], 'right', 1],
    ['J_Bip_L_LowerArm', ['lower', 'arm'], 'left', null], ['rHand', ['hand'], 'right', null], ['左手首', ['手首'], 'left', null], ['Ribbon', ['ribbon'], null, null],
  ])('reads %s', (name, words, side, number) => { expect(readName(name)).toEqual({ words, side, number }); });
});

describe('a human skeleton without a description', () => {
  it.each(Object.entries(STYLES))('is found in the words of %s', (_, words) => {
    const { scene, bones } = sceneOf(rowsOf(words));
    const human = findHuman(scene)!;
    const { trunk, neck, head } = words;
    expect(human.get('hips')).toBe(bones.get(trunk[0]));
    expect(human.get('spine')).toBe(bones.get(trunk[1]!));
    expect(human.get(trunk.length > 3 ? 'upperChest' : 'chest')).toBe(bones.get(trunk.at(-1)!));
    expect(human.get('neck')).toBe(bones.get(neck));
    expect(human.get('head')).toBe(bones.get(head));
    for (const side of ['left', 'right'] as const) {
      const w = words.limb(side);
      const expected = { Shoulder: w.shoulder, UpperArm: w.upperArm, LowerArm: w.lowerArm, Hand: w.hand, UpperLeg: w.thigh, LowerLeg: w.shin, Foot: w.foot, Toes: w.toes,
        ThumbMetacarpal: w.thumb.replace('#', '1'), ThumbDistal: w.thumb.replace('#', '3'), IndexProximal: w.index.replace('#', '1'), IndexDistal: w.index.replace('#', '3') };
      for (const [bone, name] of Object.entries(expected)) expect(human.get(`${side}${bone}` as 'leftHand')?.userData.name, `${side}${bone}`).toBe(name);
    }
  });

  it('leaves a model alone that has none', () => {
    const { scene } = sceneOf([['root', '', 0, 0], ['lid', 'root', 0, 1]]);
    const before = [...scene.children];
    expect(humanFrom(scene)).toBeNull();
    expect(scene.children).toEqual(before);
  });

  it('is not led when it is mirrored or stretched, and stays a model to look at', () => {
    for (const scale of [[-1, 1, 1], [1, 1.3, 1]] as const) {
      const { scene, bones } = sceneOf(rowsOf(STYLES.Mixamo!));
      bones.get('Armature')!.scale.fromArray(scale);
      const before = [...scene.children];
      expect(humanFrom(scene)).toBeNull();
      expect(scene.children).toEqual(before);
    }
  });

  it.each([['metres', 1], ['centimetres', 100]])('stands up in %s with its arms held out, facing the viewer', (_, size) => {
    const { scene, bones } = sceneOf(rowsOf(STYLES.Blender!, .8), size);
    // It looked away.
    for (const child of scene.children) child.rotation.y = Math.PI;
    const { humanoid } = humanFrom(scene)!;
    const at = (name: string): Vector3 => placeOf(bones.get(name)!);
    expect(at('head').y).toBeCloseTo(1.57, 1);
    const arm = at('hand.L').sub(at('upper_arm.L'));
    expect(arm.x).toBeCloseTo(.51, 2);
    expect(Math.hypot(arm.y, arm.z)).toBeLessThan(.001);
    expect(at('toe.L').z).toBeGreaterThan(at('foot.L').z);
    expect(humanoid.getNormalizedBoneNode('leftHand')).toBeTruthy();
  });

  it('swings what is called hair and nothing of the body', () => {
    const { scene } = sceneOf([...rowsOf(STYLES.Mixamo!), ...['LeftForeArmTwist', 'CC_Base_L_ForearmTwist01', 'WaistGear', 'Heart'].map((name): Row => [name, 'mixamorig:LeftForeArm', 0, 0])]);
    expect([...humanFrom(scene)!.springBoneManager!.joints].map(({ bone }) => bone.name)).toEqual(['hair_front']);
  });

  it.each([
    ['VRChat', ['vrc.v_aa', 'vrc.v_oh', 'vrc.blink', 'Smile'], ['aa', 'blink', 'happy', 'oh']],
    ['ARKit', ['jawOpen', 'mouthFunnel', 'eyeBlinkLeft', 'eyeBlinkRight', 'mouthSmileLeft', 'mouthSmile_R', 'browInnerUp'], ['aa', 'blink', 'ee', 'happy', 'oh', 'relaxed', 'sad']],
    ['VRoid', ['Face.M_F00.Fcl_MTH_A', 'Face.M_F00.Fcl_EYE_Close', 'Face.M_F00.Fcl_ALL_Joy'], ['aa', 'blink', 'happy']],
  ])('gives a face with the shapes of %s the names of the stage', (_, names, expected) => {
    const { scene } = sceneOf(rowsOf(STYLES.Mixamo!));
    const face = scene.children.find(child => child instanceof SkinnedMesh)!;
    face.morphTargetDictionary = Object.fromEntries(names.map((name, index) => [name, index]));
    face.morphTargetInfluences = names.map(() => 0);
    const manager = humanFrom(scene)!.expressionManager!;
    expect(manager.expressions.map(({ expressionName }) => expressionName).sort()).toEqual(expected);
    manager.setValue('blink', 1);
    manager.update();
    expect(face.morphTargetInfluences.filter(weight => weight === 1)).toHaveLength(names.filter(name => /blink|close/iu.test(name)).length);
  });
});
