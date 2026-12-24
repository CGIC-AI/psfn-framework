import { createHash } from 'node:crypto';
import type { LLMProviderPort } from '../../../core/agent/contracts.js';
import type { SessionEntry } from '../../../core/session/types.js';
import { createComponentLogger } from '../../../shared/logger.js';
import { formatErrorCauseChain, toError } from '../../../shared/utils/errors.js';
import { toIsoInstant } from '../../../shared/utils/timing.js';
import type {
  Episode,
  EpisodeArc,
  EpisodeArtifactRef,
  EpisodeMachineSignals,
  EpisodeProvenanceRef,
  EpisodeSalience,
  EpisodeSpanRef,
} from '../../../shared/contracts/episodic-memory.js';
import type {
  EpisodeCandidateDecision,
  EpisodeCandidateDecisionStatus,
  EpisodicProcessingWatermark,
  EpisodicProcessingWatermarkScope,
  EpisodicStorePort,
  FirstPersonPreservingEpisodicStorePort,
} from './store-port.js';
import {
  buildArcInput,
  compareConsolidationScores,
  episodesShareLinkableScope,
  findRelatedSource,
  mergeEpisodeWithCandidate,
  scoreConsolidationCandidate,
  type ConsolidationCandidateScore,
  type EpisodeCandidateInput,
} from './synthesis/consolidation.js';
import {
  classifyEpisodeThemes,
  type EpisodicThemeDecisionPort,
} from './theme-classification.js';
import { resolveEpisodeParticipantContactIds } from './synthesis/participant-attribution.js';
import {
  proposeTopicSegments,
  type TopicSegmentRepair,
  type TopicSegmentationResult,
} from './topic-segmentation.js';
import { applyThreadUnionForArc, type ThreadAssignmentEvent } from './thread-assignment.js';
import type { PersonaPreamblePort } from '../../../core/identity/persona-preamble.js';
import { resolveEpisodeSessionEntryTurnId } from './turn-reference.js';
import { parseIntakeScreeningMetadata } from '../../../core/session/intake-screening-metadata.js';
import { isRuntimeAuthoredFallbackSessionEntry } from '../../../core/session/runtime-fallback-provenance.js';
import { positiveIntegerOr } from '../../../shared/utils/numeric.js';
import { findModelBudgetRefusal } from '../model-budget-deferral.js';

const log = createComponentLogger('EpisodicSynthesis');

export interface EpisodicSynthesisSessionReader {
  getRecentMessages(channelId: string, limit: number): SessionEntry[];
}

/**
 * Typed segmentation outcome per gated chunk (E5.4). Failures are visible,
 * never silent: a malformed proposal emits `outcome: 'failed'` and the run
 * writes/claims nothing for that chunk (watermark not advanced past it).
 */
export interface EpisodeSegmentationEvent {
  sessionId: string;
  channelId: string;
  outcome: 'segmented' | 'failed';
  chunkEntryCount: number;
  segmentCount: number;
  heldBackEntryCount: number;
  /** Deterministic corrections applied to the accepted proposal (iu7v0). */
  repairs?: TopicSegmentRepair[];
  /** The first proposal was rejected and one corrective retry was accepted. */
  correctiveRetry?: boolean;
  error?: string;
  timestamp: number;
}

export interface EpisodicTopicSegmentationOptions {
  /** JSON-owned enable flag (scheduler.json episodeSynthesis.topicSegmentationEnabled). */
  enabled: boolean;
  /** Required when enabled — segmentation never silently degrades to deterministic cuts. */
  llmProvider?: Pick<LLMProviderPort, 'complete'> | null;
  /** Segmentation telemetry sink; wired to the runtime event bus by composition. */
  onEvent?: (event: EpisodeSegmentationEvent) => void;
  /** Shared persona preamble service (E6.1); soft persona framing before the segmentation task prompt. */
  personaPreamble?: PersonaPreamblePort | null;
  now?: () => number;
}

export interface EpisodicSynthesisOptions {
  transcriptMessageLimit?: number;
  maxEpisodesPerRun?: number;
  maxPriorCandidates?: number;
  gapSplitMinutes?: number;
  maxEntriesPerEpisode?: number;
  /** Injectable runtime clock used to keep durable watermarks out of the future. */
  now?: () => number;
  /** Salience minimum: conversational entries required for a group to count. */
  minConversationalEntries?: number;
  /** Salience minimum: single-entry character floor for one-entry groups. */
  minSingleEntryChars?: number;
  /**
   * Contextual topic cutting inside deterministic chunk bounds (E5.4).
   * Absent or disabled => deterministic behavior is byte-identical.
   */
  topicSegmentation?: EpisodicTopicSegmentationOptions;
  /**
   * Safety bound on a single arc-driven topic-thread merge (apq0). Defaults to
   * DEFAULT_MAX_THREAD_EPISODES; a losing thread larger than this is left
   * unmerged fail-safe and surfaced through onThreadAssignment.
   */
  maxThreadEpisodes?: number;
  /** Topic-thread materialization telemetry sink (apq0). */
  onThreadAssignment?: (event: ThreadAssignmentEvent) => void;
  /** Low-cost decision runtime for semantic episode theme classification (eoj3s.1). */
  decisions?: EpisodicThemeDecisionPort | null;
}

export interface EpisodicSynthesisRunInput {
  sessionId: string;
  sourceMessageId?: string;
  /**
   * The session has gone idle (d5e0p.2): no continuation will arrive, so an
   * open trailing topic is episodized instead of held back for the next pass.
   */
  finalPass?: boolean;
}

export interface EpisodicSynthesisRunResult {
  consideredEntries: number;
  /** Entries dropped because another live episode already claims them. */
  claimedEntriesSkipped: number;
  candidateEpisodeCount: number;
  createdEpisodes: Episode[];
  skippedEpisodeIds: string[];
  linkedArcs: EpisodeArc[];
  /**
   * Entries held back as an unfinished trailing topic (not claimed, no
   * episode); they roll into the next pass. Always 0 in deterministic mode.
   */
  heldBackEntryCount: number;
  /** Chunks whose segmentation output failed schema validation (fail closed). */
  segmentationFailedChunkCount: number;
  /**
   * The error that failed the chunk, unchanged, so the lane both records its
   * root cause and can tell a pre-dispatch budget refusal from a failure (zwwo0).
   */
  segmentationFailure?: Error;
}

export interface EpisodicSynthesisWatermarkScope {
  sessionId: string;
  threadId?: string;
  channelId?: string;
}

export interface EpisodicSynthesisProcessingWatermark extends EpisodicSynthesisWatermarkScope {
  highWaterTurnId?: string;
  highWaterMessageId?: string;
  processedStartedAt: string;
  processedEndedAt: string;
  updatedAt: string;
  canonicalEpisodeIds: string[];
  skippedEpisodeIds: string[];
}

interface EpisodeGroup {
  entries: SessionEntry[];
  topic?: string;
}

interface SynthesisRunState {
  durableWatermark: EpisodicProcessingWatermark | undefined;
  createdEpisodes: Episode[];
  skippedEpisodeIds: string[];
  linkedArcs: EpisodeArc[];
  /** Candidates materialized this run; capped by maxEpisodesPerRun. */
  candidatesProcessed: number;
}

interface SegmentationRunOutcome {
  heldBackEntryCount: number;
  segmentationFailedChunkCount: number;
  candidateEpisodeCount: number;
  segmentationFailure?: Error;
}

interface CandidateDecisionResult {
  status: EpisodeCandidateDecisionStatus;
  action: 'create' | 'extend' | 'discard';
  reason: string;
  canonicalEpisode: Episode;
  sourceEpisode?: Episode;
  score?: ConsolidationCandidateScore;
}

