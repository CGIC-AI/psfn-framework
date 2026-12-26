/**
 * Pure, network-free decoding and validation of inline raster image payloads.
 * Core code uses it to read prepared (data URL) image assets; the host-side
 * remote fetcher reuses the same byte ceiling and content-type contract.
 */
export const DEFAULT_REMOTE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const MAX_BASE64_IMAGE_CHARS = Math.ceil(DEFAULT_REMOTE_IMAGE_MAX_BYTES / 3) * 4;
const MAX_PERCENT_ENCODED_IMAGE_CHARS = DEFAULT_REMOTE_IMAGE_MAX_BYTES * 3;
const HEX_PAIR_PATTERN = /^[0-9a-f]{2}$/iu;
const SUPPORTED_INLINE_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/tiff',
]);

export interface RemoteImageBinary {
  bytes: Uint8Array;
  contentType: string;
  finalUrl: string;
}

export function normalizeSupportedRasterImageContentType(
  value: string | null | undefined,
): string | null {
  const normalized = normalizeContentType(value);
  return SUPPORTED_INLINE_IMAGE_TYPES.has(normalized) ? normalized : null;
}

/** What a data URL says about the picture in it, and the text of the picture as it came. */
export function parseInlineImageDataUrl(
  url: string,
): Readonly<{ contentType: string; base64: boolean; encoded: string }> {
  const comma = url.indexOf(',');
  const head = /^data:([^;,]+)(;base64)?,$/u.exec(url.slice(0, comma + 1));
  const contentType = normalizeSupportedRasterImageContentType(head?.[1]);
  if (!head || !contentType) {
    throw new Error('Invalid inline image data URL');
  }
  return { contentType, base64: head[2] !== undefined, encoded: url.slice(comma + 1) };
}

export function decodeInlineImageDataUrl(url: string): RemoteImageBinary {
  const { contentType, base64, encoded } = parseInlineImageDataUrl(url);
  const bytes = base64
    ? decodeStrictBase64Image(encoded)
    : decodeStrictPercentImage(encoded);
  return { bytes, contentType, finalUrl: url };
}

export function normalizeContentType(value: string | null | undefined): string {
  return ((value ?? '').split(';')[0] ?? '').trim().toLowerCase();
}

/** Strict means: exactly the text these bytes are written as. */
function decodeStrictBase64Image(encoded: string): Uint8Array {
  if (encoded.length > MAX_BASE64_IMAGE_CHARS) {
    throw new Error('Remote image inline payload is too large');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.byteLength === 0 || bytes.toString('base64') !== encoded) {
    throw new Error('Invalid inline image data URL');
  }
  if (bytes.byteLength > DEFAULT_REMOTE_IMAGE_MAX_BYTES) {
    throw new Error('Remote image inline payload is too large');
  }
  return bytes;
}

function projectPercentDecodedBytes(encoded: string): number {
  if (encoded.length === 0) {
    throw new Error('Invalid inline image data URL');
  }
  if (encoded.length > MAX_PERCENT_ENCODED_IMAGE_CHARS) {
    throw new Error('Remote image inline payload is too large');
  }
  let projectedBytes = 0;
  for (let index = 0; index < encoded.length; index += 1) {
    const current = encoded[index]!;
    if (current === '%') {
      const pair = encoded.slice(index + 1, index + 3);
      if (!HEX_PAIR_PATTERN.test(pair)) {
        throw new Error('Invalid inline image data URL');
      }
      projectedBytes += 1;
      index += 2;
    } else {
      const codePoint = encoded.codePointAt(index)!;
      projectedBytes += Buffer.byteLength(String.fromCodePoint(codePoint), 'utf8');
      if (codePoint > 0xffff) index += 1;
    }
    if (projectedBytes > DEFAULT_REMOTE_IMAGE_MAX_BYTES) {
      throw new Error('Remote image inline payload is too large');
    }
  }
  return projectedBytes;
}

function decodeStrictPercentImage(encoded: string): Uint8Array {
  const projectedBytes = projectPercentDecodedBytes(encoded);
  const bytes = Buffer.allocUnsafe(projectedBytes);
  let byteOffset = 0;
  for (let index = 0; index < encoded.length; index += 1) {
    const current = encoded[index]!;
    if (current === '%') {
      bytes[byteOffset] = Number.parseInt(encoded.slice(index + 1, index + 3), 16);
      byteOffset += 1;
      index += 2;
      continue;
    }
    const codePoint = encoded.codePointAt(index)!;
    const raw = String.fromCodePoint(codePoint);
    byteOffset += bytes.write(raw, byteOffset, 'utf8');
    if (codePoint > 0xffff) index += 1;
  }
  if (byteOffset !== projectedBytes) {
    throw new Error('Invalid inline image data URL');
  }
  return bytes;
}
