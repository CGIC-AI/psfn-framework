import { describe, expect, it } from 'vitest';
import {
  COMPANION_SIGHT_MAX_BASE64_CHARACTERS,
  COMPANION_SIGHT_MAX_VIEWS,
  COMPANION_SIGHT_SOURCES,
  parseCompanionViews,
} from './companion-sight.js';

const JPEG = '/9j/4AAQ';
const DESKTOP = { source: 'desktop', jpegBase64: JPEG };

describe('companion sight contract', () => {
  it('fixes the words a page and the gateway share', () => {
    expect(COMPANION_SIGHT_SOURCES).toEqual(['desktop', 'front_camera', 'back_camera']);
  });

  it('accepts a desktop with a camera, and nothing at all', () => {
    const views = [DESKTOP, { source: 'back_camera', jpegBase64: `${JPEG}AA==` }];
    expect(parseCompanionViews(views)).toEqual(views);
    expect(parseCompanionViews([])).toEqual([]);
  });

  it('leaves room in one socket frame for every view at its largest', () => {
    expect(COMPANION_SIGHT_MAX_VIEWS * COMPANION_SIGHT_MAX_BASE64_CHARACTERS).toBeLessThan(1_048_576 - 1_024);
  });

  it.each([
    ['no list', DESKTOP],
    ['a view that is no object', ['desktop']],
    ['an unknown source', [{ ...DESKTOP, source: 'microphone' }]],
    ['another kind of picture', [{ ...DESKTOP, jpegBase64: 'iVBORw0K' }]],
    ['an address in place of a picture', [{ ...DESKTOP, jpegBase64: 'https://example.com/a.jpg' }]],
    ['broken base64', [{ ...DESKTOP, jpegBase64: `${JPEG}A` }]],
    ['a picture that is too large', [{ ...DESKTOP, jpegBase64: JPEG + 'A'.repeat(COMPANION_SIGHT_MAX_BASE64_CHARACTERS) }]],
    ['one source twice', [DESKTOP, DESKTOP]],
    ['three views', [DESKTOP, { ...DESKTOP, source: 'front_camera' }, { ...DESKTOP, source: 'back_camera' }]],
    ['anything more', [{ ...DESKTOP, title: 'my bank' }]],
  ])('refuses %s', (_label, value) => {
    expect(() => parseCompanionViews(value)).toThrow(/^companion sight/u);
  });

  it('never quotes a picture in its error', () => {
    expect(() => parseCompanionViews([{ ...DESKTOP, jpegBase64: 'c2VjcmV0' }]))
      .toThrow(expect.objectContaining({ message: expect.not.stringContaining('c2VjcmV0') }));
  });
});
