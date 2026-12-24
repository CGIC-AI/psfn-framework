import { buildToolObservationMetadata, normalizeToolObservation } from '../core/session/tool-observation.js';
import type { SessionEntry } from '../core/session/types.js';

/** The row the embody tool leaves in a conversation, as the session manager writes it. */
export function embodyEntry(
  row: Pick<SessionEntry, 'id' | 'channelId' | 'timestamp'>,
  sentence: string,
  isError = false,
): SessionEntry {
  const observation = normalizeToolObservation({ toolName: 'embody', content: sentence, isError });
  return {
    ...row,
    role: 'tool',
    authorId: 'tool:embody',
    authorName: 'embody',
    content: observation.content,
    metadata: buildToolObservationMetadata(undefined, observation.metadata),
  };
}
