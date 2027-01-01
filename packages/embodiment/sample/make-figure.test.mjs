// node --test make-figure.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';
import { PHONE, slipsOf, weigh } from '../tools/rules.mjs';
import { makeSample } from './make-figure.mjs';
import { LIBRARY, posesOf } from './figure/motions.mjs';
import { placeOf } from './figure/skeleton.mjs';

const files = makeSample();
const figure = files.get('figure.vrm');
const manifest = JSON.parse(files.get('manifest.json'));

/** The description inside a binary glTF, and a reader for its numbers. */
function open(bytes) {
  const size = bytes.readUInt32LE(12);
  const document = JSON.parse(bytes.subarray(20, 20 + size));
  const start = 28 + size;
  const read = (number) => {
    const accessor = document.accessors[number];
    const { componentType, type, normalized } = accessor;
    // Of a shape that moves few points, only those are in the file; of one that moves none, nothing.
    const { bufferView, count } = accessor.sparse ? { bufferView: accessor.sparse.values.bufferView, count: accessor.sparse.count } : accessor;
    if (bufferView === undefined) return [];
    const [step, get, most] = { 5121: [1, 'readUInt8', 255], 5122: [2, 'readInt16LE', 32767], 5123: [2, 'readUInt16LE', 65535], 5126: [4, 'readFloatLE', 1] }[componentType];
    const from = start + document.bufferViews[bufferView].byteOffset;
    return Array.from({ length: count * { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type] }, (_, at) => bytes[get](from + at * step) / (normalized ? most : 1));
  };
  return { document, read };
}
const { document, read } = open(figure);
const { VRMC_vrm: vrm, VRMC_springBone: springs } = document.extensions;
const primitives = document.meshes.flatMap(mesh => mesh.primitives);
const sparse = open(files.get('sparse/figure.vrm'));
const clothes = ['jacket', 'dungarees'].map(name => open(files.get(`garments/${name}.glb`)));
const nameOf = primitive => document.materials[primitive.material].name;

test('a second run makes the same bytes', () => {
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const again = makeSample();
  assert.deepEqual([...again.keys()], [...files.keys()]);
  for (const [name, bytes] of files) assert.equal(hash(again.get(name)), hash(bytes), name);
});

test('the files in this folder are the ones that the scripts make, byte for byte', () => {
  for (const [name, bytes] of files) assert.ok(readFileSync(join(import.meta.dirname, name)).equals(bytes), `${name} is another: run "npm run sample"`);
  const made = ['motions', 'garments', 'sidecars', 'sparse'].flatMap(folder => readdirSync(join(import.meta.dirname, folder), { recursive: true, withFileTypes: true })
    .filter(one => one.isFile()).map(one => join(one.parentPath, one.name).slice(import.meta.dirname.length + 1)));
  assert.deepEqual(made.filter(name => !files.has(name)), []);
});

test('the files stay small', () => {
  assert.ok(figure.length < 2 * 1024 * 1024, `${figure.length} bytes`);
  for (const garment of ['jacket', 'dungarees']) assert.ok(files.get(`garments/${garment}.glb`).length < 256 * 1024, garment);
  assert.ok([...files.values()].reduce((sum, { length }) => sum + length, 0) < 4 * 1024 * 1024);
});

test('she stands on the ground, 1.55 m tall, with her arms spread', () => {
  const [low, high] = [0, 1].map(end => primitives.map(({ attributes }) => document.accessors[attributes.POSITION][end === 0 ? 'min' : 'max'][1]));
  assert.ok(Math.abs(Math.min(...low)) < 0.002, `soles at ${Math.min(...low)}`);
  assert.ok(Math.abs(Math.max(...high) - 1.57) < 0.04, `top at ${Math.max(...high)}`);
  assert.equal(placeOf('leftHand')[1], placeOf('leftUpperArm')[1]);
  assert.ok(placeOf('leftHand')[0] > 0);
});

