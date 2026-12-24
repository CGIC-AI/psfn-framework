import type { SessionEntry } from '../../../core/session/types.js';
import { isNonConversationalSessionEntry } from '../../../core/session/manager-primitives.js';
import { isRuntimeAuthoredFallbackSessionEntry } from '../../../core/session/runtime-fallback-provenance.js';
import { parseSessionMessageAddressing } from '../../../core/session/message-addressing.js';
import { resolveSessionEntryTurnContext } from '../../../core/session/turn-provenance.js';
import { bodyMovementLine } from '../../../core/session/body-movement.js';
import {
  normalizeMemoryTags,
  type ExtractedFact,
} from '../types.js';
import {
  normalizeConsentFlags,
  sensitivityOrd,
  type ConsentFlags,
  type SensitivityLevel,
} from '../../../system/trust/types.js';

export const EXTRACTION_COMPOSITION_CHUNK_SIZE = 10;

export function isExtractionTranscriptEntry(entry: SessionEntry): boolean {
  // Runtime-authored fallback replies (vision-unavailable notices etc.) are
  // delivered channel output but are NOT companion-authored speech; extracting
  // them would fabricate her self-report (psfn-framework-zagpk, charter Law
  // 17). Their persisted entries carry `metadata.runtimeFallbackProvenance`
  // and are excluded from extraction transcripts here.
  return !isNonConversationalSessionEntry(entry)
    && !isRuntimeAuthoredFallbackSessionEntry(entry)
    && (entry.role === 'assistant' || entry.role === 'user');
}

/** What the extraction model reads: what was said, and what she did with her body in between. */
export function selectExtractionTranscript(entries: readonly SessionEntry[]): SessionEntry[] {
  return entries.filter(entry => isExtractionTranscriptEntry(entry) || bodyMovementLine(entry) !== null);
}

/** The size counts what was said. A movement stays with the words after it, so her "I just waved" keeps its wave. */
export function buildExtractionEntryChunks(
  entries: readonly SessionEntry[],
  chunkSize = EXTRACTION_COMPOSITION_CHUNK_SIZE,
): SessionEntry[][] {
  const normalizedChunkSize = Number.isFinite(chunkSize)
    ? Math.max(1, Math.floor(chunkSize))
    : EXTRACTION_COMPOSITION_CHUNK_SIZE;

  let chunk: SessionEntry[] = [];
  const chunks = [chunk];
  let spokenCount = 0;
  let movements: SessionEntry[] = [];
  for (const entry of entries) {
    if (bodyMovementLine(entry) !== null) {
      movements.push(entry);
      continue;
    }
    if (spokenCount === normalizedChunkSize) {
      chunk = [];
      chunks.push(chunk);
      spokenCount = 0;
    }
    chunk.push(...movements, entry);
    movements = [];
    spokenCount += 1;
  }
  chunk.push(...movements);
  return chunks;
}

export interface ExtractionTranscriptRoleNames {
  charName?: string;
  userName?: string;
}

export function formatExtractionTranscript(
  entries: readonly SessionEntry[],
  roleNames: ExtractionTranscriptRoleNames = {},
): string {
  return selectExtractionTranscript(entries)
    .map((entry) => {
      // Without an id, because a fact has to cite the words that go with it.
      const movement = bodyMovementLine(entry);
      if (movement !== null) return `${roleNames.charName?.trim() || 'assistant'}: ${movement}`;
      let speaker: string;
      if (entry.role === 'assistant') {
        speaker = roleNames.charName?.trim() || entry.authorName?.trim() || 'assistant';
      } else {
        speaker = entry.authorName?.trim() || roleNames.userName?.trim() || 'user';
      }
      const addressing = parseSessionMessageAddressing(entry.metadata);
      const platformSource = addressing
        ? `[platform_source: ${addressing.source}] `
        : '';
      const author = addressing
        ? `[author: ${addressing.author.authorName} (author_id=${addressing.author.authorId})] `
        : '';
      const observer = addressing
        ? `[observer: ${addressing.observer.authorName} (author_id=${addressing.observer.authorId})] `
        : '';
      const channelScope = addressing
        ? `[channel_scope: ${addressing.channel.scope}] `
        : '';
      const channel = addressing
        ? `[channel_id: ${addressing.channel.channelId}] `
        : '';
      const thread = addressing?.channel.threadId
        ? `[thread_id: ${addressing.channel.threadId}] `
        : '';
      const mentionedTargets = addressing?.mentionedTargets.length
        ? `[mentioned_targets: ${addressing.mentionedTargets
          .map(target => `${target.authorName} (author_id=${target.authorId})`)
          .join(', ')}] `
        : '';
      const turnReplyToMessageId = entry.metadata?.includes('"replyToMessageId"')
        ? resolveSessionEntryTurnContext(entry).replyToMessageId
        : undefined;
      const replyTarget = addressing?.replyTarget;
      const replyLineage = replyTarget
        ? `[reply_target: message_id=${replyTarget.messageId}${replyTarget.author
          ? `, ${replyTarget.author.authorName} (author_id=${replyTarget.author.authorId})`
          : ', author=unresolved'}] `
        : turnReplyToMessageId
          ? `[reply_target: message_id=${turnReplyToMessageId}, author=unresolved] `
        : '';
      const resolvedAddressee = addressing
        ? `[resolved_addressee: ${formatResolvedAddressee(addressing.resolvedAddressee)}] `
        : '';
      return `[message_id:${entry.id}] ${platformSource}${author}${observer}${channelScope}${channel}${thread}${mentionedTargets}${replyLineage}${resolvedAddressee}${speaker}: ${entry.content}`;
    })
    .join('\n');
}

