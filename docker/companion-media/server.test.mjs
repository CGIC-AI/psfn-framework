import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createMediaServer } from './server.mjs';

const headers = { 'content-type': 'application/octet-stream', 'x-psfn-media': 'auto', 'x-psfn-bytes': '256' };
const id = 'e'.repeat(64);
const chunk = Buffer.alloc(8 * 1024 ** 2, 1);
const last = Buffer.from('end');
const total = chunk.length + last.length;
function range(offset, size, length = total) {
  return { 'x-psfn-upload': id, 'content-range': 'bytes ' + offset + '-' + (offset + size - 1) + '/' + length };
}

async function fixture(t, convert, options) {
  const root = await mkdtemp(join(tmpdir(), 'media-test-'));
  const server = createMediaServer({ root, convert, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const stopped = once(server, 'close');
    server.stop();
    await stopped;
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const host = 'http://127.0.0.1:' + server.address().port;
  const url = host + '/companion-ui/prepare-media';
  const send = (body = last, extra = {}, signal) => fetch(url, {
    method: 'POST', headers: { ...headers, ...extra }, body, signal,
  });
  const count = async () => (await readdir(root)).length;
  async function until(expected) {
    for (let i = 0; i < 100 && await count() !== expected; i++) await wait(10);
    assert.equal(await count(), expected);
  }
  return { host, url, send, until };
}

test('one file is private, bounded and gone before the response is received', async t => {
  const { send, until } = await fixture(t, async (source, directory, { kind, bytes }) => {
    assert.equal(kind, 'auto');
    assert.equal(bytes, 256);
    assert.equal((await stat(directory)).mode & 0o077, 0);
    assert.equal((await stat(source)).mode & 0o077, 0);
    assert.deepEqual(await readFile(source), last);
    const path = join(directory, 'result');
    await writeFile(path, 'jpeg');
    return { type: 'image/jpeg', path };
  });
  const result = await send();
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-length'), '4');
  assert.equal(result.headers.get('content-type'), 'image/jpeg');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(await result.text(), 'jpeg');
  await until(0);
});

test('malformed requests and unsupported methods do not create files', async t => {
  const { send, url, until } = await fixture(t, t.mock.fn());
  assert.equal((await fetch(url)).status, 404);
  for (const invalid of [
    { 'x-psfn-media': 'music' }, { 'x-psfn-bytes': '0' }, { 'x-psfn-bytes': '16777217' },
    { 'content-type': 'text/plain' }, { 'content-encoding': 'gzip' }, { 'x-psfn-upload': id },
    { 'content-range': 'bytes 0-2/3' }, { ...range(0, 3), 'x-psfn-upload': '../x' },
    range(0, 2), range(0, 3), range(1, 3, 4), range(0, 3, 2),
  ]) assert.equal((await send(last, invalid)).status, 400);
  const req = request(url, { method: 'POST', headers });
  req.write(last);
  req.end();
  const [res] = await once(req, 'response');
  res.resume();
  assert.equal(res.statusCode, 400);
  assert.equal((await send(last, range(2 ** 31, 3, 2 ** 31 + 3))).status, 413);
  await until(0);
});

test('contiguous pieces assemble once, with duplicate retries and no cross-session mixing', async t => {
  const convert = t.mock.fn(async (source, directory) => {
    assert.deepEqual(await readFile(source), Buffer.concat([chunk, last]));
    const path = join(directory, 'result');
    await writeFile(path, 'mp4');
    return { type: 'video/mp4', path };
  });
  const { send, until } = await fixture(t, convert);
  const first = range(0, chunk.length);
  const final = range(chunk.length, last.length);
  assert.equal((await send(last, final)).status, 409);
  for (let i = 0; i < 2; i++) assert.equal((await send(chunk, first)).status, 204);
  for (const change of [{ 'x-psfn-bytes': '257' }, { 'x-psfn-media': 'video' }, { 'x-psfn-upload': 'b'.repeat(64) },
    range(chunk.length * 2, last.length, total + chunk.length)]) {
    assert.equal((await send(last, { ...final, ...change })).status, 409);
  }
  assert.equal(convert.mock.callCount(), 0);
  const response = await send(last, final);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'mp4');
  assert.equal(convert.mock.callCount(), 1);
  await until(0);
  assert.equal((await send(last, final)).status, 409);
});

test('incomplete uploads reserve capacity, expire and cannot be resumed after expiry', async t => {
  const { send, until } = await fixture(t, t.mock.fn(), { idleMs: 100 });
  assert.equal((await send(chunk, range(0, chunk.length, 2 ** 31))).status, 204);
  assert.equal((await send()).status, 429);
  await until(0);
  assert.equal((await send(last, range(chunk.length, last.length))).status, 409);
});

test('an interrupted input releases its workspace', async t => {
  const { url, until } = await fixture(t, t.mock.fn());
  const req = request(url, { method: 'POST', headers: { ...headers, 'content-length': chunk.length } });
  req.on('error', () => {});
  req.write(last);
  await until(1);
  req.destroy();
  await until(0);
});

test('one conversion at a time, health remains responsive, disconnect cancels work', async t => {
  const entered = Promise.withResolvers();
  const { send, until, host } = await fixture(t, async (_, __, { signal }) => {
    entered.resolve();
    await once(signal, 'abort');
    signal.throwIfAborted();
  });
  const caller = new AbortController();
  const pending = send(last, {}, caller.signal);
  await entered.promise;
  assert.equal((await send()).status, 429);
  assert.equal(await (await fetch(host + '/healthz')).text(), 'ok');
  caller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await until(0);
});

test('the deadline cancels the converter without exposing errors', async t => {
  const { send, until } = await fixture(t, async (_, __, { signal }) => {
    await once(signal, 'abort');
    signal.throwIfAborted();
  }, { timeoutMs: 100 });
  const response = await send();
  assert.equal(response.status, 504);
  assert.equal(await response.text(), '');
  await until(0);
});

test('bad conversions and unsafe output paths have empty error responses', async t => {
  for (const [behavior, status] of [['INVALID_MEDIA', 422], ['TOO_LARGE', 413], ['TRANSCODE_FAILED', 500],
    ['oversize', 500], ['symlink', 500], ['bad type', 500]]) {
    const { send, until } = await fixture(t, async (source, directory) => {
      const path = join(directory, 'output');
      if (behavior === 'oversize') await writeFile(path, Buffer.alloc(257));
      else if (behavior === 'symlink') await symlink(source, path);
      else if (behavior === 'bad type') return { path: source, type: 'text/html' };
      else throw Object.assign(new Error('sensitive decoder error'), { code: behavior });
      return { path, type: 'image/jpeg' };
    });
    const response = await send();
    assert.equal(response.status, status);
    assert.equal(await response.text(), '');
    await until(0);
  }
});