const DEFAULT_TRANSCRIPT_MESSAGE_LIMIT = 96;
const DEFAULT_MAX_EPISODES_PER_RUN = 6;
const DEFAULT_MAX_PRIOR_CANDIDATES = 24;
const DEFAULT_GAP_SPLIT_MINUTES = 45;
const DEFAULT_MAX_ENTRIES_PER_EPISODE = 14;
const DEFAULT_MAX_THREAD_EPISODES = 500;
const MIN_CONVERSATIONAL_ENTRIES = 2;
const MIN_SINGLE_ENTRY_CHARS = 120;
const MIN_CONSOLIDATION_SEARCH_WINDOW_MS = 2 * 60 * 60_000;
const MAX_CONSOLIDATION_SEARCH_WINDOW_MS = 24 * 60 * 60_000;
const WATERMARK_LOOKBACK_MS = Math.max(10 * 60_000, 45 * 60_000);
const EPISODIC_SYNTHESIS_PROCESSOR = 'episodic_synthesis';
const CLAIM_LOOKUP_CHUNK_SIZE = 200;
const MINUTE_MS = 60_000;
const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SEGMENTATION_OUTER_CHUNK_MULTIPLIER = 4;


function normalizeBoundedUnit(value: number): number {
  return Math.max(0, Math.min(1, Number(value.toFixed(3))));
}

function stableHash(parts: readonly string[]): string {
  return createHash('sha256')
    .update(parts.join('\u001f'))
    .digest('hex')
    .slice(0, 24);
}

function stableId(prefix: string, parts: readonly string[]): string {
  return `${prefix}:${stableHash(parts)}`;
}

