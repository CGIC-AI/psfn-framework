/**
 * What the linter says about a package beyond whether the engine opens it: how much a phone has to draw of her, and what an
 * export from a modelling program easily gets wrong. `blender-check.py` asks the same of a scene before it is exported.
 * Points on no bone, or on more than four, need no rule here: the engine refuses such a file.
 */
/** What a phone is given to draw: triangles of her with everything she wears, and points on a side of a picture. */
export const PHONE = { triangles: 35_000, side: 2_048 };
/** How far from the ground her soles may be, in metres. */
const GROUND = 0.01;

const KINDS = { 5121: [1, 'getUint8', 255], 5123: [2, 'getUint16', 65_535], 5125: [4, 'getUint32', 1], 5126: [4, 'getFloat32', 1] };
const WIDTHS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

/** The description in a binary glTF, a reader for its numbers, and the bytes of its pictures. */
export function openGlb(data) {
  const view = new DataView(data);
  const size = view.getUint32(12, true);
  const document = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, size)));
  const body = 28 + size;
  const numbers = (index) => {
    const { bufferView, byteOffset = 0, componentType, type, count, normalized } = document.accessors[index];
    const [bytes, get, whole] = KINDS[componentType];
    const { byteOffset: from = 0, byteStride = bytes * WIDTHS[type] } = document.bufferViews[bufferView];
    return Array.from({ length: count }, (_, row) => Array.from({ length: WIDTHS[type] }, (__, lane) =>
      view[get](body + from + byteOffset + row * byteStride + lane * bytes, true) / (normalized ? whole : 1)));
  };
  const pictures = (document.images ?? []).flatMap(({ bufferView }) => {
    if (bufferView === undefined) return [];
    const { byteOffset = 0, byteLength } = document.bufferViews[bufferView];
    return [new Uint8Array(data, body + byteOffset, byteLength)];
  });
  return { document, numbers, pictures };
}

/** Each piece of a model that is drawn with one material, as places and corners. Compressed pieces only know how many corners they have. */
function piecesOf({ document, numbers }) {
  return document.nodes.flatMap(({ mesh }) => (mesh === undefined ? [] : document.meshes[mesh].primitives)).map(({ material, attributes, indices }) => {
    const count = document.accessors[indices ?? attributes.POSITION].count / 3;
    const readable = [indices, attributes.POSITION].every(one => one === undefined || (document.accessors[one].bufferView !== undefined && !document.bufferViews[document.accessors[one].bufferView].extensions));
    return { material: document.materials?.[material]?.name ?? '', count, places: readable ? numbers(attributes.POSITION) : null, corners: readable && indices !== undefined ? numbers(indices).flat() : null };
  });
}

/** How many triangles are left when what lies in these regions is hidden. One on the border stays, as in the engine. */
function shown({ material, count, places, corners }, regions) {
  const mine = regions.filter(region => region.material === material);
  if (mine.length === 0) return count;
  if (mine.some(({ within }) => !within)) return 0;
  if (!places) return count;
  const boxes = mine.map(({ within }) => within);
  let left = 0;
  for (let triangle = 0; triangle < count; triangle += 1) {
    const three = [0, 1, 2].map(corner => places[corners ? corners[triangle * 3 + corner] : triangle * 3 + corner]);
    if (!boxes.some(within => within.some(({ from, to }) => three.every(place => place.every((value, axis) => value >= from[axis] && value <= to[axis]))))) left += 1;
  }
  return left;
}

/** Everything she can wear at once: at most one garment for each slot. */
const outfitsOf = garments => [...new Set(garments.map(({ slot }) => slot))]
  .reduce((all, slot) => all.flatMap(worn => [worn, ...garments.filter(one => one.slot === slot).map(one => [...worn, one])]), [[]]);

/** The visible triangles of each outfit, most first, and the longest side of any picture. `sizeOf` measures a picture. */
export function weigh(model, garments, sidecars, sizeOf) {
  const opened = openGlb(model);
  const pieces = piecesOf(opened);
  const worn = new Map([...garments].map(([id, data]) => { const one = openGlb(data); return [id, { one, count: piecesOf(one).reduce((sum, { count }) => sum + count, 0) }]; }));
  const outfits = outfitsOf(sidecars.outfits?.garments ?? []).map((list) => {
    const covered = new Set(list.flatMap(({ covers }) => covers));
    const regions = (sidecars.body?.regions ?? []).filter(({ id }) => covered.has(id));
    return { wears: list.map(({ id }) => id), triangles: [...pieces.map(piece => shown(piece, regions)), ...list.map(({ id }) => worn.get(id).count)].reduce((sum, one) => sum + one, 0) };
  }).sort((a, b) => b.triangles - a.triangles);
  const side = Math.max(0, ...[opened, ...[...worn.values()].map(({ one }) => one)].flatMap(({ pictures }) => pictures).flatMap(bytes => sizeOf(bytes) ?? [Infinity]));
  return { outfits, side };
}

/** What an export leaves wrong although the file is valid, as sentences. Only for VRM 1.0, which faces +Z and stands at the origin. */
export function slipsOf(model) {
  const { document } = openGlb(model);
  const vrm = document.extensions?.VRMC_vrm;
  if (!vrm) return [];
  const slips = [];
  const parents = new Map(document.nodes.flatMap(({ children = [] }, above) => children.map(child => [child, above])));
  const placeOf = (node) => { const at = [0, 0, 0]; for (let one = node; one !== undefined; one = parents.get(one)) (document.nodes[one].translation ?? [0, 0, 0]).forEach((value, axis) => { at[axis] += value; }); return at; };
  const straight = ({ rotation = [0, 0, 0, 1], scale = [1, 1, 1] }) => Math.abs(rotation[3]) > 0.9999 && scale.every(value => Math.abs(value - 1) < 0.001);
  for (const { name, mesh, ...node } of document.nodes) if (mesh !== undefined && !straight(node)) slips.push(`"${name}" is turned or scaled. Apply rotation and scale before you bind it`);
  const bones = vrm.humanoid?.humanBones ?? {};
  const at = bone => (bones[bone] ? placeOf(bones[bone].node) : null);
  const turned = Object.values(bones).some(({ node }) => document.nodes[node].rotation);
  if (!turned) {
    const [left, right] = [at('leftHand'), at('rightHand')];
    if (left && right && !(left[0] > right[0])) slips.push('her left hand is on her right. She has to face +Z, with her left at +X');
    const [shoulder, wrist] = [at('leftUpperArm'), at('leftHand')];
    if (shoulder && wrist && Math.abs(wrist[1] - shoulder[1]) > 0.35 * Math.abs(wrist[0] - shoulder[0])) slips.push('her arms are not spread. Export her in the T-pose');
  }
  const lows = document.meshes.flatMap(({ primitives }) => primitives.map(({ attributes }) => document.accessors[attributes.POSITION].min?.[1])).filter(Number.isFinite);
  const low = Math.min(...lows);
  if (Math.abs(low) > GROUND) slips.push(`her soles are ${Math.round(low * 1000)} mm above the ground`);
  const meta = vrm.meta ?? {};
  for (const [name, missing] of [['name', !meta.name], ['authors', !(meta.authors?.length > 0)], ['licenseUrl', !meta.licenseUrl]]) if (missing) slips.push(`the metadata names no "${name}"`);
  return slips;
}
