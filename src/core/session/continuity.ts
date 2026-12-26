// ── User Continuity Store ──
// Per-user index of recent messages across ALL channels for cross-channel context.
// Each user gets a single JSONL file: user_<userId>.jsonl
// This is a secondary index — the primary audit trail stays in per-channel JSONL files.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeChannelId } from '../../persistence/sessions/store-file-contracts.js';
import type { SessionEntry } from './types.js';
import {
  classifyChannelDisclosure,
  visibilitiesShareContinuity,
  type ChannelMeta,
} from '../../system/trust/policy.js';
import type { ChannelPrivacy } from '../../system/trust/context-envelope.js';
import { decodeStoredChannelVisibility } from '../../system/trust/types.js';
import {
  appendJournalEntry,
  buildMessageJournalEntry,
  journalToSessionEntry,
  readJournalTailEntries,
} from '../../persistence/journals/journal-utils.js';
import { createComponentLogger } from '../../shared/logger.js';
import {
  buildContinuityEntryMetadata,
} from './continuity-provenance.js';
export {
  parseContinuityEntryProvenance,
  type ContinuityEntryProvenance,
} from './continuity-provenance.js';

const log = createComponentLogger('UserContinuity');

/** Default cap for continuity entries per user. */
const DEFAULT_CONTINUITY_LIMIT = 20;
const DEFAULT_ACTIVE_CHANNEL_WINDOW_MS = 30 * 60 * 1000;

interface UserCache {
  entries: SessionEntry[];
  nextId: number;
  filePath: string;
}

export interface ActiveContinuityChannel {
  channelId: string;
  channelVisibility: ChannelPrivacy;
  lastTimestamp: number;
}

export interface ActiveChannelQuery {
  excludeChannelId?: string;
  withinMs?: number;
  nowMs?: number;
}

export class UserContinuityStore {
  private sessionsDir: string;
  private maxEntries: number;
  private users: Map<string, UserCache> = new Map();

  constructor(sessionsDir: string, maxEntries: number = DEFAULT_CONTINUITY_LIMIT) {
    this.sessionsDir = sessionsDir;
    this.maxEntries = maxEntries;
    mkdirSync(sessionsDir, { recursive: true });
  }

  private userFilePath(userId: string): string {
    return join(this.sessionsDir, 'user_' + sanitizeChannelId(userId) + '.jsonl');
  }

  private ensureUser(userId: string): UserCache {
    let cache = this.users.get(userId);
    if (cache) return cache;

    const filePath = this.userFilePath(userId);
    const { entries, quarantined } = readJournalTailEntries(filePath, {
      messageLimit: this.maxEntries,
      includeBoundaryEntry: false,
    });
    if (quarantined.length > 0) {
      log.warn('Lines of a continuity file could not be read', { count: quarantined.length });
    }
    cache = {
      entries: entries.map(journalToSessionEntry).filter(message => message !== null),
      nextId: Math.max(0, ...entries.map(entry => entry.id)) + 1,
      filePath,
    };

    this.users.set(userId, cache);
    return cache;
  }

  /**
   * Append a message to the user's continuity thread.
   * Automatically caps at maxEntries — oldest entries are evicted from memory
   * (but remain in the JSONL file on disk for audit purposes).
   */
  append(
    userId: string,
    entry: Omit<SessionEntry, 'id'>,
    sourceEntryId?: number,
    sourcePersistence?: 'l0' | 'non_persistent',
  ): number {
    const cache = this.ensureUser(userId);
    const id = cache.nextId;

    const full: SessionEntry = {
      ...entry,
      id,
      metadata: buildContinuityEntryMetadata({
        continuityUserId: userId,
        sourceChannelId: entry.originChannelId ?? entry.channelId,
        sourceVisibility: parseChannelVisibility(entry.channelVisibility)
          ?? classifyChannelDisclosure(entry.originChannelId ?? entry.channelId).channelPrivacy,
        sourceRole: entry.role,
        recordedAt: entry.timestamp,
        ...(sourcePersistence !== undefined ? { sourcePersistence } : {}),
        ...(sourceEntryId !== undefined ? { sourceEntryId } : {}),
        existingMetadata: entry.metadata,
      }),
    };
    if (!full.channelVisibility) {
      full.channelVisibility = classifyChannelDisclosure(entry.channelId).channelPrivacy;
    }

    const journal = buildMessageJournalEntry(id, full);
    appendJournalEntry(cache.filePath, journal);

    cache.nextId = id + 1;
    cache.entries.push(full);

    // Cap in-memory entries to maxEntries (JSONL file keeps all for audit)
    if (cache.entries.length > this.maxEntries) {
      cache.entries = cache.entries.slice(-this.maxEntries);
    }

    return id;
  }

