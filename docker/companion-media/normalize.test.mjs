import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { normalize } from './normalize.mjs';

const exec = promisify(execFile);

async function fixture(t, args) {
  const dir = await mkdtemp(join(tmpdir(), 'gallery-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const source = join(dir, 'upload');
  if (args) await exec('ffmpeg', ['-v', 'error', '-nostdin', '-cpucount', '2', ...args, source]);
  return { dir, source };
}

async function inspect(path) {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-of', 'json', '-show_entries',
    'stream=codec_type,codec_name,width,height,duration,nb_frames:format=duration,size', path]);
  return JSON.parse(stdout);
}

test('re-encodes a portrait movie from an extensionless upload, preserving its audio and complete timeline', async t => {
  const { source, dir } = await fixture(t, [
    '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:duration=2:rate=10',
    '-f', 'lavfi', '-i', 'sine=frequency=750:duration=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-f', 'mov',
  ]);
  const rotated = join(dir, 'rotated');
  await exec('ffmpeg', ['-v', 'error', '-display_rotation', '90', '-i', source, '-c', 'copy', '-f', 'mov', rotated]);
  for (const [bytes, width, height] of [[16 * 1024 * 1024, 1080, 1920], [600000, 720, 1280]]) {
    const { path, type } = await normalize(rotated, dir, { bytes, kind: 'auto' });
    assert.equal(type, 'video/mp4');
    const { streams: [video, audio], format } = await inspect(path);
    assert.ok(Number(format.size) <= bytes);
    assert.deepEqual([video.codec_name, video.width, video.height, audio.codec_name], ['h264', width, height, 'aac']);
    assert.equal(Number(video.nb_frames), 20);
    assert.ok(Math.abs(Number(video.duration) - 2) < 0.1);
    assert.ok(Math.abs(Number(audio.duration) - 2) < 0.1);
  }
});

test('keeps the end of a long clip with a small budget and no duration cutoff', async t => {
  const { source, dir } = await fixture(t, [
    '-f', 'lavfi', '-i', 'testsrc2=size=160x90:duration=125:rate=4',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-f', 'matroska',
  ]);
  const bytes = 950000;
  assert.ok((await stat(source)).size > bytes);
  const { path, type } = await normalize(source, dir, { bytes, kind: 'video' });
  const { streams: [video], format } = await inspect(path);
  assert.equal(type, 'video/mp4');
  assert.ok(Number(format.size) <= bytes);
  assert.ok(Math.abs(Number(video.duration) - 125) < 0.3);
});

test('probes an extensionless photo and returns a JPEG', async t => {
  const { source, dir } = await fixture(t, [
    '-f', 'lavfi', '-i', 'testsrc=size=1x1', '-frames:v', '1', '-c:v', 'png', '-f', 'image2', '-update', '1',
  ]);
  const { path, type } = await normalize(source, dir, { bytes: 512000, kind: 'auto' });
  assert.equal(type, 'image/jpeg');
  const [photo] = (await inspect(path)).streams;
  assert.deepEqual([photo.codec_name, photo.width, photo.height], ['mjpeg', 1, 1]);
  await assert.rejects(normalize(source, dir, { bytes: 1, kind: 'image' }), { code: 'TOO_LARGE' });
  assert.equal((await readdir(dir)).length, 2);
});

test('rejects unreadable bytes and external references without echoing private data', async t => {
  const { source, dir } = await fixture(t, [
    '-f', 'lavfi', '-i', 'testsrc2=size=160x90:duration=1', '-c:v', 'libx264', '-f', 'mov',
  ]);
  const input = join(dir, 'input');
  for (const bytes of ['not a movie', 'ffconcat version 1.0\nfile ' + source + '\n']) {
    await writeFile(input, bytes);
    await assert.rejects(normalize(input, dir, { bytes: 90000, kind: 'auto' }), { message: 'INVALID_MEDIA' });
  }
  const signal = AbortSignal.abort();
  await assert.rejects(normalize(source, dir, { bytes: 90000, signal }), { name: 'AbortError' });
  assert.deepEqual((await readdir(dir)).sort(), ['input', 'upload']);
});
