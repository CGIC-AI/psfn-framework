import type { UrlPolicyConfig } from '../../boundary/gateway/url-policy.js';
import { fetchRemoteResource } from '../../channels/backplane/safe-remote-fetch.js';
import { WEB_FETCH_TIMEOUT_MS } from '../../system/security/policy-constants.js';
import type { ImageRuntimeConfig } from './types.js';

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

export function decodeInlineImageDataUrl(url: string): RemoteImageBinary {
  const match = url.match(/^data:([^;,]+)(;base64)?,([\s\S]*)$/u);
  if (!match) {
    throw new Error('Invalid inline image data URL');
  }

  const contentType = normalizeSupportedRasterImageContentType(match[1]);
  if (!contentType) {
    throw new Error('Invalid inline image data URL');
  }
  const encoded = match[3] ?? '';
  const bytes = match[2]
    ? decodeStrictBase64Image(encoded)
    : decodeStrictPercentImage(encoded);
  return { bytes, contentType, finalUrl: url };
}

function normalizeContentType(value: string | null | undefined): string {
  return ((value ?? '').split(';')[0] ?? '').trim().toLowerCase();
}

function resolveUrlPolicyConfig(config: ImageRuntimeConfig): UrlPolicyConfig {
  return {
    allowHttp: config.webFetchAllowHttp === true,
    domainAllowlist: config.webFetchDomainAllowlist,
    allowInternalNetwork: config.webFetchAllowInternalNetwork === true,
  };
}

function decodeStrictBase64Image(encoded: string): Uint8Array {
  if (
    encoded.length === 0
    || encoded.length > MAX_BASE64_IMAGE_CHARS
    || !isStrictBase64Shape(encoded)
  ) {
    if (encoded.length > MAX_BASE64_IMAGE_CHARS) {
      throw new Error('Remote image inline payload is too large');
    }
    throw new Error('Invalid inline image data URL');
  }
  const paddingBytes = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const decodedBytes = (encoded.length / 4) * 3 - paddingBytes;
  if (decodedBytes > DEFAULT_REMOTE_IMAGE_MAX_BYTES) {
    throw new Error('Remote image inline payload is too large');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.byteLength !== decodedBytes) {
    throw new Error('Invalid inline image data URL');
  }
  if (bytes.byteLength > DEFAULT_REMOTE_IMAGE_MAX_BYTES) {
    throw new Error('Remote image inline payload is too large');
  }
  return bytes;
}

function isStrictBase64Shape(encoded: string): boolean {
  if (encoded.length % 4 !== 0) return false;
  const paddingBytes = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const payloadLength = encoded.length - paddingBytes;
  if (payloadLength === 0) return false;
  for (let index = 0; index < payloadLength; index += 1) {
    if (base64Value(encoded.charCodeAt(index)) < 0) return false;
  }
  const finalValue = base64Value(encoded.charCodeAt(payloadLength - 1));
  if (paddingBytes === 2) return (finalValue & 0b1111) === 0;
  if (paddingBytes === 1) return (finalValue & 0b11) === 0;
  return encoded.indexOf('=') === -1;
}

function base64Value(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (code === 43) return 62;
  if (code === 47) return 63;
  return -1;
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

async function fetchValidatedBinary(
  url: string,
  config: ImageRuntimeConfig,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<RemoteImageBinary> {
  const response = await fetchRemoteResource(url, {
    maxBytes: DEFAULT_REMOTE_IMAGE_MAX_BYTES,
    timeoutMs: WEB_FETCH_TIMEOUT_MS,
    urlPolicy: resolveUrlPolicyConfig(config),
    dnsResolver: config.webFetchDnsResolver,
    fetchImpl,
    signal,
  });
  if (!response.ok) {
    throw new Error(`Failed to download image input (${response.status})`);
  }
  const contentType = normalizeContentType(response.contentType);
  if (!contentType.startsWith('image/')) {
    throw new Error('Remote image fetch returned a non-image content type');
  }
  if (!normalizeSupportedRasterImageContentType(contentType)) {
    throw new Error('Remote image fetch returned an unsupported image content type');
  }
  return {
    bytes: response.bytes,
    contentType,
    finalUrl: response.finalUrl,
  };
}

export async function fetchRemoteImageBinary(
  url: string,
  config: ImageRuntimeConfig,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<RemoteImageBinary> {
  signal?.throwIfAborted();
  if (url.startsWith('data:')) {
    return decodeInlineImageDataUrl(url);
  }

  return await fetchValidatedBinary(url, config, fetchImpl, signal);
}