  /**
   * Get recent messages from the user's continuity thread.
   * Optionally exclude entries from a specific channel to avoid duplicates
   * when merging with the current channel's local messages.
   */
  getRecent(
    userId: string,
    limit: number,
    excludeChannelId?: string,
    currentChannelId?: string,
    currentChannelMeta?: ChannelMeta,
  ): SessionEntry[] {
    const cache = this.ensureUser(userId);
    let entries = cache.entries;

    if (excludeChannelId) {
      entries = entries.filter((entry) => (entry.originChannelId ?? entry.channelId) !== excludeChannelId);
    }

    // If currentChannelId is provided, filter by visibility compatibility
    if (currentChannelId) {
      const currentDisclosure = classifyChannelDisclosure(currentChannelId, currentChannelMeta);
      entries = entries.filter(e => {
        const origin = e.originChannelId ?? e.channelId;
        const originPrivacy = parseChannelVisibility(e.channelVisibility);
        const originDisclosure = originPrivacy !== undefined
          // Stored privacy decode: broadcast:false is lossless here because a
          // broadcast surface's allowed-sensitivity row IS the public row.
          ? { channelPrivacy: originPrivacy, broadcast: false }
          : classifyChannelDisclosure(origin);
        return visibilitiesShareContinuity(originDisclosure, currentDisclosure);
      });
    }

    if (entries.length <= limit) return [...entries];
    return entries.slice(-limit);
  }

  /** Get total message count for a user's continuity thread. */
  count(userId: string): number {
    return this.ensureUser(userId).entries.length;
  }

  /**
   * Return active channels seen for a user within a recent time window.
   * Used by session mirroring to fan out lightweight mirror notes.
   */
  getActiveChannels(
    userId: string,
    query: ActiveChannelQuery = {},
  ): ActiveContinuityChannel[] {
    const cache = this.ensureUser(userId);
    if (cache.entries.length === 0) return [];

    const nowMs = query.nowMs ?? Date.now();
    const withinMs = Math.max(0, query.withinMs ?? DEFAULT_ACTIVE_CHANNEL_WINDOW_MS);
    const byChannel = new Map<string, ActiveContinuityChannel>();

    for (const entry of cache.entries) {
      const channelId = entry.originChannelId ?? entry.channelId;
      if (query.excludeChannelId && channelId === query.excludeChannelId) continue;
      if (withinMs > 0 && nowMs - entry.timestamp > withinMs) continue;

      const channelVisibility = parseChannelVisibility(entry.channelVisibility)
        ?? classifyChannelDisclosure(channelId).channelPrivacy;
      const existing = byChannel.get(channelId);
      if (!existing || existing.lastTimestamp < entry.timestamp) {
        byChannel.set(channelId, {
          channelId,
          channelVisibility,
          lastTimestamp: entry.timestamp,
        });
      }
    }

    return [...byChannel.values()].sort((left, right) => {
      const timestampDelta = right.lastTimestamp - left.lastTimestamp;
      if (timestampDelta !== 0) return timestampDelta;
      return left.channelId.localeCompare(right.channelId);
    });
  }
}

function parseChannelVisibility(value?: string): ChannelPrivacy | undefined {
  // Parses persisted continuity journal labels; the shared decoder maps
  // records written before the E3.1 rename / E3.3 broadcast split onto
  // ChannelPrivacy ('semi_private' -> 'invite_only', 'broadcast' -> 'public').
  return decodeStoredChannelVisibility(value);
}
