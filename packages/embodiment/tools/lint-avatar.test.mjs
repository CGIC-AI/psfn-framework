// node --test lint-avatar.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const SPARSE = join(import.meta.dirname, '../sample/sparse');
/** Lints a copy of the sparse figure after something was done to it. */
function lint(change, ...options) {
  const folder = mkdtempSync(join(tmpdir(), 'avatar-'));
  try {
    cpSync(SPARSE, join(folder, 'one'), { recursive: true });
    change(join(folder, 'one'), folder);
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(import.meta.dirname, 'lint-avatar.mjs'), ...options, join(folder, 'one')], { encoding: 'utf8' });
    return { status, said: stdout + stderr };
  } finally { rmSync(folder, { recursive: true }); }
}

/** Changes what the figure says about itself, or its bytes, and lists the new file, so that only this is wrong. */
const exported = (change, touch = () => {}) => (one) => {
  const at = join(one, 'figure.vrm');
  const bytes = readFileSync(at);
  const size = bytes.readUInt32LE(12);
  const document = JSON.parse(bytes.subarray(20, 20 + size));
  const body = Buffer.from(bytes.subarray(20 + size));
  change(document);
  touch(document, body.subarray(8));
  const text = JSON.stringify(document);
  const head = Buffer.from(bytes.subarray(0, 20));
  const words = Buffer.from(text.padEnd(text.length + (4 - Buffer.byteLength(text) % 4) % 4));
  head.writeUInt32LE(20 + words.length + body.length, 8);
  head.writeUInt32LE(words.length, 12);
  const made = Buffer.concat([head, words, body]);
  writeFileSync(at, made);
  const list = join(one, 'avatar.json');
  const hash = data => createHash('sha256').update(data).digest('hex');
  writeFileSync(list, readFileSync(list, 'utf8').replace(hash(bytes), hash(made)));
};
const meshNode = ({ nodes }, name) => nodes.find(node => node.mesh !== undefined && node.name === name);
const boneNode = (document, name) => document.nodes[document.extensions.VRMC_vrm.humanoid.humanBones[name].node];

test('a whole package passes, with what the figure does without', () => {
  const { status, said } = lint(() => {});
  assert.equal(status, 0, said);
  assert.match(said, /without eye bones[\s\S]*without mouth shapes/u);
});

test('a changed byte, a path that leads out, a link, a missing list, and points on no bone or on too many do not', () => {
  for (const [change, why] of [
    [(one) => { const at = join(one, 'figure.vrm'); const bytes = readFileSync(at); bytes[bytes.length - 1] ^= 1; writeFileSync(at, bytes); }, /figure\.vrm: is not the file/u],
    [(one) => { const at = join(one, 'avatar.json'); writeFileSync(at, readFileSync(at, 'utf8').replaceAll('"sidecars/body.json"', '"../body.json"')); }, /avatar\.json\.files/u],
    [(one, folder) => { renameSync(join(one, 'figure.vrm'), join(folder, 'figure.vrm')); symlinkSync('../figure.vrm', join(one, 'figure.vrm')); }, /figure\.vrm: is a link/u],
    [(one) => { rmSync(join(one, 'avatar.json')); }, /avatar\.json: does not exist/u],
    [exported(({ meshes }) => { const { attributes } = meshes[0].primitives[0]; Object.assign(attributes, { JOINTS_1: attributes.JOINTS_0, WEIGHTS_1: attributes.WEIGHTS_0 }); }), /more than four joints/u],
    [exported(() => {}, ({ meshes, accessors, bufferViews }, body) => { const { byteOffset, byteStride = 16 } = bufferViews[accessors[meshes[0].primitives[0].attributes.WEIGHTS_0].bufferView]; body.fill(0, byteOffset, byteOffset + byteStride); }), /weights add up to 0/u],
  ]) {
    const { status, said } = lint(change);
    assert.equal(status, 1, said);
    assert.match(said, why);
  }
});

test('says how much a phone has to draw, for every outfit, and both samples stay below what it is given', () => {
  const both = spawnSync(process.execPath, [join(import.meta.dirname, 'lint-avatar.mjs'), '--phone', join(SPARSE, '..'), SPARSE], { encoding: 'utf8' });
  assert.equal(both.status, 0, both.stdout + both.stderr);
  const counts = [...both.stdout.matchAll(/(\d+) triangles (with jacket and dungarees|with dungarees and jacket|with jacket|with dungarees|as she is made)/gu)];
  assert.equal(counts.length, 5);
  for (const [, triangles] of counts) assert.ok(Number(triangles) > 15_000 && Number(triangles) <= 35_000, triangles);
  assert.match(both.stdout, /pictures of at most \d+ points on a side/u);
});

test('notes what an export got wrong, and refuses it only for a phone', () => {
  for (const [change, why] of [
    [exported((document) => { const { mesh, skin } = meshNode(document, 'Hair'); document.scenes[0].nodes.push(document.nodes.push({ name: 'Again', mesh, skin }, { name: 'Twice', mesh, skin }, { name: 'Thrice', mesh, skin }) - 1, document.nodes.length - 2, document.nodes.length - 3); }), /more than the 35000 triangles/u],
    [exported(() => {}, ({ images, bufferViews }, body) => { body.writeUInt32BE(4096, (bufferViews[images[0].bufferView].byteOffset ?? 0) + 16); }), /pictures larger than the 2048 points/u],
    [exported((document) => { meshNode(document, 'Hair').scale = [0.01, 0.01, 0.01]; }), /"Hair" is turned or scaled/u],
    [exported((document) => { const [one, other] = ['leftShoulder', 'rightShoulder'].map(name => boneNode(document, name)); [one.translation, other.translation] = [other.translation, one.translation]; for (const side of ['left', 'right']) for (const bone of ['UpperArm', 'LowerArm', 'Hand']) boneNode(document, side + bone).translation[0] *= -1; }), /her left hand is on her right/u],
    [exported((document) => { const { translation } = boneNode(document, 'leftHand'); [translation[0], translation[1]] = [0, -translation[0]]; const lower = boneNode(document, 'leftLowerArm').translation; [lower[0], lower[1]] = [0.02, -lower[0]]; }), /her arms are not spread/u],
    [exported(({ meshes, accessors }) => { for (const { primitives } of meshes) for (const { attributes } of primitives) { accessors[attributes.POSITION].min[1] += 0.2; } }), /her soles are 2\d\d mm above the ground/u],
    [exported((document) => { const { meta } = document.extensions.VRMC_vrm; meta.authors = []; }), /the metadata names no "authors"/u],
  ]) {
    const [noted, refused] = [lint(change), lint(change, '--phone')];
    assert.equal(noted.status, 0, noted.said);
    assert.match(noted.said, why);
    assert.equal(refused.status, 1, refused.said);
    assert.match(refused.said, why);
  }
});