function formatResolvedAddressee(
  addressee: NonNullable<ReturnType<typeof parseSessionMessageAddressing>>['resolvedAddressee'],
): string {
  if (addressee.kind === 'participants') {
    return addressee.participants
      .map(participant => (
        `${participant.authorName} (author_id=${participant.authorId}; evidence=${participant.evidence.join('+')})`
      ))
      .join(', ');
  }
  if (addressee.kind === 'unresolved_reply') {
    return `unresolved_reply (message_id=${addressee.messageId})`;
  }
  return addressee.threadId
    ? `room (channel_id=${addressee.channelId}; thread_id=${addressee.threadId})`
    : `room (channel_id=${addressee.channelId})`;
}

export function mergeExtractedFactGroups(
  factGroups: readonly (readonly ExtractedFact[])[],
): ExtractedFact[] {
  const mergedFacts: ExtractedFact[] = [];
  const factIndexByKey = new Map<string, number>();

  for (const group of factGroups) {
    for (const fact of group) {
      const normalized = normalizeExtractedFact(fact);
      const key = `${normalized.type}|${normalizeFactKey(normalized.text)}`;
      const existingIndex = factIndexByKey.get(key);
      if (existingIndex === undefined) {
        factIndexByKey.set(key, mergedFacts.length);
        mergedFacts.push(normalized);
        continue;
      }

      const existing = mergedFacts[existingIndex];
      mergedFacts[existingIndex] = existing
        ? mergeExtractedFact(existing, normalized)
        : normalized;
    }
  }

  return mergedFacts;
}

function normalizeExtractedFact(fact: ExtractedFact): ExtractedFact {
  const consentFlags = normalizeConsentFlags(fact.consentFlags);

  return {
    ...fact,
    text: fact.text.trim(),
    tags: normalizeMemoryTags(fact.tags),
    ...(Object.keys(consentFlags).length > 0 ? { consentFlags } : {}),
  };
}

function normalizeFactKey(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

function mergeExtractedFact(existing: ExtractedFact, incoming: ExtractedFact): ExtractedFact {
  return {
    ...existing,
    importance: Math.max(existing.importance, incoming.importance),
    confidence: Math.max(existing.confidence, incoming.confidence),
    emotionalValence: selectDominantEmotionalValence(existing.emotionalValence, incoming.emotionalValence),
    tags: normalizeMemoryTags([...existing.tags, ...incoming.tags]),
    retentionClass: resolveRetentionClass(existing, incoming),
    sensitivity: resolveSensitivity(existing.sensitivity, incoming.sensitivity),
    consentFlags: resolveConsentFlags(existing.consentFlags, incoming.consentFlags),
  };
}

function selectDominantEmotionalValence(left: number, right: number): number {
  return Math.abs(right) > Math.abs(left) ? right : left;
}

function resolveRetentionClass(
  existing: ExtractedFact,
  incoming: ExtractedFact,
): ExtractedFact['retentionClass'] {
  if (existing.retentionClass === 'durable' || incoming.retentionClass === 'durable') {
    return 'durable';
  }
  return existing.retentionClass ?? incoming.retentionClass;
}

function resolveSensitivity(
  left: SensitivityLevel | undefined,
  right: SensitivityLevel | undefined,
): SensitivityLevel | undefined {
  if (!left) return right;
  if (!right) return left;
  return sensitivityOrd(left) >= sensitivityOrd(right) ? left : right;
}

function resolveConsentFlags(
  left: ConsentFlags | undefined,
  right: ConsentFlags | undefined,
): ConsentFlags | undefined {
  const merged = normalizeConsentFlags({
    ...(left ?? {}),
    ...(right ?? {}),
  });
  return Object.keys(merged).length > 0 ? merged : undefined;
}