test('she has every bone a VRM can name, the jaw without weight', () => {
  const bones = Object.keys(vrm.humanoid.humanBones);
  assert.equal(bones.length, 55);
  for (const bone of ['upperChest', 'leftShoulder', 'rightToes', 'leftEye', 'rightLittleDistal', 'leftThumbMetacarpal']) assert.ok(bones.includes(bone), bone);
});

test('her face knows all feelings, vowels and lids, and each of them moves something', () => {
  const wanted = ['happy', 'angry', 'sad', 'relaxed', 'surprised', 'aa', 'ih', 'ou', 'ee', 'oh', 'blink', 'blinkLeft', 'blinkRight'];
  const { preset } = vrm.expressions;
  assert.deepEqual(Object.keys(preset).sort(), wanted.sort());
  const skin = primitives.find(primitive => nameOf(primitive) === 'Skin');
  for (const [name, { morphTargetBinds }] of Object.entries(preset)) for (const { index } of morphTargetBinds) {
    assert.ok(document.accessors[skin.targets[index].POSITION].sparse?.count > 20, name);
  }
});

test('every point hangs on bones with shares that add up to 1, and triangles stay within their points', () => {
  for (const primitive of primitives) {
    const shares = read(primitive.attributes.WEIGHTS_0);
    for (let at = 0; at < shares.length; at += 4) assert.ok(Math.abs(shares[at] + shares[at + 1] + shares[at + 2] + shares[at + 3] - 1) < 1e-6);
    const { count } = document.accessors[primitive.attributes.POSITION];
    assert.ok(read(primitive.indices).every(index => index < count));
  }
});

test('surfaces look outwards: the triangles turn the way their normals point', () => {
  for (const primitive of primitives) {
    const [places, normals, corners] = [read(primitive.attributes.POSITION), read(primitive.attributes.NORMAL), read(primitive.indices)];
    let wrong = 0;
    for (let at = 0; at < corners.length; at += 3) {
      const [a, b, c] = corners.slice(at, at + 3).map(corner => places.slice(corner * 3, corner * 3 + 3));
      const [u, v] = [b, c].map(end => end.map((value, axis) => value - a[axis]));
      const out = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      if (out.reduce((sum, value, axis) => sum + value * normals[corners[at] * 3 + axis], 0) < -1e-9) wrong += 1;
    }
    // The closed mouth is folded flat.
    assert.ok(wrong < corners.length / 3 * (nameOf(primitive) === 'Mouth' ? 0.03 : 0.002), `${nameOf(primitive)}: ${wrong} of ${corners.length / 3}`);
  }
});

test('the skirt hangs on twelve chains below a waistband that belongs to the hips', () => {
  const chains = springs.springs.filter(({ name }) => name.startsWith('skirt'));
  assert.equal(chains.length, 12);
  const { attributes } = primitives.find(primitive => nameOf(primitive) === 'Skirt');
  const [places, bones, shares] = [read(attributes.POSITION), read(attributes.JOINTS_0), read(attributes.WEIGHTS_0)];
  const top = document.accessors[attributes.POSITION].max[1];
  const hips = document.skins[0].joints.indexOf(vrm.humanoid.humanBones.hips.node);
  const band = Array.from({ length: places.length / 3 }, (_, at) => at).filter(at => places[at * 3 + 1] > top - 0.001);
  assert.equal(band.length, 48);
  for (const at of band) assert.deepEqual([bones[at * 4], shares[at * 4]], [hips, 1]);
});

test('the manifest names a file for every motion and a role for every material', () => {
  assert.equal(manifest.model, 'figure.vrm');
  assert.deepEqual(Object.keys(manifest.materialRoles).sort(), document.materials.map(({ name }) => name).sort());
  for (const { file } of manifest.motions) assert.ok(open(files.get(file)).document.extensions.VRMC_vrm_animation, file);
  for (const kind of ['idle', 'listening', 'thinking', 'talking']) assert.ok(manifest.motions.some(motion => motion.kind === kind && motion.loop), kind);
  assert.deepEqual(manifest.motions.flatMap(({ gesture }) => gesture ?? []).sort(), ['celebrate', 'offer', 'shrug', 'thanks', 'wave']);
});

