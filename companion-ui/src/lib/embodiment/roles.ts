import { Mesh, type Material, type Object3D } from 'three';

/** What materials are usually called. The first that fits counts; whatever fits none is taken for cloth. */
const WORDS: readonly (readonly [role: string, word: RegExp])[] = [
  ['teeth', /teeth|tooth|tongue|mouth|歯|舌|口/iu],
  ['eye', /eye(?!brow|lash|line)|iris|pupil|cornea|sclera|目|瞳/iu],
  ['hair', /hair|brow|lash|eyeline|ponytail|bangs|髪|眉|睫/iu],
  ['fur', /fur\b|fluff|(?<!de)tail|animal.?ear|尻尾|耳毛/iu],
  ['skin', /skin|body|(?<!sur)face|head|\bears?\b|nail|肌|顔|体/iu],
  ['metal', /metal|gold|silver|steel|chrome|buckle|zipper|金具/iu],
];
const CLOTH = /cloth|outfit|dress|skirt|shirt|tops|bottoms|shoe|onepiece|服/iu;

/** The name of what a mesh is drawn with. A cartoon outline comes as a second material behind the first. */
export const materialOf = (mesh: Mesh): string => ([mesh.material].flat() as Material[])[0]?.name ?? '';

/** Says what each material of a model is that came without such a list, from how it is called. */
export function guessRoles(root: Object3D): Readonly<Record<string, string>> {
  const roles: Record<string, string> = {};
  root.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    // Exporters write words together: `Body_00_SKIN`, `Outfit_Top`.
    for (const { name } of [object.material].flat() as Material[]) {
      const words = name.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').replace(/_/gu, ' ');
      roles[name] = CLOTH.test(words) ? 'cloth' : WORDS.find(([, word]) => word.test(words))?.[0] ?? 'cloth';
    }
  });
  return roles;
}
