import { describe, expect, it } from 'vitest';
import { decodeInlineImageDataUrl, DEFAULT_REMOTE_IMAGE_MAX_BYTES } from './inline-image.js';

const INVALID = 'Invalid inline image data URL';
const TOO_LARGE = 'Remote image inline payload is too large';
/** The most characters a picture of the largest size can take. */
const MOST_CHARACTERS = Math.ceil(DEFAULT_REMOTE_IMAGE_MAX_BYTES / 3) * 4;

const decode = (url: string): { bytes: number[]; contentType: string } => {
  const { bytes, contentType } = decodeInlineImageDataUrl(url);
  return { bytes: [...bytes], contentType };
};

describe('decodeInlineImageDataUrl', () => {
  it.each([
    ['three bytes', 'AQID', [1, 2, 3]],
    ['two bytes', 'AQI=', [1, 2]],
    ['one byte', 'AQ==', [1]],
    ['every kind of character', 'Az+/', [3, 63, 191]],
  ])('decodes base64 of %s', (_name, encoded, bytes) => {
    expect(decode(`data:image/png;base64,${encoded}`)).toEqual({ bytes, contentType: 'image/png' });
  });

  it.each([
    ['nothing', ''],
    ['only padding', '===='],
    ['a missing character', 'AQI'],
    ['a character too many', 'AQIDA'],
    ['missing padding', 'AQ'],
    ['too much padding', 'AQID===='],
    ['padding in the middle', 'AQ==AQID'],
    ['padding before the end', 'A=ID'],
    ['bits after the last of two bytes', 'AQJ='],
    ['bits after the last of one byte', 'AR=='],
    ['the alphabet for addresses', 'Az-_'],
    ['a space', 'AQ ID'],
    ['a space in the place of a character', 'AQI '],
    ['a line break', 'AQID\n'],
    ['a line break between two groups', 'AQID\nAQID'],
    ['a character outside of ASCII', 'AQI\u0104'],
    ['a character that ends in the byte of another', 'AQI\u0144'],
    ['a zero', 'AQI\0'],
    ['a second address', 'AQID,AQID'],
  ])('refuses base64 with %s', (_name, encoded) => {
    expect(() => decode(`data:image/png;base64,${encoded}`)).toThrow(INVALID);
  });

  it('takes a picture of the largest size, and says of one that is larger that it is too large', () => {
    const largest = Buffer.alloc(DEFAULT_REMOTE_IMAGE_MAX_BYTES, 7).toString('base64');
    expect(largest).toHaveLength(MOST_CHARACTERS);
    expect(decodeInlineImageDataUrl(`data:image/png;base64,${largest}`).bytes).toHaveLength(DEFAULT_REMOTE_IMAGE_MAX_BYTES);

    const oneByteMore = Buffer.alloc(DEFAULT_REMOTE_IMAGE_MAX_BYTES + 1, 7).toString('base64');
    expect(oneByteMore).toHaveLength(MOST_CHARACTERS);
    expect(() => decode(`data:image/png;base64,${oneByteMore}`)).toThrow(TOO_LARGE);
    // Of what can only be too large, nobody looks whether it is well formed.
    expect(() => decode(`data:image/png;base64,${'!'.repeat(MOST_CHARACTERS + 1)}`)).toThrow(TOO_LARGE);
    expect(() => decode(`data:image/png;base64,${'!'.repeat(MOST_CHARACTERS)}`)).toThrow(INVALID);
  });

  it.each([
    ['no comma', 'data:image/pngx'],
    ['nothing before the comma', 'data:,AQID'],
    ['no data at all', 'https://images.example.test/a,b.png'],
    ['a space before it', ' data:image/png;base64,AQID'],
    ['another parameter', 'data:image/png;charset=utf-8;base64,AQID'],
    ['base64 in capitals', 'data:image/png;BASE64,AQID'],
    ['a type that is not a picture', 'data:text/html;base64,AQID'],
    ['a picture that can run a script', 'data:image/svg+xml;base64,AQID'],
  ])('refuses an address with %s', (_name, url) => {
    expect(() => decode(url)).toThrow(INVALID);
  });

  it('takes a type however it is written', () => {
    expect(decode('data: Image/PNG ;base64,AQID')).toEqual({ bytes: [1, 2, 3], contentType: 'image/png' });
  });

  it('decodes percent-encoded bytes, commas among them', () => {
    expect(decode('data:image/gif,%89,G')).toEqual({ bytes: [0x89, 0x2c, 0x47], contentType: 'image/gif' });
  });
});
