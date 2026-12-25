import { assertNoUnknownKeys, isRecord } from '../utils/types.js';

/**
 * What a person lets their companion see: still pictures a page takes from a
 * shared desktop or a camera, for the message that follows. Nobody keeps them.
 * An agent has them described and passes on only the words.
 *
 * The browser imports this file too, so it must stay free of server modules.
 */

export const COMPANION_SIGHT_SOURCES = ['desktop', 'front_camera', 'back_camera'] as const;

export type CompanionSightSource = typeof COMPANION_SIGHT_SOURCES[number];

/** A desktop and one of the cameras. Both pictures fit into one frame of the socket. */
export const COMPANION_SIGHT_MAX_VIEWS = 2;
export const COMPANION_SIGHT_MAX_BASE64_CHARACTERS = 420_000;

export interface CompanionView {
  readonly source: CompanionSightSource;
  readonly jpegBase64: string;
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
/** The first three bytes of every JPEG, FF D8 FF, as base64. */
const JPEG_START = '/9j/';

/** Rebuilds the list. Throws unless each entry is a small JPEG from another known source. No error quotes a picture. */
export function parseCompanionViews(value: unknown): readonly CompanionView[] {
  if (!Array.isArray(value) || value.length > COMPANION_SIGHT_MAX_VIEWS) {
    throw new Error(`companion sight: must be a list of at most ${COMPANION_SIGHT_MAX_VIEWS} views`);
  }
  const views = value.map((view: unknown): CompanionView => {
    if (!isRecord(view)) throw new Error('companion sight: a view must be an object');
    assertNoUnknownKeys(view, ['source', 'jpegBase64'], 'view', { errorPrefix: 'companion sight' });
    const source = COMPANION_SIGHT_SOURCES.find(known => known === view.source);
    if (!source) throw new Error(`companion sight: source must be one of ${COMPANION_SIGHT_SOURCES.join(', ')}`);
    const { jpegBase64 } = view;
    if (typeof jpegBase64 !== 'string' || jpegBase64.length > COMPANION_SIGHT_MAX_BASE64_CHARACTERS
      || !jpegBase64.startsWith(JPEG_START) || !BASE64.test(jpegBase64)) {
      throw new Error('companion sight: the picture must be a small JPEG in base64');
    }
    return Object.freeze({ source, jpegBase64 });
  });
  if (new Set(views.map(({ source }) => source)).size !== views.length) {
    throw new Error('companion sight: every view needs a source of its own');
  }
  return Object.freeze(views);
}
