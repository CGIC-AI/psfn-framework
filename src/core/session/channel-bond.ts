import { COMPANION_UI_THREAD_CHANNEL_PREFIX } from '../../shared/contracts/browser-session-attachment.js';
import type { OwnConversation } from '../../shared/contracts/own-conversation.js';
import {
  classifyChannelDisclosure,
  evaluateMemoryPolicy,
  getVisibilityDisclosureCeiling,
  visibilitiesShareContinuity,
  type ChannelDisclosureContext,
  type ChannelMeta,
} from '../../system/trust/policy.js';
import type { ChannelPrivacy } from '../../system/trust/context-envelope.js';
import type { TrustLevel } from '../../system/trust/types.js';
import type { ContactChannelIdentity } from '../contacts/types.js';
import { wrapCompactionSummaryAsUntrustedContext } from '../identity/prompt-composer.js';
import type { CrossChannelContinuityPort } from './cross-channel-continuity-contract.js';
import {
  collectRecentEntriesWithinHistorySpan,
  isNonConversationalSessionEntry,
  parseChannelVisibility,
  parseMirrorMetadata,
  type RecentEntryStoreLike,
} from './manager-primitives.js';
import type { CompactionSummary, SessionEntry } from './types.js';

/**
 * Channel bonding: the channels of a contact whose identities the owner marked
 * as bonded operate as ONE conversation. Physical session logs stay split per
 * channel; the bond is a read-time interleave of the other channels' lines
 * into the current channel's timeline, ordered by time and annotated with
 * where they were said.
 *
 * Two kinds of channels contribute:
 * - own channels (own-conversation.ts), the person's other private one-to-one
 *   channels. The audience is exactly the same person, so trust is not asked.
 * - other bonded channels, such as a room only this person wrote in. They go
 *   by the trust policy.
 *
 * Every line is judged by its own stored privacy label against the current
 * channel. A line without a readable label never crosses.
 */

/** Lines older than this stay out of the timeline. Search and episodes know no such limit. */
export const DEFAULT_CHANNEL_BOND_ACTIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Cap on the lines of a bonded channel that is not an own one. */
export const CHANNEL_BOND_MEMBER_ENTRY_LIMIT = 40;

/** Metadata key carrying the bond marker on merged foreign entries. */
export const CHANNEL_BOND_METADATA_KEY = 'channelBond';

/** Turn-scoped bond opt-in resolved from the author's contact record. */
export interface TurnChannelBondInput {
  /** Exact identity that authored the current turn. */
  currentIdentity: ContactChannelIdentity;
  /** Exact contact identities carrying the explicit `bonded` opt-in flag. */
  bondedIdentities: readonly ContactChannelIdentity[];
  /** Every physical channel the contact ever wrote in, from the contact's own record. */
  conversationChannelIds: readonly string[];
  /** Trust level of the resolved contact, for memory-policy gating. */
  trustLevel: TrustLevel;
}

/** Marker persisted (in-memory, snapshot-scoped) on merged foreign entries. */
export interface ChannelBondEntryMarker {
  kind: 'channel_bond';
  /** Physical channel the entry was read from. */
  sourceChannelId: string;
  /** Strictly parsed persisted visibility of the source entry. */
  sourceVisibility: ChannelPrivacy;
}

/** How the bond reads the sessions of the other channels. */
export interface BondedChannelReads {
  ownChannels: RecentEntryStoreLike & {
    getCompactionSummaries(sessionId: string): readonly CompactionSummary[];
  };
  rooms: RecentEntryStoreLike;
  /** The channel's session of today; what the owner has reset is not read again. */
  resolveCurrentSessionId(channelId: string): string;
}

/** The bond of one turn: who, which channels are proven to be their own, and how to read them. */
export interface TurnChannelBond {
  input: TurnChannelBondInput;
  ownConversation?: OwnConversation;
  reads: BondedChannelReads;
}

/** The newest lines of one channel, already marked as coming from there. */
interface ForeignLines {
  channelId: string;
  entries: SessionEntry[];
}

export interface OwnChannelLines extends ForeignLines {
  /** Stands for everything before these lines, however far back it was written. */
  summary?: CompactionSummary;
}

