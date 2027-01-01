/** Writes skeletons, surfaces and materials into a binary glTF, for her and for clothes that she can change into. */
import { sub } from './math.mjs';

export const round = values => values.map(value => Math.round(value * 1e6) / 1e6);
const children = list => (list.length > 0 ? { children: list } : {});
const lanes = (list, pick) => [0, 1, 2, 3].map(lane => (list[lane] ? pick(list[lane]) : 0));
/** Shares in steps of a byte that still add up to 1. */
function whole(list) {
  const steps = list.map(([bone, share]) => [bone, Math.round(share * 255)]);
  steps[0][1] += 255 - steps.reduce((sum, [, share]) => sum + share, 0);
  return steps.map(([bone, share]) => [bone, share / 255]);
}

/** Bones as [name, parent, place]: their nodes, their numbers by name, and the skin that hangs on them. */
export function skeletonOf(pack, bones) {
  const numbers = new Map(bones.map(([name], at) => [name, at]));
  const places = new Map(bones.map(([name, , place]) => [name, place]));
  const nodes = bones.map(([name, parent, place]) => ({
    name, translation: round(sub(place, places.get(parent) ?? [0, 0, 0])), ...children(bones.flatMap(([, above], at) => (above === name ? [at] : []))),
  }));
  const skin = { joints: bones.map((_, at) => at), skeleton: numbers.get('hips'), inverseBindMatrices: pack.floats(bones.flatMap(([, , [x, y, z]]) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -x, -y, -z, 1]), 'MAT4') };
  return { nodes, numbers, skin };
}

/** Collects materials with their pictures. */
export function palette(pack) {
  const images = [];
  const materials = [];
  return {
    images, materials,
    /** The number of a new material. */
    add(name, { picture, color, metallic = 0, doubleSided = false }, rough) {
      materials.push({
        name, ...(doubleSided && { doubleSided }),
        pbrMetallicRoughness: {
          ...(color && { baseColorFactor: [...round(color), 1] }), ...(picture && { baseColorTexture: { index: images.length } }),
          metallicFactor: metallic, roughnessFactor: rough,
        },
      });
      if (picture) images.push({ name, mimeType: 'image/png', bufferView: pack.picture(picture) });
      return materials.length - 1;
    },
    document: () => ({
      materials, images, textures: images.map((_, source) => ({ source, sampler: 0 })), samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }],
    }),
  };
}

export const geometryOf = (pack, part, numbers) => ({
  attributes: {
    POSITION: pack.floats(part.positions.flat(), 'VEC3', true, 34962), NORMAL: pack.floats(part.normals.flat(), 'VEC3', false, 34962),
    ...(part.colors && { COLOR_0: pack.shares(part.colors.flatMap(one => [...one, 1]), 'VEC4') }),
    ...(part.uvs && { TEXCOORD_0: pack.floats(part.uvs.flat(), 'VEC2', false, 34962) }),
    JOINTS_0: pack.joints(part.weights.flatMap(list => lanes(list, ([bone]) => numbers.get(bone)))),
    WEIGHTS_0: pack.shares(part.weights.flatMap(list => lanes(whole(list), ([, share]) => share)), 'VEC4'),
  },
  indices: pack.indices(part.indices),
});

/** Shape keys from functions that say where a place goes. */
export const movesOf = (pack, { positions }, shapes) => Object.values(shapes).map(move => ({ POSITION: pack.moves(positions.flatMap(place => round(move(place)))) }));
/** What a mesh with these shape keys has to say about them. */
export const keyed = names => ({ extras: { targetNames: names }, weights: names.map(() => 0) });
