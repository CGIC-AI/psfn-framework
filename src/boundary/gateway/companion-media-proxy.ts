import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { COMPANION_UPLOAD_BYTES, matchesUploadType } from '../../shared/contracts/companion-attachments.js';

export const COMPANION_MEDIA_PATH = '/companion-ui/prepare-media';
const SOURCE_BYTES = 2 * 1024 ** 3;
const PIECE_BYTES = 8 * 1024 ** 2;
const CONVERTER_IDLE_MS = 10 * 60 * 1000;

type MediaStatus = 200 | 204 | 400 | 409 | 413 | 422 | 429 | 500 | 502 | 503 | 504;

function positiveDecimal(raw: string | string[] | undefined): number {
  return typeof raw === 'string' && /^[1-9][0-9]*$/u.test(raw) ? Number(raw) : 0;
}

function chunkOf(request: IncomingMessage, size: number, scope: string) {
  const range = request.headers['content-range'];
  const upload = request.headers['x-psfn-upload'];
  if (range === undefined && upload === undefined) return { final: true, headers: {} };
  if (typeof range !== 'string' || typeof upload !== 'string' || !/^[0-9a-f]{32}$/u.test(upload)) return 400;
  const parts = /^bytes (0|[1-9][0-9]*)-(0|[1-9][0-9]*)\/([1-9][0-9]*)$/u.exec(range);
  if (!parts) return 400;
  const start = Number(parts[1]);
  const end = Number(parts[2]);
  const total = Number(parts[3]);
  if (total > SOURCE_BYTES || size > PIECE_BYTES) return 413;
  const final = end + 1 === total;
  if (start % PIECE_BYTES !== 0 || end >= total || end - start + 1 !== size || (!final && size !== PIECE_BYTES)) return 400;
  const opaque = createHmac('sha256', scope).update('companion-ui:media:v1:').update(upload).digest('hex');
  return { final, headers: { 'content-range': range, 'x-psfn-upload': opaque } };
}

/**
 * Only the admitted bytes, opaque transfer identity and budget cross into the converter.
 * Stream the source with backpressure. Verify the small result in full before
 * releasing any bytes to the authenticated origin.
 */
export async function proxyCompanionMedia(
  request: IncomingMessage,
  response: ServerResponse,
  origin: URL,
  scope: string,
): Promise<MediaStatus> {
  const { headers } = request;
  const media = headers['x-psfn-media'];
  const budget = positiveDecimal(headers['x-psfn-bytes']);
  const size = positiveDecimal(headers['content-length']);
  if (!size || !budget || (media !== 'image' && media !== 'video' && media !== 'auto')
    || headers['content-type'] !== 'application/octet-stream'
    || request.headersDistinct['content-type']?.length !== 1
    || headers['content-encoding'] !== undefined || headers['transfer-encoding'] !== undefined) return 400;
  if (size > SOURCE_BYTES || budget > COMPANION_UPLOAD_BYTES) return 413;
  const chunk = chunkOf(request, size, scope);
  if (typeof chunk === 'number') return chunk;
  if (response.destroyed || (request.destroyed && !request.complete)) return 400;

  const upstream = httpRequest(new URL(COMPANION_MEDIA_PATH, origin), {
    method: 'POST',
    agent: false,
    timeout: CONVERTER_IDLE_MS,
    headers: {
      'content-length': size,
      'content-type': 'application/octet-stream',
      'x-psfn-media': media,
      'x-psfn-bytes': budget,
      ...chunk.headers,
    },
  });
  const abort = (): void => { upstream.destroy(new Error('Media transfer stopped')); };
  request.once('error', abort);
  response.once('close', abort);
  const deadline = new Error('Converter timed out');
  upstream.once('timeout', () => { upstream.destroy(deadline); });
  let result: IncomingMessage | undefined;
  upstream.on('error', error => result?.destroy(error));
  try {
    const received = once(upstream, 'response');
    request.pipe(upstream);
    [result] = await received as [IncomingMessage];
    switch (result.statusCode) {
      case 409: case 413: case 422: case 429: case 500: case 503: case 504:
        return result.statusCode;
      case 400: case 415:
        return 400;
    }
    if (!request.complete || !request.readableEnded) return 502;
    if (!chunk.final) {
      if (result.statusCode !== 204) return 502;
      response.writeHead(204, { 'Cache-Control': 'no-store' });
      response.end();
      return 204;
    }
    const type = result.headers['content-type'];
    const length = positiveDecimal(result.headers['content-length']);
    if (result.statusCode !== 200 || (type !== 'image/jpeg' && type !== 'video/mp4') || !length || length > budget
      || result.headersDistinct['content-type']?.length !== 1
      || result.headers['content-encoding'] !== undefined || result.headers['transfer-encoding'] !== undefined) return 502;
    const body = Buffer.allocUnsafe(length);
    let position = 0;
    for await (const piece of result) {
      if (!Buffer.isBuffer(piece) || position + piece.length > length) return 502;
      position += piece.copy(body, position);
    }
    if (position !== length || !result.complete || !matchesUploadType(body, type)) return 502;
    response.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Type': type,
      'Content-Length': length,
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(body);
    return 200;
  } catch (error) {
    return error === deadline ? 504 : 502;
  } finally {
    request.unpipe(upstream);
    request.off('error', abort);
    response.off('close', abort);
    upstream.destroy();
  }
}
