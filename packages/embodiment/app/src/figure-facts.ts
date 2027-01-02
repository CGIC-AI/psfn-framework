import { descriptionOf, inside, type Json } from './model-notes.js';

/** What a model file brings along, in numbers. */
export interface ModelFacts {
  /** Joints that are named as parts of a person. */
  readonly joints: number;
  /** Feelings and mouth shapes that change something, and those that are only named. */
  readonly expressions: number;
  readonly empty: number;
  readonly gaze: 'bones' | 'shapes' | 'none';
  readonly springs: number;
  /** Shapes of its meshes that can be blended. */
  readonly morphs: number;
}

const many = (value: unknown): number => (Array.isArray(value) ? value.length : 0);
const values = (value: Json): readonly Json[] => Object.values(value).filter((one): one is Json => typeof one === 'object' && one !== null);
const listed = (value: unknown): readonly Json[] => (Array.isArray(value) ? value as readonly Json[] : []);

/** Reads it from the description of a GLB, of the first VRM format as well as of the second. */
export function factsOf(data: ArrayBuffer): ModelFacts {
  const file = descriptionOf(data);
  const [now, old] = [inside(file, 'extensions', 'VRMC_vrm'), inside(file, 'extensions', 'VRM')];
  const isOld = Object.keys(now).length === 0;
  const expressions = isOld ? listed(inside(old, 'blendShapeMaster').blendShapeGroups)
    : [...values(inside(now, 'expressions', 'preset')), ...values(inside(now, 'expressions', 'custom'))];
  const working = expressions.filter(one => ['binds', 'materialValues', 'morphTargetBinds', 'materialColorBinds', 'textureTransformBinds'].some(key => many(one[key]) > 0)).length;
  const gaze = isOld ? inside(old, 'firstPerson').lookAtTypeName : inside(now, 'lookAt').type;
  return {
    joints: isOld ? many(inside(old, 'humanoid').humanBones) : values(inside(now, 'humanoid', 'humanBones')).length,
    expressions: working, empty: expressions.length - working,
    gaze: gaze === 'bone' || gaze === 'Bone' ? 'bones' : gaze === 'expression' || gaze === 'BlendShape' ? 'shapes' : 'none',
    springs: isOld ? many(inside(old, 'secondaryAnimation').boneGroups) : many(inside(file, 'extensions', 'VRMC_springBone').springs),
    morphs: listed(file.meshes).reduce((sum, mesh) => sum + Math.max(0, ...listed(mesh.primitives).map(one => many(one.targets))), 0),
  };
}
