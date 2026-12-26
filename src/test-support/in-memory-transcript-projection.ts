import { isCogSecTombstoneSessionEntry } from '../core/cogsec/tombstones.js';
import type { SessionEntry } from '../core/session/types.js';
import {
  type KeywordSearchableTranscriptProjection,
  type ReplaceChannelEntriesOptions,
  type SessionSearchHit,
  type TranscriptProjectionDrift,
  type TranscriptProjectionDriftKind,
  type TranscriptSearchOptions,
  type UserLineSpeakers,
} from '../persistence/sessions/transcript-projection-port.js';
import { isRecord } from '../shared/utils/types.js';
import { classifyChannelDisclosure } from '../system/trust/policy.js';
import { decodeStoredChannelVisibility } from '../system/trust/types.js';

interface ProjectedEntry extends SessionEntry {
  channelId: string;
}

function searchTerms(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(Boolean);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let offset = 0;
  while (offset < haystack.length) {
    const foundAt = haystack.indexOf(needle, offset);
    if (foundAt < 0) break;
    count += 1;
    offset = foundAt + needle.length;
  }
  return count;
}

function wasSaidInGroup(entry: SessionEntry): boolean {
  const metadata: unknown = entry.metadata ? JSON.parse(entry.metadata) : undefined;
  return isRecord(metadata)
    && isRecord(metadata.conversationOrigin)
    && metadata.conversationOrigin.kind === 'group_conversation';
}

/**
 * Deterministic test implementation of the active transcript projection port.
 * JSONL remains authoritative; this helper only models the replace/upsert,
 * drift, keyword-ranking, channel-scope, and CogSec tombstone behavior that a
 * SessionStore consumer can observe from the production Postgres projection.
 */
export class InMemoryTranscriptProjection implements KeywordSearchableTranscriptProjection {
  private readonly entriesByChannel = new Map<string, Map<number, ProjectedEntry>>();
  private readonly driftByChannel = new Map<string, TranscriptProjectionDrift>();
  private readonly unreadableChannels = new Set<string>();

  upsertSessionEntry(entry: SessionEntry, options: { channelId?: string } = {}): void {
    const channelId = options.channelId ?? entry.channelId;
    const entries = this.entriesByChannel.get(channelId) ?? new Map<number, ProjectedEntry>();
    if (isCogSecTombstoneSessionEntry(entry)) {
      entries.delete(entry.id);
    } else {
      entries.set(entry.id, { ...entry, channelId });
    }
    this.entriesByChannel.set(channelId, entries);
    // Mirrors production: an ordinary successful write clears best-effort
    // 'sync' drift but never a fail-closed 'redaction' record (bead 6oott).
    if (this.driftByChannel.get(channelId)?.kind !== 'redaction') {
      this.driftByChannel.delete(channelId);
    }
  }

  replaceChannelEntries(
    channelId: string,
    entries: readonly SessionEntry[],
    _options: ReplaceChannelEntriesOptions = {},
  ): void {
    const projected = new Map<number, ProjectedEntry>();
    for (const entry of entries) {
      if (!isCogSecTombstoneSessionEntry(entry)) {
        projected.set(entry.id, { ...entry, channelId });
      }
    }
    this.entriesByChannel.set(channelId, projected);
    // A full successful replacement matches canon: clears drift of any kind.
    this.driftByChannel.delete(channelId);
    this.unreadableChannels.delete(channelId);
  }

  countProjectedMessages(channelId: string): number {
    return this.entriesByChannel.get(channelId)?.size ?? 0;
  }

  async readUserLineSpeakers(channelIds: readonly string[]): Promise<UserLineSpeakers | undefined> {
    if (channelIds.some(channelId => this.unreadableChannels.has(channelId))) return undefined;
    const lines = channelIds
      .flatMap(channelId => [...this.entriesByChannel.get(channelId)?.values() ?? []])
      .filter(entry => entry.role === 'user');
    return {
      authorIds: new Set(lines.map(entry => entry.authorId || null)),
      saidInGroup: lines.some(wasSaidInGroup),
    };
  }

  markProjectionDrift(
    channelId: string,
    reason?: string,
    kind: TranscriptProjectionDriftKind = 'sync',
  ): void {
    const existing = this.driftByChannel.get(channelId);
    // Mirrors production: a later ordinary write does not bring back lines
    // that could not be projected.
    this.unreadableChannels.add(channelId);
    this.driftByChannel.set(channelId, {
      channelId,
      kind: existing?.kind === 'redaction' ? 'redaction' : kind,
      ...(reason ? { reason } : {}),
      markedAt: Date.now(),
    });
  }

  async assertRedactionDriftDurable(channelId: string): Promise<void> {
    if (this.driftByChannel.get(channelId)?.kind !== 'redaction') {
      throw new Error('Canonical rewrite requires a durable redaction projection fence');
    }
  }

  clearProjectionDrift(channelId: string): void {
    this.driftByChannel.delete(channelId);
    this.unreadableChannels.delete(channelId);
  }

  listProjectionDrift(): TranscriptProjectionDrift[] {
    return [...this.driftByChannel.values()].sort((left, right) => (
      right.markedAt - left.markedAt || left.channelId.localeCompare(right.channelId)
    ));
  }

  async searchByKeywords(
    query: string,
    limit = 10,
    options: TranscriptSearchOptions = {},
  ): Promise<SessionSearchHit[]> {
    const terms = searchTerms(query);
    if (terms.length === 0) return [];
    const boundedLimit = Number.isFinite(limit) && limit > 0
      ? Math.min(Math.floor(limit), 100)
      : 10;
    const channels = options.channelId
      ? [[options.channelId, this.entriesByChannel.get(options.channelId)]] as const
      : [...this.entriesByChannel.entries()];

    const hits: SessionSearchHit[] = [];
    for (const [channelId, entries] of channels) {
      // Mirrors production: fail closed under unresolved redaction drift.
      if (this.driftByChannel.get(channelId)?.kind === 'redaction') continue;
      for (const entry of entries?.values() ?? []) {
        const normalizedContent = entry.content.toLowerCase();
        if (!terms.every(term => normalizedContent.includes(term))) continue;
        const score = terms.reduce(
          (total, term) => total + countOccurrences(normalizedContent, term),
          0,
        );
        hits.push({
          channelId,
          messageId: entry.id,
          role: entry.role,
          ...(entry.authorId ? { authorId: entry.authorId } : {}),
          ...(entry.authorName ? { authorName: entry.authorName } : {}),
          content: entry.content,
          timestamp: entry.timestamp,
          channelVisibility: decodeStoredChannelVisibility(entry.channelVisibility)
            ?? classifyChannelDisclosure(channelId).channelPrivacy,
          score,
          snippet: entry.content,
        });
      }
    }

    return hits
      .sort((left, right) => (
        right.score - left.score
        || right.timestamp - left.timestamp
        || right.messageId - left.messageId
      ))
      .slice(0, boundedLimit);
  }
}

export function createInMemoryTranscriptProjection(): InMemoryTranscriptProjection {
  return new InMemoryTranscriptProjection();
}
