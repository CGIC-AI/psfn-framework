import { constants, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { normalize } from './normalize.mjs';

const inputLimit = 2 * 1024 ** 3;
const pieceSize = 8 * 1024 ** 2;
const deadlineMs = 9 * 60_000;

function decimal(value) {
  return /^[1-9]\d{0,9}$/u.test(value) ? Number(value) : 0;
}

function readUpload(headers) {
  const size = decimal(headers['content-length']);
  const kind = headers['x-psfn-media'];
  const bytes = decimal(headers['x-psfn-bytes']);
  if (headers['content-type'] !== 'application/octet-stream' || headers['content-encoding'] !== undefined ||
      headers['transfer-encoding'] !== undefined || !['auto', 'image', 'video'].includes(kind) ||
      !size || !bytes || bytes > 16 * 1024 ** 2) return;
  const id = headers['x-psfn-upload'];
  const range = headers['content-range'];
  if (id === undefined && range === undefined) return { size, kind, bytes, start: 0, total: size };
  const parts = /^bytes (0|[1-9]\d{0,9})-(0|[1-9]\d{0,9})\/([1-9]\d{0,9})$/u.exec(range);
  if (!parts || !/^[0-9a-f]{64}$/u.test(id)) return;
  const [, start, end, total] = parts.map(Number);
  if (start % pieceSize || end - start + 1 !== size || size > pieceSize || end >= total ||
      (end + 1 < total && size !== pieceSize)) return;
  return { id, size, kind, bytes, start, total };
}

async function discard(job) {
  clearTimeout(job.timer);
  await rm(job.directory, { force: true, recursive: true, maxRetries: 3 });
}

function reject(response, status) {
  if (response.destroyed) return;
  if (response.headersSent) return response.destroy();
  response.writeHead(status, { Connection: 'close', 'Content-Length': 0 });
  response.end();
}

/** This port is private to the pod. The gateway authenticates and binds upload IDs to the session. */
export function createMediaServer({ root, convert = normalize, idleMs = 180_000, timeoutMs = deadlineMs }) {
  const pending = new Map();
  let active;
  const server = createServer({ requestTimeout: timeoutMs }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (request.method === 'GET' && request.url === '/healthz') return response.end('ok');
    if (request.method !== 'POST' || request.url !== '/companion-ui/prepare-media') return reject(response, 404);
    const upload = readUpload(request.headers);
    if (!upload) return reject(response, 400);
    const { id, kind, bytes, total, start, size } = upload;
    if (total > inputLimit) return reject(response, 413);
    if (active) return reject(response, 429);
    let job = pending.get(id);
    if ((job && (job.kind !== kind || job.bytes !== bytes || job.total !== total)) ||
        start > (job?.received ?? 0)) return reject(response, 409);
    // Reserve room for whole files, including the pieces yet to arrive.
    if (!job) {
      let reserved = 0;
      for (const item of pending.values()) reserved += item.total;
      if (pending.size >= 8 || reserved + total > inputLimit) return reject(response, 429);
    }

    const controller = new AbortController();
    active = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
    response.once('close', () => { if (!response.writableFinished) controller.abort(); });
    let file;
    try {
      if (job) {
        pending.delete(id);
        clearTimeout(job.timer);
      } else {
        job = { directory: await mkdtemp(join(root, 'upload-')), kind, bytes, total, received: 0 };
      }
      const source = join(job.directory, 'input');
      // Offsets are aligned and contiguous. A retry rewrites only its own complete piece.
      const output = createWriteStream(source, { flags: job.received ? 'r+' : 'wx', mode: 0o600, start });
      await pipeline(request, output, { signal });
      if (output.bytesWritten !== size) return reject(response, 400);
      job.received = Math.max(job.received, start + size);
      if (job.received < total) {
        const paused = job;
        paused.timer = setTimeout(() => {
          pending.delete(id);
          discard(paused).catch(() => console.error('Could not discard expired media'));
        }, idleMs).unref();
        pending.set(id, paused);
        job = undefined;
        response.writeHead(204);
        return response.end();
      }

      const { path, type } = await convert(source, job.directory, { bytes, signal, kind });
      signal.throwIfAborted();
      if (dirname(path) !== job.directory || !['image/jpeg', 'video/mp4'].includes(type)) return reject(response, 500);
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await file.stat();
      if (!info.isFile() || !info.size || info.size > bytes) return reject(response, 500);
      // Unlink the upload and result before returning bytes. Linux keeps only the open descriptor alive.
      await discard(job);
      job = undefined;
      response.writeHead(200, { 'Content-Type': type, 'Content-Length': info.size, 'X-Content-Type-Options': 'nosniff' });
      await pipeline(file.createReadStream(), response, { signal });
    } catch (error) {
      const status = signal.aborted ? 504 : error.code === 'TOO_LARGE' ? 413 : error.code === 'INVALID_MEDIA' ? 422 : 500;
      reject(response, status);
    } finally {
      try {
        await file?.close();
        if (job) await discard(job);
      } catch {
        console.error('Could not release temporary media');
      }
      active = undefined;
    }
  });
  server.on('close', () => {
    for (const job of pending.values()) discard(job).catch(() => console.error('Could not discard pending media'));
    pending.clear();
  });
  server.stop = () => {
    active?.abort();
    server.close();
    server.closeAllConnections();
  };
  return server;
}

if (import.meta.main) {
  // An emptyDir can survive a container restart. Clear this worker's private scratch on startup.
  const root = join(tmpdir(), 'companion-media');
  await rm(root, { force: true, recursive: true });
  await mkdir(root, { mode: 0o700 });
  const server = createMediaServer({ root });
  process.once('SIGTERM', server.stop);
  process.once('SIGINT', server.stop);
  server.listen(8099, '127.0.0.1');
}
