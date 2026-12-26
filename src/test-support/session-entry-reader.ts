import type { SessionEntry } from '../core/session/types.js';

/** Reads the given lines the way the session store reads a conversation, whatever id it is asked for. */
export function sessionEntryReader(entries: readonly SessionEntry[]) {
  return {
    getEntriesBefore: (_sessionId: string, beforeId: number, limit: number): SessionEntry[] => (
      entries.filter(entry => entry.id < beforeId).slice(-limit)
    ),
    getEntriesInRange: (_sessionId: string, startId: number, endId: number): SessionEntry[] => (
      entries.filter(entry => entry.id >= startId && entry.id <= endId)
    ),
  };
}
