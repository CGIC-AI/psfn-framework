import { COMPANION_BASE_PREFIX } from './avatar-manifest.js';

/**
 * Where a browser finds a picture the companion made: `artifact.created` names it by its id. The browser imports this
 * file too, so it must stay free of server modules.
 */
export function companionPicturePath(companionId: string, artifactId: string): string {
  // Her agent chooses the id, which must not turn into another address in somebody's browser. An id that the gateway
  // takes has only letters, digits and `._:-`, and stands here as it is. Any other finds nothing.
  return `${COMPANION_BASE_PREFIX}${companionId}/pictures/${encodeURIComponent(artifactId).replaceAll('%3A', ':')}`;
}
