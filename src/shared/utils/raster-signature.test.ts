import { describe, expect, it } from 'vitest';
import { inferRasterContentTypeFromBytes } from './raster-signature.js';

describe('inferRasterContentTypeFromBytes', () => {
  it.each([
    ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    ['image/jpeg', [0xff, 0xd8, 0xff]],
    ['image/gif', Array.from(Buffer.from('GIF87a'))],
    ['image/gif', Array.from(Buffer.from('GIF89a'))],
    ['image/webp', Array.from(Buffer.from('RIFF0000WEBP'))],
    ['image/bmp', [0x42, 0x4d]],
    ['image/tiff', [0x49, 0x49, 0x2a, 0x00]],
    ['image/tiff', [0x4d, 0x4d, 0x00, 0x2a]],
  ])('recognizes %s from its canonical signature', (contentType, signature) => {
    expect(inferRasterContentTypeFromBytes(Uint8Array.from(signature))).toBe(contentType);
  });

  it.each([
    { signature: [] },
    { signature: [0x89, 0x50, 0x4e, 0x47] },
    { signature: Array.from(Buffer.from('GIF8xx')) },
    { signature: Array.from(Buffer.from('RIFF0000NOPE')) },
    { signature: [0x4d, 0x5a] },
  ])('rejects a non-raster or truncated signature: $signature', ({ signature }) => {
    expect(inferRasterContentTypeFromBytes(Uint8Array.from(signature))).toBeNull();
  });
});
