import type { Contact } from '../../contacts/types.js';

/**
 * The channel the contact was last seen on. A contact record holds physical
 * channels, not sessions: read one with `getRecentSourceMessages`, never as a
 * stored session id.
 */
export function resolveReflectionContactChannelId(
  contact: Contact | null,
  fallbackChannelId: string,
): string {
  let bestChannelId = fallbackChannelId;
  let bestLastSeen = Number.NEGATIVE_INFINITY;

  for (const conversation of contact?.conversationChannels ?? []) {
    const channelId = conversation.channelId.trim();
    if (!channelId) {
      continue;
    }
    const lastSeen = Date.parse(conversation.lastSeen);
    if (Number.isNaN(lastSeen)) {
      continue;
    }
    if (lastSeen > bestLastSeen || (lastSeen === bestLastSeen && channelId.localeCompare(bestChannelId) < 0)) {
      bestLastSeen = lastSeen;
      bestChannelId = channelId;
    }
  }

  return bestChannelId;
}