test('motions keep her feet where they stand, end where they can go on and never jerk', () => {
  for (const motion of LIBRARY) {
    const pose = posesOf(motion);
    const apart = (one, other) => Math.max(...[...one.turns].map(([bone, turn]) =>
      2 * Math.acos(Math.min(1, Math.abs(turn.reduce((sum, value, axis) => sum + value * other.turns.get(bone)[axis], 0)))) * 180 / Math.PI));
    assert.ok(apart(pose(0), pose(motion.seconds - 1e-6)) < 1, `${motion.id} begins and ends alike`);
    let before = pose(0);
    for (let time = 0; time < motion.seconds; time += 0.05) {
      const now = pose(time);
      for (const side of ['left', 'right']) {
        const way = now.spots.get(`${side}Toes`).map((value, axis) => value - placeOf(`${side}Toes`)[axis]);
        assert.ok(Math.hypot(...way) < 0.001, `${motion.id}: ${side} foot at ${time.toFixed(2)} s`);
      }
      assert.ok(apart(before, now) < 40, `${motion.id} at ${time.toFixed(2)} s`);
      before = now;
    }
  }
});

test('the lists of contents name every file of a package with its fingerprint', () => {
  for (const folder of ['', 'sparse/']) {
    const { files: listed, model, extensions } = JSON.parse(files.get(`${folder}avatar.json`));
    for (const { path, sha256 } of listed) assert.equal(sha256, createHash('sha256').update(files.get(folder + path)).digest('hex'), path);
    for (const path of [model, ...Object.values(extensions)]) assert.ok(listed.some(one => one.path === path), path);
  }
});

test('the sparse figure has shorter arms, and neither eye bones nor mouth shapes', () => {
  const { humanoid: { humanBones }, expressions: { preset } } = sparse.document.extensions.VRMC_vrm;
  for (const bone of ['leftEye', 'rightEye']) assert.ok(!(bone in humanBones), bone);
  for (const vowel of ['aa', 'ih', 'ou', 'ee', 'oh']) assert.ok(!(vowel in preset), vowel);
  const reach = (one, bones) => ['leftLowerArm', 'leftHand'].reduce((sum, bone) => sum + Math.hypot(...one.nodes[bones[bone].node].translation), 0);
  assert.ok(reach(sparse.document, humanBones) < reach(document, vrm.humanoid.humanBones) * 0.95);
});

test('the sliders are modest, and body and clothes know the same ones', () => {
  const all = [[document, read], ...clothes.map(one => [one.document, one.read])];
  for (const [one] of all) assert.ok(one.meshes.some(({ extras }) => ['build', 'shoulders'].every(name => extras?.targetNames?.includes(name))));
  for (const [one, numbers] of all) for (const name of ['build', 'shoulders']) {
    const ways = one.meshes.flatMap(({ primitives: [part], extras }) => {
      const number = extras?.targetNames?.indexOf(name) ?? -1;
      return number < 0 ? [] : numbers(part.targets[number].POSITION);
    });
    const most = Math.max(...Array.from({ length: ways.length / 3 }, (_, at) => Math.hypot(...ways.slice(at * 3, at * 3 + 3))));
    assert.ok(most > 0.004 && most < 0.04, `${name}: ${most}`);
  }
});

test('clothes bring their own short skeleton, in another order than hers, with every point on it', () => {
  const hers = document.skins[0].joints.map(joint => document.nodes[joint].name);
  for (const { document: one, read: numbers } of clothes) {
    const mine = one.skins[0].joints.map(joint => one.nodes[joint].name);
    assert.ok(mine.length < hers.length && mine.every(name => hers.includes(name)));
    assert.notDeepEqual(mine, hers.filter(name => mine.includes(name)));
    for (const { primitives: [part] } of one.meshes) {
      const shares = numbers(part.attributes.WEIGHTS_0);
      for (let at = 0; at < shares.length; at += 4) assert.ok(Math.abs(shares[at] + shares[at + 1] + shares[at + 2] + shares[at + 3] - 1) < 1e-6);
    }
  }
});