export interface ResolvedBondedTimeline {
  /** Merged timeline: own entries (mirror-deduped) + admissible foreign entries. */
  entries: SessionEntry[];
  /** Foreign entries included in the merge. */
  bondedEntryCount: number;
  /** Member channels that contributed at least one entry. */
  memberChannelIds: string[];
  /** Own-log mirror notes dropped because their source is interleaved. */
  suppressedMirrorEntryCount: number;
}

/**
 * Normalizes a channel id or contact identity channel to a platform key so
 * bonded contact identities ("discord", "api", "satellite:presence") can be
 * matched against physical channel ids ("discord:123", "1234567890",
 * "discord-voice:99", "api:principal:session"). Returns null when no
 * platform can be derived — an unmatchable channel never joins a bond.
 */
export function resolveChannelPlatformKey(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Bare numeric ids are Discord channel ids (same heuristic as the session
  // mirror channel overrides).
  if (/^\d{6,}$/.test(trimmed)) return 'discord';
  if (trimmed.startsWith(COMPANION_UI_THREAD_CHANNEL_PREFIX)) return 'companion-ui';
  const firstSegment = trimmed.includes(':') ? trimmed.slice(0, trimmed.indexOf(':')) : trimmed;
  if (!firstSegment) return null;
  if (firstSegment === 'discord-voice') return 'discord';
  return firstSegment;
}

/**
 * Whether the owner has joined channels of this person: one marked identity makes no conversation out of two
 * channels, and the mark of the app is set by the sign-in, so at least one other has to be marked.
 */
export function joinsOwnChannels(bond: TurnChannelBondInput): boolean {
  return bond.bondedIdentities.length > 1
    && bond.bondedIdentities.some(identity => resolveChannelPlatformKey(identity.channel) !== 'companion-ui');
}

/** Where a line was said, in words for the reader of the timeline. Nothing reads it back. */
export function describeBondedChannel(channelId: string): string {
  const platformKey = resolveChannelPlatformKey(channelId);
  if (platformKey === 'discord') return 'Discord';
  if (platformKey === 'companion-ui') return 'the app';
  return platformKey ?? 'another channel';
}

/**
 * The bonded user ids of each platform, or null when the turn does not come
 * from the bonded identity itself: another account on the same platform cannot
 * activate somebody else's bond.
 */
export function resolveBondedUserIds(
  bond: TurnChannelBondInput,
  sourceChannelId: string,
): ReadonlyMap<string, ReadonlySet<string>> | null {
  const currentChannel = bond.currentIdentity.channel.trim().toLowerCase();
  const currentUserId = bond.currentIdentity.userId.trim();
  if (!currentChannel || !currentUserId) return null;
  if (!bond.bondedIdentities.some(identity => (
    identity.channel.trim().toLowerCase() === currentChannel
    && identity.userId.trim() === currentUserId
  ))) return null;
  const currentPlatformKey = resolveChannelPlatformKey(currentChannel);
  if (!currentPlatformKey || resolveChannelPlatformKey(sourceChannelId) !== currentPlatformKey) return null;

  const userIdsByPlatform = new Map<string, Set<string>>();
  for (const identity of bond.bondedIdentities) {
    const platformKey = resolveChannelPlatformKey(identity.channel);
    const userId = identity.userId.trim();
    if (!platformKey || !userId) continue;
    const userIds = userIdsByPlatform.get(platformKey) ?? new Set<string>();
    userIds.add(userId);
    userIdsByPlatform.set(platformKey, userIds);
  }
  return userIdsByPlatform;
}

function parseMetadataObject(metadata?: string): Record<string, unknown> | null {
  if (!metadata) return null;
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseChannelBondEntryMarker(metadata?: string): ChannelBondEntryMarker | null {
  // Fast path: unbonded systems never pay a JSON.parse on the render path.
  if (!metadata || !metadata.includes(CHANNEL_BOND_METADATA_KEY)) return null;
  const parsed = parseMetadataObject(metadata);
  if (!parsed) return null;
  const raw = parsed[CHANNEL_BOND_METADATA_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const marker = raw as Record<string, unknown>;
  if (marker.kind !== 'channel_bond') return null;
  if (typeof marker.sourceChannelId !== 'string' || !marker.sourceChannelId) return null;
  const sourceVisibility = parseChannelVisibility(
    typeof marker.sourceVisibility === 'string' ? marker.sourceVisibility : undefined,
  );
  if (sourceVisibility === undefined) return null;
  return {
    kind: 'channel_bond',
    sourceChannelId: marker.sourceChannelId,
    sourceVisibility,
  };
}

export function isBondedForeignEntry(entry: Pick<SessionEntry, 'metadata'>): boolean {
  return parseChannelBondEntryMarker(entry.metadata) !== null;
}

/**
 * Attaches the bond marker to an entry's metadata envelope, preserving every
 * existing key (intake screening taint/provenance rides along untouched).
 * Returns null when the existing metadata is present but not a JSON object —
 * an entry whose provenance cannot be preserved never crosses the bond.
 */
function buildMetadataWithBondMarker(
  existingMetadata: string | undefined,
  marker: ChannelBondEntryMarker,
): string | null {
  if (existingMetadata === undefined || existingMetadata === '') {
    return JSON.stringify({ [CHANNEL_BOND_METADATA_KEY]: marker });
  }
  const parsed = parseMetadataObject(existingMetadata);
  if (!parsed) return null;
  return JSON.stringify({ ...parsed, [CHANNEL_BOND_METADATA_KEY]: marker });
}

/**
 * Deterministic bonded-timeline order: timestamp, own-before-foreign at the
 * same instant, then id, then source channel. Also used to re-interleave a
 * bonded timeline after own-channel-only transforms (e.g. compaction).
 */
export function sortBondedTimelineEntries(entries: SessionEntry[]): SessionEntry[] {
  return [...entries].sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    const aForeign = isBondedForeignEntry(a);
    const bForeign = isBondedForeignEntry(b);
    // Own entries sort before foreign entries at the same instant.
    if (aForeign !== bForeign) return aForeign ? 1 : -1;
    if (a.id !== b.id) return a.id - b.id;
    return a.channelId.localeCompare(b.channelId);
  });
}

/**
 * A line of another channel as the current timeline may hold it, or null when
 * it cannot say how private it is or cannot carry its provenance along.
 *
 * Foreign ids are namespaced out of the target channel's id space so id-keyed
 * machinery (current-turn exclusion, leak guard, compaction coverage) can never
 * bind them to own-channel entries. The `- 1` keeps the id strictly negative
 * even for a source id of 0 (`-0 < 0` is false in JS).
 */
function toForeignEntry(entry: SessionEntry, sourceChannelId: string): SessionEntry | null {
  const sourceVisibility = parseChannelVisibility(entry.channelVisibility);
  if (sourceVisibility === undefined) return null;
  const metadata = buildMetadataWithBondMarker(entry.metadata, {
    kind: 'channel_bond',
    sourceChannelId,
    sourceVisibility,
  });
  if (metadata === null) return null;
  return {
    ...entry,
    id: -Math.abs(entry.id) - 1,
    metadata,
    originChannelId: entry.originChannelId ?? entry.channelId,
  };
}

function readConversationalLines(
  params: Parameters<typeof collectRecentEntriesWithinHistorySpan>[0],
): SessionEntry[] {
  return collectRecentEntriesWithinHistorySpan(params).entries.filter(entry => (
    (entry.role === 'user' || entry.role === 'assistant')
    && !isNonConversationalSessionEntry(entry)
  ));
}

/**
 * The newest lines of the person's other own channels, as many as the current
 * channel shows of itself. Whose they are was proven when the set was built.
 *
 * Every line read is checked for its signature first, so the reading ends with
 * the lines that can be shown, also when the last summary was long ago.
 */
export function readOwnChannelLines(params: {
  bond: TurnChannelBond;
  sourceChannelId: string;
  estimatedCount: number;
  tokenBudget: number;
  maxHistorySpanMs: number;
  nowMs?: number;
}): OwnChannelLines[] {
  const { ownConversation = [], reads: { ownChannels } } = params.bond;
  return ownConversation.flatMap(({ channelId, sessionIds: [sessionId] }) => {
    if (channelId === params.sourceChannelId || sessionId === undefined) return [];
    const summary = ownChannels.getCompactionSummaries(sessionId).reduce<CompactionSummary | undefined>(
      (latest, candidate) => (latest && latest.coveredUpTo > candidate.coveredUpTo ? latest : candidate),
      undefined,
    );
    const entries = readConversationalLines({
      ...params,
      channelId: sessionId,
      store: {
        getRecent: (id, limit) => ownChannels.getRecent(id, limit)
          .filter(entry => !summary || entry.id > summary.coveredUpTo),
      },
    }).flatMap(entry => toForeignEntry(entry, channelId) ?? []);
    return [{ channelId, entries, ...(summary ? { summary } : {}) }];
  });
}

/**
 * Tells what an own channel said before the lines of it that are shown, right
 * in front of them. Done when the timeline has been cut to its budget: before
 * that, the summary would be the first thing to go.
 */
export function placeEarlierSummaries(
  timeline: SessionEntry[],
  ownChannelLines: readonly OwnChannelLines[],
): SessionEntry[] {
  const unplaced = new Map(ownChannelLines.map(({ channelId, summary }) => [channelId, summary]));
  return timeline.flatMap((entry) => {
    const channelId = parseChannelBondEntryMarker(entry.metadata)?.sourceChannelId;
    const summary = channelId === undefined ? undefined : unplaced.get(channelId);
    if (channelId === undefined || !summary) return [entry];
    unplaced.delete(channelId);
    const earlier = toForeignEntry({
      id: summary.id,
      channelId: summary.channelId,
      role: 'system',
      authorName: 'Earlier conversation',
      // Without the hint how to look up its source: that lookup knows the current channel only.
      content: wrapCompactionSummaryAsUntrustedContext(summary.summary),
      timestamp: entry.timestamp - 1,
      channelVisibility: 'private',
    }, channelId);
    return earlier ? [earlier, entry] : [entry];
  });
}

/** Lines of bonded channels that are not own ones, found among the person's recent activity. */
function readBondedRoomLines(params: {
  bond: TurnChannelBondInput;
  bondedUserIds: ReadonlyMap<string, ReadonlySet<string>>;
  continuityUserId: string;
  sourceChannelId: string;
  ownChannelIds: ReadonlySet<string>;
  currentDisclosure: ChannelDisclosureContext;
  crossChannelContinuity: CrossChannelContinuityPort;
  reads: BondedChannelReads;
  maxHistorySpanMs: number;
  nowMs: number;
}): ForeignLines[] {
  const activeChannels = params.crossChannelContinuity.getActiveChannels(params.continuityUserId, {
    excludeChannelId: params.sourceChannelId,
    withinMs: DEFAULT_CHANNEL_BOND_ACTIVE_WINDOW_MS,
    nowMs: params.nowMs,
  });
  return activeChannels.flatMap(({ channelId }) => {
    if (channelId === params.sourceChannelId || params.ownChannelIds.has(channelId)) return [];
    const platformKey = resolveChannelPlatformKey(channelId);
    const authorizedUserIds = platformKey ? params.bondedUserIds.get(platformKey) : undefined;
    if (!authorizedUserIds) return [];

    const lines = readConversationalLines({
      store: params.reads.rooms,
      channelId: params.reads.resolveCurrentSessionId(channelId),
      estimatedCount: CHANNEL_BOND_MEMBER_ENTRY_LIMIT,
      maxHistorySpanMs: params.maxHistorySpanMs,
      nowMs: params.nowMs,
    });
    // A physical channel joins only when every user speaker in its retained
    // history is one of the exact bonded identities for that platform. This
    // rejects same-platform alternate accounts and mixed group logs. An
    // assistant-only log cannot prove who the conversation belonged to.
    const userLines = lines.filter(entry => entry.role === 'user');
    if (
      userLines.length === 0
      || userLines.some(entry => (
        typeof entry.authorId !== 'string'
        || !authorizedUserIds.has(entry.authorId.trim())
      ))
    ) {
      return [];
    }

    return [{
      channelId,
      entries: lines.slice(-CHANNEL_BOND_MEMBER_ENTRY_LIMIT).flatMap((entry) => {
        const visibility = parseChannelVisibility(entry.channelVisibility);
        if (visibility === undefined) return [];
        // Between two bonded identities private lines cross from own channels
        // alone: the newest lines here do not prove who wrote the older ones.
        if (visibility === 'private' && params.bond.bondedIdentities.length > 1) return [];
        const policy = evaluateMemoryPolicy({
          trustLevel: params.bond.trustLevel,
          channelPrivacy: params.currentDisclosure.channelPrivacy,
          broadcast: params.currentDisclosure.broadcast,
          memorySensitivity: getVisibilityDisclosureCeiling({ channelPrivacy: visibility, broadcast: false }),
        });
        return policy.decision === 'allow' ? toForeignEntry(entry, channelId) ?? [] : [];
      }),
    }];
  });
}

/**
 * Resolves the bonded logical timeline for the current turn's channel.
 *
 * Returns null whenever nothing may be added: the turn does not come from a
 * bonded identity, or no other channel has a line that may be shown here. A
 * null result leaves the caller's own-channel timeline untouched.
 */
export function resolveBondedSessionTimeline(params: {
  bond: TurnChannelBond;
  /** Continuity subject key (canonical contact id) for the discovery of bonded rooms. */
  continuityUserId: string | undefined;
  /** Source channel id used for disclosure classification. */
  sourceChannelId: string;
  channelMeta?: ChannelMeta;
  /** Own-channel entries already collected/windowed/masked for the turn. */
  ownEntries: SessionEntry[];
  /** The person's other private one-to-one channels (readOwnChannelLines). */
  ownChannelLines: readonly OwnChannelLines[];
  crossChannelContinuity: CrossChannelContinuityPort;
  maxHistorySpanMs: number;
  nowMs?: number;
}): ResolvedBondedTimeline | null {
  const { input: bond, reads } = params.bond;
  const continuityUserId = params.continuityUserId?.trim();
  if (!continuityUserId) return null;
  const bondedUserIds = resolveBondedUserIds(bond, params.sourceChannelId);
  if (!bondedUserIds) return null;

  const nowMs = params.nowMs ?? Date.now();
  const currentDisclosure = classifyChannelDisclosure(params.sourceChannelId, params.channelMeta);
  const mayShow = (entry: SessionEntry): boolean => {
    const visibility = parseChannelVisibility(entry.channelVisibility);
    // Higher-privacy content never renders in a lower-privacy channel.
    return visibility !== undefined
      && entry.timestamp >= nowMs - DEFAULT_CHANNEL_BOND_ACTIVE_WINDOW_MS
      && visibilitiesShareContinuity({ channelPrivacy: visibility, broadcast: false }, currentDisclosure);
  };

  const roomLines = readBondedRoomLines({
    ...params,
    bond,
    reads,
    bondedUserIds,
    continuityUserId,
    currentDisclosure,
    ownChannelIds: new Set(params.ownChannelLines.map(({ channelId }) => channelId)),
    nowMs,
  });
  const shown = new Map([...params.ownChannelLines, ...roomLines].flatMap(({ channelId, entries }) => {
    const shownEntries = entries.filter(mayShow);
    return shownEntries.length > 0 ? [[channelId, shownEntries] as const] : [];
  }));
  if (shown.size === 0) return null;
  const foreignEntries = [...shown.values()].flat();

  // Drop own-log mirror notes whose source conversation is now interleaved
  // directly — the originals supersede the truncated mirror copies.
  const dedupedOwn = params.ownEntries.filter((entry) => {
    if (entry.role !== 'system') return true;
    const mirror = parseMirrorMetadata(entry.metadata);
    return !mirror || !shown.has(mirror.sourceChannelId);
  });

  return {
    entries: sortBondedTimelineEntries([...dedupedOwn, ...foreignEntries]),
    bondedEntryCount: foreignEntries.length,
    memberChannelIds: [...shown.keys()].sort((a, b) => a.localeCompare(b)),
    suppressedMirrorEntryCount: params.ownEntries.length - dedupedOwn.length,
  };
}
