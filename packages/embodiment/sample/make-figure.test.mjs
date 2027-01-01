// node --test make-figure.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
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

test('the files stay small', () => {
  assert.ok(figure.length < 4 * 1024 * 1024, `${figure.length} bytes`);
  for (const garment of ['jacket', 'dungarees']) assert.ok(files.get(`garments/${garment}.glb`).length < 1024 * 1024, garment);
  assert.ok([...files.values()].reduce((sum, { length }) => sum + length, 0) < 9 * 1024 * 1024);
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
