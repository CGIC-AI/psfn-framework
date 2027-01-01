import { Bone, CylinderGeometry, Float32BufferAttribute, MeshBasicMaterial, Skeleton, SkinnedMesh, Uint16BufferAttribute } from 'three';
import { VRMSpringBoneJoint, type VRM } from '@pixiv/three-vrm';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadModel } from '../load-model.js';
import { companionModel } from '../model-fixture.js';
import { guessRoles } from '../roles.js';
import { guessPlan } from './guess.js';

describe('a plan for a model that brings none', () => {
  let vrm: VRM;
  beforeEach(async () => {
    vrm = (await loadModel(companionModel(), new AbortController().signal)).vrm!;
    for (const joint of [...vrm.springBoneManager!.joints]) vrm.springBoneManager!.deleteJoint(joint);
  });

  /** A tube whose sides hang on so many springs around her hips. */
  function wear(name: string, chains: number, carrier: 'hips' | 'head' = 'hips'): Bone[] {
    const node = vrm.humanoid.getRawBoneNode(carrier)!;
    const bones = Array.from({ length: chains }, (_, at) => Object.assign(new Bone(), { name: `${name} ${at}` }));
    node.add(...bones);
    for (const bone of bones) vrm.springBoneManager!.addJoint(new VRMSpringBoneJoint(bone, null));
    const geometry = new CylinderGeometry(0.1, 0.2, 0.3, 24, 4, true);
    const { count } = geometry.attributes.position!;
    geometry.setAttribute('skinIndex', new Uint16BufferAttribute(Array.from({ length: count * 4 }, (_, at) => (at % 4 ? 0 : (at / 4) % chains)), 4));
    geometry.setAttribute('skinWeight', new Float32BufferAttribute(Array.from({ length: count * 4 }, (_, at) => (at % 4 ? 0 : 1)), 4));
    const mesh = new SkinnedMesh(geometry, Object.assign(new MeshBasicMaterial(), { name }));
    vrm.scene.add(mesh);
    vrm.scene.updateMatrixWorld(true);
    mesh.bind(new Skeleton(bones), mesh.matrixWorld);
    return bones;
  }

  it('lets cloth and flesh swing that hang on springs, and takes these springs away', () => {
    const skirt = wear('Skirt_CLOTH', 6);
    const bust = wear('Breast_SKIN', 1);
    const hair = wear('Hair', 8, 'head');
    const plan = guessPlan(vrm, guessRoles(vrm.scene), 0.5)!;
    expect(plan.garments).toMatchObject([{ material: 'Skirt_CLOTH', loose: [{ nodes: skirt }], settings: { reach: 0.125 } }]);
    expect(plan.tissue?.nodes).toEqual(bust);
    expect(plan.hair).toMatchObject([{ material: 'Hair' }]);
    expect(plan.springs).toEqual([...bust, ...skirt]);
    expect(hair.some(bone => plan.springs.includes(bone))).toBe(false);
  });

  it('takes along what is sewn to a skirt, and counts chains whose first joint carries nothing', () => {
    const skirt = wear('Skirt_CLOTH', 4);
    const roots = skirt.map((bone) => {
      const root = new Bone();
      bone.parent!.add(root);
      root.add(bone);
      vrm.springBoneManager!.addJoint(new VRMSpringBoneJoint(root, bone));
      return root;
    });
    const trim = wear('Gold trim', 1);
    skirt[0]!.add(trim[0]!);
    const ribbon = wear('Ribbon_CLOTH', 1);
    const plan = guessPlan(vrm, guessRoles(vrm.scene), 1)!;
    expect(plan.garments.map(({ material }) => material)).toEqual(['Skirt_CLOTH']);
    expect(new Set(plan.springs)).toEqual(new Set([...skirt, ...roots]));
    const mesh = vrm.scene.children.find(child => child instanceof SkinnedMesh && (child.material as MeshBasicMaterial).name === 'Gold trim') as SkinnedMesh;
    mesh.skeleton.bones[0] = skirt[1]!;
    const sewn = guessPlan(vrm, guessRoles(vrm.scene), 1)!;
    expect(sewn.garments.map(({ material }) => material)).toEqual(['Skirt_CLOTH', 'Gold trim']);
    expect(sewn.springs).not.toContain(ribbon[0]);
  });

  it('leaves cords and figures without springs as they are', () => {
    wear('Cord_CLOTH', 1);
    expect(guessPlan(vrm, guessRoles(vrm.scene), 1)).toBeNull();
  });
});

describe('guessRoles', () => {
  it.each([
    ['N00_000_00_Body_00_SKIN', 'skin'], ['Tops_01_CLOTH', 'cloth'], ['FaceBrow_00_FACE', 'hair'], ['EyeIris_00_EYE', 'eye'], ['FaceMouth_00_FACE', 'teeth'],
    ['Wolf3D_Outfit_Top', 'cloth'], ['Wolf3D_Skin', 'skin'], ['Hair_mat', 'hair'], ['belt buckle', 'metal'], ['Material.003', 'cloth'],
  ])('takes %s for %s', (name, role) => {
    const mesh = new SkinnedMesh(undefined, Object.assign(new MeshBasicMaterial(), { name }));
    expect(guessRoles(mesh)).toEqual({ [name]: role });
  });
});