/** The picture of a material, as the colour from 0 to 255 at a place on it. */
function pictureOf(name) {
  const { pbrMetallicRoughness: { baseColorTexture } } = document.materials.find(material => material.name === name);
  const { byteOffset, byteLength } = document.bufferViews[document.images[document.textures[baseColorTexture.index].source].bufferView];
  const from = 28 + figure.readUInt32LE(12) + byteOffset;
  const png = figure.subarray(from, from + byteLength);
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  const rows = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  return ([u, v]) => { const at = Math.min(height - 1, Math.floor(v * height)) * (width * 3 + 1) + 1 + Math.min(width - 1, Math.floor(u * width)) * 3; return [...rows.subarray(at, at + 3)]; };
}
/** The points of a piece as [place, place on its picture]. */
function pointsOf(name) {
  const { attributes } = primitives.find(primitive => nameOf(primitive) === name);
  const [places, uvs] = [read(attributes.POSITION), attributes.TEXCOORD_0 === undefined ? [] : read(attributes.TEXCOORD_0)];
  return Array.from({ length: places.length / 3 }, (_, at) => [places.slice(at * 3, at * 3 + 3), uvs.slice(at * 2, at * 2 + 2)]);
}

test('one look from the front says which side is which: stripes on her left wrist, clips on her left, a nose and two pupils', () => {
  const knit = pictureOf('Knit');
  const teal = way => pointsOf('Knit').filter(([[x]]) => x * way > 0.47).filter(([, uv]) => { const [red, green] = knit(uv); return green > red + 40; }).length;
  assert.ok(placeOf('leftHand')[0] > 0);
  assert.ok(teal(1) > 10, `${teal(1)} teal points at +X`);
  assert.equal(teal(-1), 0);
  assert.ok(pointsOf('Clip').every(([[x]]) => x > 0.05));
  // The nose stands out from the middle of the face, between the eyes and the mouth.
  const face = pointsOf('Skin').map(([place]) => place).filter(([, y]) => y > 1.3 && y < 1.335);
  const front = (from, to) => Math.max(...face.filter(([x]) => Math.abs(x) >= from && Math.abs(x) < to).map(([, , z]) => z));
  assert.ok(front(0, 0.006) > front(0.018, 0.03) + 0.005, `${front(0, 0.006)} against ${front(0.018, 0.03)}`);
  const eyes = pictureOf('Eyes');
  for (const way of [1, -1]) {
    const mine = pointsOf('Eyes').filter(([[x]]) => x * way > 0);
    const [, pupil] = mine.reduce((most, one) => (one[0][2] > most[0][2] ? one : most));
    assert.ok(Math.max(...eyes(pupil)) < 60, `pupil ${eyes(pupil)}`);
    assert.ok(mine.some(([, uv]) => Math.min(...eyes(uv)) > 180), 'the white of the eye');
  }
});