function toIso(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function toUtcDay(timestamp: number): string {
  return toIso(timestamp).slice(0, 10);
}

function isCanonicalIsoInstant(value: string): boolean {
  return ISO_INSTANT_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

function normalizeContent(content: string): string {
  return content.replace(/\s+/g, ' ').trim();
}

function isConversational(entry: SessionEntry): boolean {
  return (entry.role === 'user' || entry.role === 'assistant') && normalizeContent(entry.content).length > 0;
}

function getTurnId(entry: SessionEntry): string {
  return resolveEpisodeSessionEntryTurnId(entry);
}

/**
 * Deterministic per-source-message claim key. One live episode may hold the
 * active claim for a key; synthesis drops claimed messages from its input.
 */
export function sessionEntryClaimKey(entry: Pick<SessionEntry, 'channelId' | 'id'>): string {
  return `l0-message:${entry.channelId}:${entry.id}`;
}

function getEntryFingerprint(entry: SessionEntry): string {
  return stableHash([
    entry.channelId,
    String(entry.id),
    String(entry.timestamp),
    entry.role,
    normalizeContent(entry.content).slice(0, 240),
  ]);
}

function compareEntries(left: SessionEntry, right: SessionEntry): number {
  if (left.timestamp !== right.timestamp) return left.timestamp - right.timestamp;
  if (left.channelId !== right.channelId) return left.channelId.localeCompare(right.channelId);
  return left.id - right.id;
}

function groupEntries(
  entries: readonly SessionEntry[],
  options: {
    gapSplitMs: number;
    maxEntriesPerEpisode: number;
    minConversationalEntries: number;
    minSingleEntryChars: number;
  },
): EpisodeGroup[] {
  const groups: EpisodeGroup[] = [];
  let current: SessionEntry[] = [];

  for (const entry of entries) {
    const previous = current.at(-1);
    const startsNewGroup = previous
      && (
        toUtcDay(previous.timestamp) !== toUtcDay(entry.timestamp)
        || entry.timestamp - previous.timestamp >= options.gapSplitMs
        || current.length >= options.maxEntriesPerEpisode
      );

    if (startsNewGroup && current.length > 0) {
      groups.push({ entries: current });
      current = [];
    }
    current.push(entry);
  }

  if (current.length > 0) {
    groups.push({ entries: current });
  }

  return groups.filter(group => isSalientGroup(group.entries, options));
}

function isSalientGroup(
  entries: readonly SessionEntry[],
  minimums: { minConversationalEntries: number; minSingleEntryChars: number },
): boolean {
  if (entries.length >= minimums.minConversationalEntries) {
    return true;
  }
  const totalChars = entries.reduce((sum, entry) => sum + normalizeContent(entry.content).length, 0);
  return totalChars >= minimums.minSingleEntryChars;
}

function summarizeTitle(
  entries: readonly SessionEntry[],
  themes: readonly string[],
  topic?: string,
): string {
  const normalizedTopic = topic?.trim();
  if (normalizedTopic && normalizedTopic.length > 0) {
    return normalizedTopic;
  }
  const firstUserEntry = entries.find(entry => entry.role === 'user') ?? entries.at(0);
  if (!firstUserEntry) {
    return `Conversation about ${themes.slice(0, 2).join(' and ')}`;
  }
  const text = normalizeContent(firstUserEntry.content);
  if (text.length > 0) {
    const clipped = text.length > 72 ? `${text.slice(0, 69)}...` : text;
    return clipped;
  }
  return `Conversation about ${themes.slice(0, 2).join(' and ')}`;
}

function summarizeLandmark(entries: readonly SessionEntry[], themes: readonly string[]): string {
  const first = entries.at(0);
  const last = entries.at(-1);
  if (!first || !last) {
    throw new Error('Cannot summarize an empty episode group');
  }
  const userTurns = entries.filter(entry => entry.role === 'user').length;
  const assistantTurns = entries.filter(entry => entry.role === 'assistant').length;
  return [
    `A ${entries.length}-message exchange`,
    `with ${userTurns} Participant turn${userTurns === 1 ? '' : 's'}`,
    `and ${assistantTurns} assistant turn${assistantTurns === 1 ? '' : 's'}`,
    `around ${themes.slice(0, 3).join(', ')}`,
    `from ${toIso(first.timestamp)}`,
    `to ${toIso(last.timestamp)}.`,
  ].join(' ');
}

function inferSalience(entries: readonly SessionEntry[], themes: readonly string[]): EpisodeSalience {
  const totalChars = entries.reduce((sum, entry) => sum + normalizeContent(entry.content).length, 0);
  const userTurns = entries.filter(entry => entry.role === 'user').length;
  const score = normalizeBoundedUnit(0.35 + Math.min(0.3, entries.length / 40) + Math.min(0.2, totalChars / 4000));
  const novelty = normalizeBoundedUnit(Math.min(0.85, themes.length / 8 + userTurns / 30));
  return {
    score,
    novelty,
    emotionalIntensity: inferEmotionalIntensity(entries),
  };
}

function inferEmotionalIntensity(entries: readonly SessionEntry[]): number {
  const text = entries.map(entry => entry.content).join(' ').toLowerCase();
  const markers = ['!', 'urgent', 'blocked', 'worried', 'excited', 'frustrated', 'love', 'hate'];
  const hits = markers.reduce((count, marker) => count + (text.includes(marker) ? 1 : 0), 0);
  return normalizeBoundedUnit(Math.min(0.8, 0.1 + hits * 0.12));
}

/**
 * Machine signals sidecar (bead h4fp.6). Deterministic keyword/VAD heuristics
 * produce TOPIC TAGS and a fallible machine VAD estimate — explicitly NOT the
 * companion's felt affect. A synthesized episode is born affect-empty; these
 * signals are retrieval hints in a clearly machine-labeled field, and the
 * episode's felt meaning is authored only by her (the `meaning` field, dream
 * pass). See mirrors-and-letters.md "Episodes: candidates, not verdicts".
 */
function buildMachineSignals(entries: readonly SessionEntry[]): EpisodeMachineSignals {
  const text = entries.map(entry => entry.content).join(' ').toLowerCase();
  const topicTags = new Set<string>();
  let valence = 0;

  if (/\b(thanks|great|good|love|excited|excellent)\b/.test(text)) {
    topicTags.add('positive');
    valence += 0.25;
  }
  if (/\b(blocked|worry|worried|bad|hate|frustrated|issue|bug)\b/.test(text)) {
    topicTags.add('concerned');
    valence -= 0.25;
  }
  if (/\b(plan|implement|debug|fix|ship|test|review)\b/.test(text)) {
    topicTags.add('focused');
  }

  return {
    source: 'deterministic_synthesis',
    topicTags: [...topicTags].sort(),
    vad: {
      valence: normalizeBoundedUnit((valence + 1) / 2) * 2 - 1,
      arousal: inferEmotionalIntensity(entries),
      dominance: 0.5,
    },
  };
}

function buildSpanRef(sessionId: string, entries: readonly SessionEntry[]): EpisodeSpanRef {
  const first = entries.at(0);
  const last = entries.at(-1);
  if (!first || !last) {
    throw new Error('Cannot build an episode span for an empty group');
  }
  return {
    spanId: stableId('l0-session-span', [
      sessionId,
      String(first.id),
      String(last.id),
      String(first.timestamp),
      String(last.timestamp),
    ]),
    channelId: first.channelId,
    sessionId,
    startTurnId: getTurnId(first),
    endTurnId: getTurnId(last),
    startedAt: toIso(first.timestamp),
    endedAt: toIso(last.timestamp),
  };
}

function parseMetadataRecord(entry: SessionEntry): Record<string, unknown> | null {
  if (!entry.metadata) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry.metadata) as unknown;
  } catch {
    return null;
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null;
}

function metadataString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

/**
 * Admission identity persisted on one source entry by the intake firewall
 * (htm9.2). Unreadable screening metadata yields no identity: the episode then
 * classifies as `uncertain` under a CogSec case, which is the safe direction.
 * A multi-envelope entry (body plus attachments) contributes only when its
 * envelopes agree on one id — an ambiguous binding is no binding.
 */
function resolveEntryAdmissionIdentity(
  entry: SessionEntry,
): { envelopeId: string; receiptId?: string } | undefined {
  let screening;
  try {
    screening = parseIntakeScreeningMetadata(entry.metadata);
  } catch (error) {
    log.warn('Malformed intake screening metadata on episode source entry; recording no admission identity', {
      channelId: entry.channelId,
      entryId: entry.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
  if (!screening) return undefined;
  const envelopeIds = new Set(screening.envelopes.map(snapshot => snapshot.envelopeId));
  if (envelopeIds.size !== 1) return undefined;
  const [snapshot] = screening.envelopes;
  if (!snapshot) return undefined;
  const receiptId = screening.envelopes
    .map(candidate => candidate.receiptId)
    .find((candidate): candidate is string => typeof candidate === 'string');
  return {
    envelopeId: snapshot.envelopeId,
    ...(receiptId ? { receiptId } : {}),
  };
}

function buildProvenanceRefs(
  sessionId: string,
  spanRef: EpisodeSpanRef,
  entries: readonly SessionEntry[],
): EpisodeProvenanceRef[] {
  const provenance = new Map<string, EpisodeProvenanceRef>();
  provenance.set(`l0_span:${spanRef.spanId}`, { kind: 'l0_span', refId: spanRef.spanId });
  provenance.set(`session:${sessionId}`, { kind: 'session', refId: sessionId });

  for (const entry of entries.slice(0, 12)) {
    const turnId = getTurnId(entry);
    // ccgdz.3: the turn ref carries the admission identity of the bytes this
    // entry was admitted under, so an episode derived from a poisoned envelope
    // is reachable by identity rather than by session co-location. Several
    // entries may share a turn; the first entry carrying identity wins and a
    // later identity-free entry never clears it.
    const existingTurnRef = provenance.get(`turn:${turnId}`);
    const admission = existingTurnRef?.envelopeId === undefined
      ? resolveEntryAdmissionIdentity(entry)
      : undefined;
    // f54sx (via ccgdz.8): a turn whose text the RUNTIME authored is recorded
    // as such rather than dropped. The marker is sticky across the entries
    // sharing a turn — one runtime-authored entry makes the derivation
    // runtime-touched, and a later companion-authored entry on the same turn
    // never clears it, exactly as an admission identity is never cleared.
    const runtimeAuthored = (existingTurnRef?.authoredBy === 'runtime')
      || isRuntimeAuthoredFallbackSessionEntry(entry);
    if (!existingTurnRef || admission || runtimeAuthored) {
      provenance.set(`turn:${turnId}`, {
        kind: 'turn',
        refId: turnId,
        ...(existingTurnRef?.envelopeId !== undefined
          ? {
            envelopeId: existingTurnRef.envelopeId,
            ...(existingTurnRef.receiptId !== undefined
              ? { receiptId: existingTurnRef.receiptId }
              : {}),
          }
          : {}),
        ...(admission ?? {}),
        ...(runtimeAuthored ? { authoredBy: 'runtime' as const } : {}),
      });
    }
    const metadata = parseMetadataRecord(entry);
    if (!metadata) continue;
    const operatorNoteId = metadataString(metadata, [
      'operatorNoteId',
      'operator_note_id',
      'operatorNoteRef',
      'operator_note_ref',
    ]);
    if (operatorNoteId) {
      provenance.set(`operator_note:${operatorNoteId}`, {
        kind: 'operator_note',
        refId: operatorNoteId,
      });
    }
  }

  return [...provenance.values()];
}

/**
 * The entries an episode's NARRATIVE is derived from (f54sx, via ccgdz.8).
 *
 * Runtime-authored fallback notices are delivered on her channel but are not
 * her speech, and the extraction, trigger-count and emotion-appraisal readers
 * already refuse to read them as such. Letting them shape an episode's title,
 * themes, landmark, salience or machine signals would do exactly what those
 * readers exist to prevent, one layer further out.
 *
 * They stay in the GROUP: spans, claim keys, fingerprints and provenance are
 * computed over every entry, so the chain records that the notice happened and
 * that this episode is derived from it. If a group is nothing but runtime
 * notices, the narrative falls back to all of them rather than to nothing —
 * an untitled episode would hide the group instead of describing it.
 */
function narrativeEntries(entries: readonly SessionEntry[]): readonly SessionEntry[] {
  const authored = entries.filter(
    entry => !isRuntimeAuthoredFallbackSessionEntry(entry),
  );
  return authored.length > 0 ? authored : entries;
}

function buildEpisodeInput(
  sessionId: string,
  group: EpisodeGroup,
  themes: string[],
): EpisodeCandidateInput {
  const entries = group.entries;
  const first = entries.at(0);
  const last = entries.at(-1);
  if (!first || !last) {
    throw new Error('Cannot synthesize an empty episode group');
  }

  const narrative = narrativeEntries(entries);
  const spanRef = buildSpanRef(sessionId, entries);
  const id = stableId('episode', [
    sessionId,
    spanRef.spanId,
    ...entries.map(getEntryFingerprint),
  ]);

  return {
    id,
    title: summarizeTitle(narrative, themes, group.topic),
    landmark: summarizeLandmark(narrative, themes),
    startedAt: toIso(first.timestamp),
    endedAt: toIso(last.timestamp),
    // apq0: a new episode seeds its OWN singleton topic thread (threadId = its
    // own id), not the session id. Arc formation then unions arc-linked
    // episodes into shared topic threads. Keying threadId to sessionId is what
    // produced the unbounded per-channel mega-thread.
    threadId: id,
    channelId: first.channelId,
    // bs4m0: proven canonical attribution only — never the raw authorId.
    participantContactIds: resolveEpisodeParticipantContactIds(entries),
    salience: inferSalience(narrative, themes),
    // Episodes are born affect-empty (bead h4fp.6): machine emotion heuristics
    // must never masquerade as her felt affect. The keyword/VAD signals move to
    // the clearly machine-labeled `machineSignals` sidecar; the affect field is
    // authored only by her, later, in review.
    affect: { labels: [] },
    machineSignals: buildMachineSignals(narrative),
    themes,
    spanRefs: [spanRef],
    artifactRefs: inferArtifactRefs(entries),
    provenanceRefs: buildProvenanceRefs(sessionId, spanRef, entries),
  };
}

function inferArtifactRefs(entries: readonly SessionEntry[]): EpisodeArtifactRef[] {
  const refs = new Map<string, EpisodeArtifactRef>();
  for (const entry of entries) {
    const parsed = parseMetadataRecord(entry);
    if (!parsed) continue;
    const artifacts = (parsed as { artifacts?: unknown }).artifacts;
    if (!Array.isArray(artifacts)) continue;
    for (const artifact of artifacts) {
      if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) continue;
      const record = artifact as Record<string, unknown>;
      const artifactId = typeof record.artifactId === 'string'
        ? record.artifactId.trim()
        : typeof record.id === 'string'
          ? record.id.trim()
          : '';
      if (!artifactId) continue;
      refs.set(artifactId, {
        artifactId,
        ...(typeof record.artifactType === 'string' && record.artifactType.trim()
          ? { artifactType: record.artifactType.trim() }
          : {}),
        ...(typeof record.uri === 'string' && record.uri.trim() ? { uri: record.uri.trim() } : {}),
        ...(typeof record.path === 'string' && record.path.trim() ? { path: record.path.trim() } : {}),
        ...(typeof record.createdAt === 'string' && isCanonicalIsoInstant(record.createdAt.trim())
          ? { createdAt: record.createdAt.trim() }
          : {}),
      });
    }
  }
  return [...refs.values()];
}

function mergeStringSets(left: readonly string[], right: readonly string[]): string[] {
  return [...new Set([...left, ...right])].sort();
}

function stringArrayFromRecord(
  record: Record<string, unknown> | undefined,
  key: string,
): string[] {
  const value = record?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

export class EpisodicSynthesizer {
  private readonly store: Pick<
    EpisodicStorePort,
    | 'createEpisode'
    | 'getEpisode'
    | 'searchByTime'
    | 'searchByThread'
    | 'repointThreadMembers'
    | 'writeEpisodeArc'
    | 'getProcessingWatermark'
    | 'upsertProcessingWatermark'
    | 'writeEpisodeCandidateDecision'
    | 'writeEpisodeLineage'
    | 'claimEpisodeMessages'
    | 'listEpisodeMessageClaims'
  > & Pick<FirstPersonPreservingEpisodicStorePort, 'updateEpisodePreservingFirstPersonFields'>;
  private readonly sessionReader: EpisodicSynthesisSessionReader;
  private readonly maxThreadEpisodes: number;
  private readonly onThreadAssignment?: (event: ThreadAssignmentEvent) => void;
  private readonly transcriptMessageLimit: number;
  private readonly maxEpisodesPerRun: number;
  private readonly maxPriorCandidates: number;
  private readonly gapSplitMs: number;
  private readonly maxEntriesPerEpisode: number;
  private readonly minConversationalEntries: number;
  private readonly minSingleEntryChars: number;
  private readonly segmentationEnabled: boolean;
  private readonly segmentationProvider: Pick<LLMProviderPort, 'complete'> | null;
  private readonly segmentationPersonaPreamble: PersonaPreamblePort | null;
  private readonly onSegmentationEvent?: (event: EpisodeSegmentationEvent) => void;
  private readonly segmentationNow: () => number;
  private readonly decisions: EpisodicThemeDecisionPort | null;
  private readonly now: () => number;
  private readonly processingWatermarks = new Map<string, EpisodicSynthesisProcessingWatermark>();

  constructor(
    store: Pick<
      EpisodicStorePort,
      | 'createEpisode'
      | 'getEpisode'
      | 'searchByTime'
      | 'searchByThread'
      | 'repointThreadMembers'
      | 'writeEpisodeArc'
      | 'getProcessingWatermark'
      | 'upsertProcessingWatermark'
      | 'writeEpisodeCandidateDecision'
      | 'writeEpisodeLineage'
      | 'claimEpisodeMessages'
      | 'listEpisodeMessageClaims'
    > & Pick<FirstPersonPreservingEpisodicStorePort, 'updateEpisodePreservingFirstPersonFields'>,
    sessionReader: EpisodicSynthesisSessionReader,
    options: EpisodicSynthesisOptions = {},
  ) {
    this.store = store;
    this.sessionReader = sessionReader;
    this.transcriptMessageLimit = positiveIntegerOr(
      options.transcriptMessageLimit,
      DEFAULT_TRANSCRIPT_MESSAGE_LIMIT,
    );
    this.maxEpisodesPerRun = positiveIntegerOr(options.maxEpisodesPerRun, DEFAULT_MAX_EPISODES_PER_RUN);
    this.maxPriorCandidates = positiveIntegerOr(options.maxPriorCandidates, DEFAULT_MAX_PRIOR_CANDIDATES);
    this.gapSplitMs = positiveIntegerOr(options.gapSplitMinutes, DEFAULT_GAP_SPLIT_MINUTES) * MINUTE_MS;
    this.maxEntriesPerEpisode = positiveIntegerOr(
      options.maxEntriesPerEpisode,
      DEFAULT_MAX_ENTRIES_PER_EPISODE,
    );
    this.minConversationalEntries = positiveIntegerOr(
      options.minConversationalEntries,
      MIN_CONVERSATIONAL_ENTRIES,
    );
    this.minSingleEntryChars = positiveIntegerOr(
      options.minSingleEntryChars,
      MIN_SINGLE_ENTRY_CHARS,
    );
    this.maxThreadEpisodes = positiveIntegerOr(
      options.maxThreadEpisodes,
      DEFAULT_MAX_THREAD_EPISODES,
    );
    this.now = options.now ?? (() => Date.now());
    this.decisions = options.decisions ?? null;
    this.onThreadAssignment = options.onThreadAssignment;
    const segmentation = options.topicSegmentation;
    this.segmentationEnabled = segmentation?.enabled === true;
    this.segmentationProvider = segmentation?.llmProvider ?? null;
    this.segmentationPersonaPreamble = segmentation?.personaPreamble ?? null;
    if (this.segmentationEnabled && !this.segmentationProvider) {
      // Fail closed at composition time: an enabled flag without a provider
      // must never silently degrade to deterministic-only cutting.
      throw new Error(
        'EpisodicSynthesizer topic segmentation is enabled but no LLM provider was supplied',
      );
    }
    if (segmentation?.onEvent) {
      this.onSegmentationEvent = segmentation.onEvent;
    }
    this.segmentationNow = segmentation?.now ?? (() => Date.now());
  }

  getProcessingWatermark(
    scope: EpisodicSynthesisWatermarkScope,
  ): EpisodicSynthesisProcessingWatermark | undefined {
    const watermark = this.processingWatermarks.get(this.watermarkKey(scope));
    return watermark
      ? {
        ...watermark,
        canonicalEpisodeIds: [...watermark.canonicalEpisodeIds],
        skippedEpisodeIds: [...watermark.skippedEpisodeIds],
      }
      : undefined;
  }

  async run(input: EpisodicSynthesisRunInput): Promise<EpisodicSynthesisRunResult> {
    const rawEntries = this.sessionReader
      .getRecentMessages(input.sessionId, this.transcriptMessageLimit)
      .filter(isConversational)
      .sort(compareEntries);
    const watermarkScope = this.buildProcessingWatermarkScope(input, rawEntries[0]?.channelId ?? input.sessionId);
    let durableWatermark = await this.store.getProcessingWatermark(watermarkScope);
    durableWatermark = await this.repairFutureProcessingWatermark(rawEntries, durableWatermark);
    if (durableWatermark) this.rememberProcessingWatermark(durableWatermark);

    const lookbackEntries = this.applyWatermarkLookback(rawEntries, durableWatermark);
    // Hard claim rule: a message actively claimed by any episode can never
    // enter a new episode from this daytime synthesis path.
    const entries = await this.filterClaimedEntries(lookbackEntries);
    const claimedEntriesSkipped = lookbackEntries.length - entries.length;

    const outerMaxEntries = this.segmentationEnabled
      ? Math.min(
        this.transcriptMessageLimit,
        this.maxEntriesPerEpisode * SEGMENTATION_OUTER_CHUNK_MULTIPLIER,
      )
      : this.maxEntriesPerEpisode;
    const salientGroups = groupEntries(entries, {
      gapSplitMs: this.gapSplitMs,
      maxEntriesPerEpisode: outerMaxEntries,
      minConversationalEntries: this.minConversationalEntries,
      minSingleEntryChars: this.minSingleEntryChars,
    });
    const state: SynthesisRunState = {
      durableWatermark,
      createdEpisodes: [],
      skippedEpisodeIds: [],
      linkedArcs: [],
      candidatesProcessed: 0,
    };
    let candidateEpisodeCount: number;
    let heldBackEntryCount = 0;
    let segmentationFailedChunkCount = 0;
    let segmentationFailure: Error | undefined;

    if (this.segmentationEnabled) {
      const outcome = await this.runSegmentedGroups(input, salientGroups, state);
      candidateEpisodeCount = outcome.candidateEpisodeCount;
      heldBackEntryCount = outcome.heldBackEntryCount;
      segmentationFailedChunkCount = outcome.segmentationFailedChunkCount;
      segmentationFailure = outcome.segmentationFailure;
    } else {
      const groups = salientGroups.slice(-this.maxEpisodesPerRun);
      candidateEpisodeCount = groups.length;
      for (const group of groups) {
        await this.processCandidateGroup(input, group, state);
      }
    }

    return {
      consideredEntries: entries.length,
      claimedEntriesSkipped,
      candidateEpisodeCount,
      createdEpisodes: state.createdEpisodes,
      skippedEpisodeIds: state.skippedEpisodeIds,
      linkedArcs: state.linkedArcs,
      heldBackEntryCount,
      segmentationFailedChunkCount,
      ...(segmentationFailure ? { segmentationFailure } : {}),
    };
  }

  /**
   * Contextual topic cutting (E5.4). Deterministic chunk bounds stay the
   * outer limits; within each gated chunk the LLM proposes contiguous topic
   * segments. Chunks process oldest-first under the maxEpisodesPerRun budget;
   * anything not processed stays unclaimed with the watermark behind it, so
   * it remains visible to the next pass.
   */
  private async runSegmentedGroups(
    input: EpisodicSynthesisRunInput,
    groups: readonly EpisodeGroup[],
    state: SynthesisRunState,
  ): Promise<SegmentationRunOutcome> {
    if (!this.segmentationProvider) {
      throw new Error('EpisodicSynthesizer topic segmentation ran without an LLM provider');
    }
    let heldBackEntryCount = 0;
    let candidateEpisodeCount = 0;

    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      if (state.candidatesProcessed >= this.maxEpisodesPerRun) break;
      const group = groups.at(groupIndex);
      if (!group) continue;
      const isFinalGroup = groupIndex === groups.length - 1;
      const channelId = group.entries.at(0)?.channelId ?? input.sessionId;

      let proposal: TopicSegmentationResult;
      try {
        proposal = await proposeTopicSegments(this.segmentationProvider, {
          sessionId: input.sessionId,
          channelId,
          entries: group.entries,
        }, this.segmentationPersonaPreamble);
      } catch (error) {
        // Fail closed: no episode is written for this chunk, nothing from it
        // is claimed, and the run stops so the watermark never advances past
        // the chunk — its turns stay visible to the next pass.
        const message = formatErrorCauseChain(error);
        this.emitSegmentationEvent({
          sessionId: input.sessionId,
          channelId,
          outcome: 'failed',
          chunkEntryCount: group.entries.length,
          segmentCount: 0,
          heldBackEntryCount: 0,
          error: message,
        });
        // A budget refusal is reported once per blocked window by the lane
        // (zwwo0), not on every refused pass.
        const logLevel = findModelBudgetRefusal(error) ? 'debug' : 'warn';
        log[logLevel]('Topic segmentation failed closed; chunk left for the next pass', {
          sessionId: input.sessionId,
          channelId,
          chunkEntryCount: group.entries.length,
          error: message,
        });
        return {
          heldBackEntryCount,
          segmentationFailedChunkCount: 1,
          candidateEpisodeCount,
          segmentationFailure: toError(error),
        };
      }
      const segments = proposal.segments;
      if (proposal.repairs.length > 0 || proposal.correctiveRetry) {
        log.info('Topic segmentation proposal accepted after repair', {
          sessionId: input.sessionId,
          channelId,
          chunkEntryCount: group.entries.length,
          repairs: proposal.repairs,
          correctiveRetry: proposal.correctiveRetry,
        });
      }

      let heldForChunk = 0;
      const segmentGroups: EpisodeGroup[] = [];
      for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
        const segment = segments.at(segmentIndex);
        if (!segment) continue;
        const segmentEntries = group.entries.slice(segment.startIndex, segment.endIndex + 1);
        const isTrailingOpenTopic = isFinalGroup
          && !input.finalPass
          && segmentIndex === segments.length - 1
          && segment.status === 'open';
        if (isTrailingOpenTopic) {
          // Trailing holdback: the unfinished topic's turns are neither
          // claimed nor episodized; they roll into the next pass and join
          // the next episode if the topic continues. A deterministic bound
          // after a non-final chunk already closes its trailing topic.
          heldForChunk = segmentEntries.length;
          continue;
        }
        segmentGroups.push({ entries: segmentEntries, topic: segment.topic });
      }
      heldBackEntryCount += heldForChunk;
      this.emitSegmentationEvent({
        sessionId: input.sessionId,
        channelId,
        outcome: 'segmented',
        chunkEntryCount: group.entries.length,
        segmentCount: segments.length,
        heldBackEntryCount: heldForChunk,
        ...(proposal.repairs.length > 0 ? { repairs: proposal.repairs } : {}),
        ...(proposal.correctiveRetry ? { correctiveRetry: true } : {}),
      });

      for (const segmentGroup of segmentGroups) {
        if (state.candidatesProcessed >= this.maxEpisodesPerRun) break;
        const salient = isSalientGroup(segmentGroup.entries, {
          minConversationalEntries: this.minConversationalEntries,
          minSingleEntryChars: this.minSingleEntryChars,
        });
        if (!salient) continue;
        candidateEpisodeCount++;
        await this.processCandidateGroup(input, segmentGroup, state);
      }
    }

    return { heldBackEntryCount, segmentationFailedChunkCount: 0, candidateEpisodeCount };
  }

  private emitSegmentationEvent(event: Omit<EpisodeSegmentationEvent, 'timestamp'>): void {
    if (!this.onSegmentationEvent) return;
    this.onSegmentationEvent({ ...event, timestamp: this.segmentationNow() });
  }

  private async processCandidateGroup(
    input: EpisodicSynthesisRunInput,
    group: EpisodeGroup,
    state: SynthesisRunState,
  ): Promise<void> {
    state.candidatesProcessed++;
    const narrative = narrativeEntries(group.entries);
    const themes = await classifyEpisodeThemes({
      sessionId: input.sessionId,
      channelId: group.entries.at(0)?.channelId ?? input.sessionId,
      entries: narrative,
      ...(group.topic ? { topic: group.topic } : {}),
      decisions: this.decisions,
    });
    const episodeInput = buildEpisodeInput(input.sessionId, group, themes);
    const claims = group.entries.map(entry => ({
      claimKey: sessionEntryClaimKey(entry),
      turnId: getTurnId(entry),
      channelId: entry.channelId,
    }));
    const existing = await this.store.getEpisode(episodeInput.id);

    // Resolve which episode this candidate lands on BEFORE mutating store state,
    // then verify its source-message claims are available. A claim conflict must
    // abort the run without having created or extended an episode (mlwk.49);
    // otherwise a conflict leaves duplicate/extended episode state behind. New
    // episodes cannot be claimed before they exist (claims FK-reference the
    // episode), so this pre-check guards the mutation and the authoritative
    // claim write runs after.
    const consolidationTarget = existing
      ? null
      : await this.resolveConsolidationTarget(episodeInput, state.createdEpisodes);
    const survivingEpisodeId = existing?.id ?? consolidationTarget?.episode.id ?? episodeInput.id;
    await this.assertGroupClaimsAvailable(survivingEpisodeId, claims);

    let episode: Episode;
    let created = false;
    let decision: CandidateDecisionResult;
    if (existing) {
      episode = existing;
      state.skippedEpisodeIds.push(existing.id);
      decision = {
        status: 'superseded',
        action: 'discard',
        reason: 'candidate span already covered by canonical episode id',
        canonicalEpisode: episode,
      };
    } else if (consolidationTarget) {
      episode = await this.store.updateEpisodePreservingFirstPersonFields(
        mergeEpisodeWithCandidate(consolidationTarget.episode, episodeInput),
      );
      const currentRunIndex = state.createdEpisodes.findIndex(candidate => candidate.id === episode.id);
      if (currentRunIndex >= 0) {
        state.createdEpisodes[currentRunIndex] = episode;
      }
      state.skippedEpisodeIds.push(episode.id);
      decision = {
        status: 'merged',
        action: 'extend',
        reason: 'candidate span deterministically overlapped an active canonical episode',
        canonicalEpisode: episode,
        sourceEpisode: consolidationTarget.episode,
        score: consolidationTarget,
      };
    } else {
      // Near-real-time output is a CANDIDATE until the nightly sleep
      // cycle consolidates or confirms it (m58.1).
      episode = await this.store.createEpisode({ ...episodeInput, lifecycleStatus: 'candidate' });
      created = true;
      state.createdEpisodes.push(episode);
      decision = {
        status: 'canonical',
        action: 'create',
        reason: 'candidate span did not match an active canonical episode',
        canonicalEpisode: episode,
      };
    }

    // Authoritative claim for the surviving episode before recording downstream
    // artifacts; the pre-check above keeps a conflict from persisting a
    // created/extended episode.
    await this.store.claimEpisodeMessages({
      episodeId: episode.id,
      sessionId: input.sessionId,
      claims,
    });

    const candidateDecision = await this.persistCandidateDecisionAndWatermark(
      input,
      episodeInput,
      decision,
      state.durableWatermark,
    );
    state.durableWatermark = await this.updateWatermarkDecisionArtifacts(
      input,
      episodeInput,
      decision,
      state.durableWatermark,
      candidateDecision,
    );

    if (created) {
      const priorCandidates = await this.resolvePriorCandidates(episode, state.createdEpisodes);
      const related = findRelatedSource(episode, priorCandidates, group.topic);
      if (!related) return;
      const arc = await this.store.writeEpisodeArc(buildArcInput(related, episode, stableId));
      state.linkedArcs.push(arc);
      // If the process dies after the durable arc write but before the union,
      // EpisodeArcWeaver replays every persisted arc's thread assignment before
      // judging or writing new arcs. The two-step write is therefore retryable
      // even though this candidate's source turns are already claimed.
      // apq0: a thread-forming arc links two episodes into one topic thread.
      // Union their threads (deterministic min-id representative) so the
      // related prior episode and this one share a bounded topic thread; a
      // same_theme arc (shared broad themes only, d5e0p.1) leaves both
      // threads alone. Mutates the endpoints so a chained run converges
      // within the pass.
      await applyThreadUnionForArc(this.store, related.episode, episode, {
        arcKind: arc.arcKind,
        maxThreadEpisodes: this.maxThreadEpisodes,
        ...(this.onThreadAssignment ? { onEvent: this.onThreadAssignment } : {}),
      });
      await this.store.writeEpisodeLineage({
        id: stableId('episode-lineage', [related.episode.id, episode.id, candidateDecision.id]),
        sourceEpisodeId: related.episode.id,
        targetEpisodeId: episode.id,
        relation: 'derived_from',
        confidence: normalizeBoundedUnit(Math.max(0.45, Math.min(0.9, 0.55 + related.overlap * 0.1))),
        reason: 'new canonical episode linked to a related prior episode during synthesis',
        sourceRef: candidateDecision.id,
        provenanceRefs: episode.provenanceRefs,
        lineageJson: {
          schemaVersion: 1,
          candidateDecisionId: candidateDecision.id,
          relatedThemeOverlap: related.overlap,
        },
      });
    }
  }

  private async assertGroupClaimsAvailable(
    episodeId: string,
    claims: readonly { claimKey: string }[],
  ): Promise<void> {
    const claimKeys = claims.map(claim => claim.claimKey);
    for (let offset = 0; offset < claimKeys.length; offset += CLAIM_LOOKUP_CHUNK_SIZE) {
      const chunk = claimKeys.slice(offset, offset + CLAIM_LOOKUP_CHUNK_SIZE);
      const active = await this.store.listEpisodeMessageClaims({
        claimKeys: chunk,
        status: 'active',
        limit: chunk.length,
      });
      const conflict = active.find(claim => claim.episodeId !== episodeId);
      if (conflict) {
        throw new Error(
          `source message "${conflict.claimKey}" is already claimed by episode "${conflict.episodeId}"; `
          + `refusing to mutate episode "${episodeId}"`,
        );
      }
    }
  }

  private async filterClaimedEntries(entries: readonly SessionEntry[]): Promise<SessionEntry[]> {
    if (entries.length === 0) return [];
    const claimedKeys = new Set<string>();
    const keys = entries.map(sessionEntryClaimKey);
    for (let offset = 0; offset < keys.length; offset += CLAIM_LOOKUP_CHUNK_SIZE) {
      const chunk = keys.slice(offset, offset + CLAIM_LOOKUP_CHUNK_SIZE);
      const claims = await this.store.listEpisodeMessageClaims({
        claimKeys: chunk,
        status: 'active',
        limit: chunk.length,
      });
      for (const claim of claims) {
        claimedKeys.add(claim.claimKey);
      }
    }
    return entries.filter(entry => !claimedKeys.has(sessionEntryClaimKey(entry)));
  }

  private async resolvePriorCandidates(
    episode: Episode,
    currentRunEpisodes: readonly Episode[],
  ): Promise<Episode[]> {
    const dayWindowMs = 30 * 24 * 60 * 60 * 1000;
    const to = episode.startedAt;
    const from = new Date(Math.max(0, Date.parse(to) - dayWindowMs)).toISOString();
    const persisted = await this.store.searchByTime({
      from,
      to,
      limit: this.maxPriorCandidates,
    });
    return [...persisted, ...currentRunEpisodes]
      .filter(candidate => (
        candidate.id !== episode.id
        && candidate.startedAt <= episode.startedAt
        && episodesShareLinkableScope(episode, candidate)
      ))
      .sort((left, right) => {
        const startedDiff = Date.parse(right.startedAt) - Date.parse(left.startedAt);
        if (startedDiff !== 0) return startedDiff;
        return left.id.localeCompare(right.id);
      })
      .slice(0, this.maxPriorCandidates);
  }

  private async resolveConsolidationTarget(
    candidate: EpisodeCandidateInput,
    currentRunEpisodes: readonly Episode[],
  ): Promise<ConsolidationCandidateScore | null> {
    const startedAtMs = Date.parse(candidate.startedAt);
    const endedAtMs = Date.parse(candidate.endedAt);
    const durationMs = Math.max(0, endedAtMs - startedAtMs);
    const searchWindowMs = Math.min(
      MAX_CONSOLIDATION_SEARCH_WINDOW_MS,
      Math.max(MIN_CONSOLIDATION_SEARCH_WINDOW_MS, durationMs * 2),
    );
    const persisted = await this.store.searchByTime({
      from: new Date(Math.max(0, startedAtMs - searchWindowMs)).toISOString(),
      to: new Date(endedAtMs + searchWindowMs).toISOString(),
      limit: this.maxPriorCandidates,
    });
    const seenEpisodeIds = new Set<string>();
    const scores: ConsolidationCandidateScore[] = [];

    for (const episode of [...persisted, ...currentRunEpisodes]) {
      if (episode.id === candidate.id || seenEpisodeIds.has(episode.id)) continue;
      seenEpisodeIds.add(episode.id);
      const score = scoreConsolidationCandidate(candidate, episode);
      if (score) scores.push(score);
    }

    return scores.sort(compareConsolidationScores)[0] ?? null;
  }

  private watermarkKey(scope: EpisodicSynthesisWatermarkScope): string {
    return [
      scope.sessionId,
      scope.threadId ?? '',
      scope.channelId ?? '',
    ].join('\u001f');
  }

  private buildProcessingWatermarkScope(
    runInput: EpisodicSynthesisRunInput,
    channelId: string,
  ): EpisodicProcessingWatermarkScope {
    return {
      processor: EPISODIC_SYNTHESIS_PROCESSOR,
      sourceRef: runInput.sessionId,
      channelId,
      threadId: runInput.sessionId,
      sessionId: runInput.sessionId,
    };
  }

  private applyWatermarkLookback(
    entries: readonly SessionEntry[],
    watermark: EpisodicProcessingWatermark | undefined,
  ): SessionEntry[] {
    if (!watermark?.processedEndedAt) return [...entries];
    const processedEndedAtMs = Date.parse(watermark.processedEndedAt);
    if (!Number.isFinite(processedEndedAtMs)) {
      throw new Error(`Episodic synthesis watermark has invalid processedEndedAt "${watermark.processedEndedAt}"`);
    }
    if (processedEndedAtMs > this.now()) {
      log.warn('Ignoring future episodic synthesis watermark for lookback recovery', {
        watermarkId: watermark.id,
        processedEndedAt: watermark.processedEndedAt,
      });
      return [...entries];
    }
    const lookbackStart = processedEndedAtMs - Math.max(this.gapSplitMs, WATERMARK_LOOKBACK_MS);
    return entries.filter(entry => entry.timestamp >= lookbackStart);
  }

  private async repairFutureProcessingWatermark(
    entries: readonly SessionEntry[],
    watermark: EpisodicProcessingWatermark | undefined,
  ): Promise<EpisodicProcessingWatermark | undefined> {
    if (!watermark?.processedEndedAt) return watermark;
    const processedEndedAtMs = Date.parse(watermark.processedEndedAt);
    if (!Number.isFinite(processedEndedAtMs)) {
      throw new Error(`Episodic synthesis watermark has invalid processedEndedAt "${watermark.processedEndedAt}"`);
    }
    const nowMs = this.now();
    if (processedEndedAtMs <= nowMs) return watermark;

    const firstRetainedEntryAt = entries.at(0)?.timestamp;
    if (firstRetainedEntryAt !== undefined && !Number.isFinite(firstRetainedEntryAt)) {
      throw new Error('Episodic synthesis retained entry has an invalid timestamp');
    }
    // Rewind just before the oldest retained entry so Gate 1 cannot mistake
    // that entry for already-processed work. With no retained transcript, now
    // is a safe boundary: there is no earlier visible work to consume.
    const rewindBoundaryMs = firstRetainedEntryAt === undefined
      ? nowMs
      : Math.min(nowMs, Math.max(0, firstRetainedEntryAt - 1));
    const rewindBoundary = toIsoInstant(rewindBoundaryMs);
    const repairedAt = toIsoInstant(nowMs);
    const priorStartedAtMs = watermark.processedStartedAt
      ? Date.parse(watermark.processedStartedAt)
      : Number.NaN;
    if (watermark.processedStartedAt && !Number.isFinite(priorStartedAtMs)) {
      throw new Error(
        `Episodic synthesis watermark has invalid processedStartedAt "${watermark.processedStartedAt}"`,
      );
    }
    const processedStartedAt = Number.isFinite(priorStartedAtMs)
      && priorStartedAtMs <= rewindBoundaryMs
      ? watermark.processedStartedAt
      : rewindBoundary;
    const repaired = await this.store.upsertProcessingWatermark({
      ...watermark,
      processedStartedAt,
      processedEndedAt: rewindBoundary,
      lastProcessedAt: rewindBoundary,
      updatedAt: repairedAt,
      artifactsJson: {
        ...watermark.artifactsJson,
        futureWatermarkRepair: {
          repairedAt,
          rewindBoundary,
          previousProcessedStartedAt: watermark.processedStartedAt,
          previousProcessedEndedAt: watermark.processedEndedAt,
          previousLastProcessedAt: watermark.lastProcessedAt,
        },
      },
    });
    log.warn('Rewound future episodic synthesis watermark to the retained transcript boundary', {
      watermarkId: watermark.id,
      processedEndedAt: watermark.processedEndedAt,
      rewindBoundary,
    });
    return repaired;
  }

  private rememberProcessingWatermark(watermark: EpisodicProcessingWatermark): void {
    const scope: EpisodicSynthesisWatermarkScope = {
      sessionId: watermark.sessionId ?? watermark.sourceRef,
      ...(watermark.threadId ? { threadId: watermark.threadId } : {}),
      ...(watermark.channelId ? { channelId: watermark.channelId } : {}),
    };
    this.processingWatermarks.set(this.watermarkKey(scope), {
      ...scope,
      ...(watermark.highWaterTurnId ? { highWaterTurnId: watermark.highWaterTurnId } : {}),
      ...(watermark.highWaterMessageId ? { highWaterMessageId: watermark.highWaterMessageId } : {}),
      processedStartedAt: watermark.processedStartedAt ?? watermark.updatedAt,
      processedEndedAt: watermark.processedEndedAt ?? watermark.updatedAt,
      updatedAt: watermark.updatedAt,
      canonicalEpisodeIds: stringArrayFromRecord(watermark.nextWatermarkJson, 'canonicalEpisodeIds'),
      skippedEpisodeIds: stringArrayFromRecord(watermark.nextWatermarkJson, 'skippedEpisodeIds'),
    });
  }

  private async persistCandidateDecisionAndWatermark(
    runInput: EpisodicSynthesisRunInput,
    candidate: EpisodeCandidateInput,
    decision: CandidateDecisionResult,
    previous: EpisodicProcessingWatermark | undefined,
  ): Promise<EpisodeCandidateDecision> {
    // Reserve the watermark row (needed as the decision's FK target) WITHOUT
    // advancing the processed span. If the decision write below fails, the
    // durable watermark must not mark this span processed, or a later run
    // would skip it after lookback (mlwk.8). The span is advanced only after
    // the decision persists, via updateWatermarkDecisionArtifacts.
    const watermark = await this.upsertWatermarkForDecision(runInput, candidate, decision, previous, undefined, 'reserve');
    const candidateDecision = await this.store.writeEpisodeCandidateDecision({
      id: stableId('episode-candidate-decision', [
        watermark.id,
        candidate.id,
        decision.action,
        decision.canonicalEpisode.id,
      ]),
      candidateEpisodeId: decision.action === 'extend' ? undefined : decision.canonicalEpisode.id,
      canonicalEpisodeId: decision.canonicalEpisode.id,
      mergedIntoEpisodeId: decision.action === 'extend' ? decision.canonicalEpisode.id : undefined,
      supersededByEpisodeId: decision.action === 'discard' ? decision.canonicalEpisode.id : undefined,
      sourceWatermarkId: watermark.id,
      status: decision.status,
      channelId: candidate.channelId,
      threadId: candidate.threadId,
      sessionId: runInput.sessionId,
      startedAt: candidate.startedAt,
      endedAt: candidate.endedAt,
      overlapScore: decision.score?.spanOverlapRatio,
      confidence: this.decisionConfidence(decision),
      reason: decision.reason,
      candidateJson: {
        schemaVersion: 1,
        candidateEpisode: candidate,
        decision: this.decisionJson(decision),
      },
      artifactRefs: candidate.artifactRefs,
      provenanceRefs: candidate.provenanceRefs,
    });
    return candidateDecision;
  }

  private async updateWatermarkDecisionArtifacts(
    runInput: EpisodicSynthesisRunInput,
    candidate: EpisodeCandidateInput,
    decision: CandidateDecisionResult,
    previous: EpisodicProcessingWatermark | undefined,
    candidateDecision: EpisodeCandidateDecision,
  ): Promise<EpisodicProcessingWatermark> {
    return this.upsertWatermarkForDecision(runInput, candidate, decision, previous, candidateDecision.id, 'commit');
  }

  private async upsertWatermarkForDecision(
    runInput: EpisodicSynthesisRunInput,
    candidate: EpisodeCandidateInput,
    decision: CandidateDecisionResult,
    previous: EpisodicProcessingWatermark | undefined,
    candidateDecisionId: string | undefined,
    phase: 'reserve' | 'commit',
  ): Promise<EpisodicProcessingWatermark> {
    const scope = this.buildProcessingWatermarkScope(runInput, candidate.channelId ?? runInput.sessionId);
    const previousCanonicalIds = stringArrayFromRecord(previous?.nextWatermarkJson, 'canonicalEpisodeIds');
    const previousSkippedIds = stringArrayFromRecord(previous?.nextWatermarkJson, 'skippedEpisodeIds');
    const previousDecisionIds = stringArrayFromRecord(previous?.artifactsJson, 'candidateDecisionIds');
    const skippedEpisodeIds = decision.action === 'create'
      ? previousSkippedIds
      : mergeStringSets(previousSkippedIds, [decision.canonicalEpisode.id]);
    const candidateDecisionIds = candidateDecisionId
      ? mergeStringSets(previousDecisionIds, [candidateDecisionId])
      : previousDecisionIds;
    const candidateSpan = candidate.spanRefs.at(0);
    if (!candidateSpan) {
      throw new Error('Episode candidate must have at least one span reference');
    }
    const watermarkCeilingMs = this.now();
    const watermarkCeiling = toIsoInstant(watermarkCeilingMs);
    const clampCandidateInstant = (instant: string): string => {
      const instantMs = Date.parse(instant);
      if (!Number.isFinite(instantMs)) {
        throw new Error(`Episodic synthesis candidate has invalid instant "${instant}"`);
      }
      return instantMs > watermarkCeilingMs ? watermarkCeiling : instant;
    };
    const retainPastWatermarkInstant = (instant: string | undefined): string | undefined => {
      if (!instant) return undefined;
      const instantMs = Date.parse(instant);
      if (!Number.isFinite(instantMs)) {
        throw new Error(`Episodic synthesis watermark has invalid instant "${instant}"`);
      }
      return instantMs <= watermarkCeilingMs ? instant : undefined;
    };
    const candidateStartedAt = clampCandidateInstant(candidate.startedAt);
    const candidateEndedAt = clampCandidateInstant(candidate.endedAt);
    const previousProcessedStartedAt = retainPastWatermarkInstant(previous?.processedStartedAt);
    const previousProcessedEndedAt = retainPastWatermarkInstant(previous?.processedEndedAt);
    const previousLastProcessedAt = retainPastWatermarkInstant(previous?.lastProcessedAt);
    // During the 'reserve' phase the row only needs to exist as the decision's
    // FK target; the processed span carries forward the previous watermark so a
    // failed decision write cannot mark this candidate's span processed. The
    // 'commit' phase (after the decision persists) advances the span.
    const advanceSpan = phase === 'commit';
    const processedStartedAt = advanceSpan
      ? (previousProcessedStartedAt && previousProcessedStartedAt <= candidateStartedAt
        ? previousProcessedStartedAt
        : candidateStartedAt)
      : previousProcessedStartedAt ?? candidateStartedAt;
    const processedEndedAt = advanceSpan
      ? (previousProcessedEndedAt && previousProcessedEndedAt >= candidateEndedAt
        ? previousProcessedEndedAt
        : candidateEndedAt)
      : previousProcessedEndedAt ?? candidateStartedAt;
    const lastProcessedAt = advanceSpan
      ? candidateEndedAt
      : previousLastProcessedAt ?? candidateStartedAt;
    const watermark = await this.store.upsertProcessingWatermark({
      id: stableId('l01-processing-watermark', [
        scope.processor,
        scope.sourceRef,
        scope.channelId ?? '',
        scope.threadId ?? '',
        scope.sessionId ?? '',
      ]),
      ...scope,
      highWaterTurnId: candidateSpan.endTurnId ?? previous?.highWaterTurnId,
      highWaterMessageId: runInput.sourceMessageId ?? previous?.highWaterMessageId,
      processedStartedAt,
      processedEndedAt,
      previousWatermarkJson: previous ? {
        id: previous.id,
        highWaterTurnId: previous.highWaterTurnId,
        highWaterMessageId: previous.highWaterMessageId,
        processedStartedAt: previous.processedStartedAt,
        processedEndedAt: previous.processedEndedAt,
      } : {},
      nextWatermarkJson: {
        schemaVersion: 1,
        highWaterTurnId: candidateSpan.endTurnId ?? previous?.highWaterTurnId,
        highWaterMessageId: runInput.sourceMessageId ?? previous?.highWaterMessageId,
        canonicalEpisodeIds: mergeStringSets(previousCanonicalIds, [decision.canonicalEpisode.id]),
        skippedEpisodeIds,
        lastDecision: this.decisionJson(decision),
      },
      status: 'active',
      reconciliationStatus: 'clean',
      artifactsJson: {
        schemaVersion: 1,
        candidateDecisionIds,
        ...(candidateDecisionId ? { lastCandidateDecisionId: candidateDecisionId } : {}),
      },
      lastProcessedAt,
      updatedAt: candidateEndedAt,
    });
    this.rememberProcessingWatermark(watermark);
    return watermark;
  }

  private decisionConfidence(decision: CandidateDecisionResult): number {
    if (!decision.score) return 1;
    return normalizeBoundedUnit(Math.max(
      0.55,
      Math.min(0.95, 0.45 + decision.score.spanOverlapRatio * 0.4 + decision.score.themeOverlap * 0.05),
    ));
  }

  private decisionJson(decision: CandidateDecisionResult): Record<string, unknown> {
    return {
      action: decision.action,
      status: decision.status,
      reason: decision.reason,
      canonicalEpisodeId: decision.canonicalEpisode.id,
      ...(decision.sourceEpisode ? { sourceEpisodeId: decision.sourceEpisode.id } : {}),
      ...(decision.score ? {
        overlap: {
          spanOverlapRatio: decision.score.spanOverlapRatio,
          themeOverlap: decision.score.themeOverlap,
          artifactOverlap: decision.score.artifactOverlap,
          turnBoundaryOverlap: decision.score.turnBoundaryOverlap,
          timeGapMs: decision.score.timeGapMs,
        },
      } : {}),
    };
  }
}
