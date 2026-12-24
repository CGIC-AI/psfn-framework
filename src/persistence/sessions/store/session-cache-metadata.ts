import type { SessionEntry } from '../../../core/session/types.js';
import { morePrivateChannelPrivacy, type ChannelPrivacy } from '../../../system/trust/context-envelope.js';
import { decodeStoredChannelVisibility } from '../../../system/trust/types.js';
import {
  findLastPreviewableEntry,
  isPreviewableSessionEntryRole,
  type ChannelCache,
} from '../store-primitives.js';

const DEFAULT_MESSAGE_PREVIEW_CHARS = 120;

function toMessagePreview(content: string, maxChars = DEFAULT_MESSAGE_PREVIEW_CHARS): string {
  const normalized = content.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 3)}...`;
}

export function applyLastMessageMetadata(
  cache: ChannelCache,
  entry: Pick<SessionEntry, 'timestamp' | 'role' | 'authorName' | 'content'>,
): void {
  // Only conversational (user/assistant) messages surface as a preview. A
  // system/tool scaffold appended after a real turn must not overwrite the last
  // conversational message; leave the existing preview metadata in place.
  if (!isPreviewableSessionEntryRole(entry.role)) return;
  cache.lastMessageTimestamp = entry.timestamp;
  cache.lastMessageRole = entry.role;
  cache.lastMessageAuthorName = entry.authorName;
  cache.lastMessagePreview = toMessagePreview(entry.content);
}

export function syncLastMessageMetadataFromEntries(cache: ChannelCache): void {
  const lastEntry = findLastPreviewableEntry(cache.entries);
  if (lastEntry) {
    applyLastMessageMetadata(cache, lastEntry);
    return;
  }
  cache.lastMessageTimestamp = 0;
  cache.lastMessageRole = null;
  cache.lastMessageAuthorName = undefined;
  cache.lastMessagePreview = '';
}

/**
 * A session's stored privacy: the most private `channelVisibility` stamp any
 * of its message entries carries, or null when none carries one. It only
 * tightens (a redacted turn never loosens it), so the index rebuilt from the
 * journal and the live cache always agree. Read gates use it for channels
 * whose id does not show their privacy, such as human DMs
 * (psfn-framework-bioqw).
 */
export function foldStoredChannelPrivacy(
  current: ChannelPrivacy | null,
  stamps: Iterable<unknown>,
): ChannelPrivacy | null {
  let folded = current;
  for (const stamp of stamps) {
    const decoded = decodeStoredChannelVisibility(stamp);
    if (decoded) folded = folded ? morePrivateChannelPrivacy(folded, decoded) : decoded;
  }
  return folded;
}