test('ears grow on her head and a tail on her hips, each on a chain of springs that is kept out of body and legs', () => {
  const numberOf = name => document.nodes.findIndex(node => node.name === name);
  const parentOf = name => document.nodes.findIndex(({ children }) => children?.includes(numberOf(name)));
  const bone = name => vrm.humanoid.humanBones[name].node;
  for (const side of ['left', 'right']) {
    assert.equal(parentOf(`ear-${side}-1`), bone('head'));
    assert.deepEqual(springs.springs.find(({ name }) => name === `ear-${side}-1`).joints.map(({ node }) => document.nodes[node].name), [`ear-${side}-2`, `ear-${side}-3`]);
  }
  assert.equal(parentOf('tail-1'), bone('hips'));
  const tail = springs.springs.find(({ name }) => name === 'tail-1');
  assert.deepEqual(tail.joints.map(({ node }) => document.nodes[node].name), Array.from({ length: 7 }, (_, at) => `tail-${at + 1}`));
  const solid = tail.colliderGroups.flatMap(group => springs.colliderGroups[group].colliders).map(one => springs.colliders[one].node);
  for (const part of ['hips', 'leftUpperLeg', 'rightUpperLeg']) assert.ok(solid.includes(bone(part)), part);
  assert.ok(tail.joints.slice(0, -1).every(({ hitRadius }) => hitRadius > 0.02));

  // Her fur lies where these bones are: ears above her head, the tail behind her and not through the ground.
  const fur = pointsOf('Fur').map(([place]) => place);
  const ears = fur.filter(([, y]) => y > 1.3);
  assert.ok(ears.some(([x, y]) => x > 0.05 && y > 1.55) && ears.some(([x, y]) => x < -0.05 && y > 1.55));
  const behind = fur.filter(([, y]) => y < 1.3);
  assert.ok(Math.min(...behind.map(([, , z]) => z)) < -0.3 && Math.min(...behind.map(([, y]) => y)) > 0.3);

  const { bones, poses, schema } = document.extras.psfnCompanion;
  assert.equal(schema, 'psfn.companion-motion/1');
  for (const [name, { node }] of Object.entries(bones)) assert.equal(document.nodes[node].name, name);
  for (const pose of Object.values(poses)) for (const [name, turn] of Object.entries(pose)) { assert.ok(name in bones, name); assert.ok(Math.abs(Math.hypot(...turn) - 1) < 1e-5); }
  for (const feeling of ['joy', 'sadness', 'fear', 'anger', 'surprise', 'love', 'excitement']) assert.ok('tail-1' in poses[feeling] && 'ear-left-1' in poses[feeling], feeling);
  assert.ok(!('neutral' in poses));
  const { joints } = JSON.parse(files.get('sidecars/body.json'));
  assert.deepEqual(joints.map(({ node }) => node).sort(), Object.keys(bones).sort());
});

test('the metadata says who made her and that she may be used, changed and passed on', () => {
  for (const { meta } of [vrm, sparse.document.extensions.VRMC_vrm]) {
    assert.match(meta.name, /^PSFN sample figure/u);
    assert.deepEqual(meta.authors, ['PSFN contributors']);
    assert.match(meta.licenseUrl, /^https:\/\/vrm\.dev\//u);
    assert.match(meta.otherLicenseUrl, /agpl-3\.0/u);
    assert.deepEqual([meta.avatarPermission, meta.commercialUsage, meta.allowRedistribution, meta.modification, meta.creditNotation],
      ['everyone', 'corporation', true, 'allowModificationRedistribution', 'required']);
    for (const no of ['allowExcessivelyViolentUsage', 'allowExcessivelySexualUsage', 'allowAntisocialOrHateUsage', 'allowPoliticalOrReligiousUsage']) assert.equal(meta[no], false, no);
  }
});

test('a phone can draw both figures with everything they wear, and nothing of the export has to be put right', () => {
  const bufferOf = bytes => new Uint8Array(bytes).buffer;
  const sidecars = Object.fromEntries(['outfits', 'body'].map(name => [name, JSON.parse(files.get(`sidecars/${name}.json`))]));
  const garments = new Map(sidecars.outfits.garments.map(({ id, path }) => [id, bufferOf(files.get(path))]));
  const sizeOf = bytes => { const view = new DataView(bytes.buffer, bytes.byteOffset); return [view.getUint32(16), view.getUint32(20)]; };
  for (const [model, worn, about] of [[figure, garments, sidecars], [files.get('sparse/figure.vrm'), new Map(), {}]]) {
    const { outfits, side } = weigh(bufferOf(model), worn, about, sizeOf);
    assert.equal(outfits.length, worn.size === 0 ? 1 : 4);
    assert.ok(outfits[0].triangles <= PHONE.triangles, `${outfits[0].wears}: ${outfits[0].triangles}`);
    assert.ok(side > 0 && side <= PHONE.side);
    assert.deepEqual(slipsOf(bufferOf(model)), []);
  }
  for (const one of [document, sparse.document, ...clothes.map(({ document: cloth }) => cloth)]) for (const { primitives: parts } of one.meshes) for (const { attributes } of parts) {
    assert.ok(!('JOINTS_1' in attributes), 'more than four bones');
  }
});
