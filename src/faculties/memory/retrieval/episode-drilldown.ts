import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { SessionEntry } from '../../../core/session/types.js';
import {
  parseEpisode,
  type Episode,
  type EpisodeArc,
  type EpisodeSpanRef,
} from '../../../shared/contracts/episodic-memory.js';
import { isOwnSession, type OwnConversation } from '../../../shared/contracts/own-conversation.js';
import type { ChannelDisclosureContext } from '../../../system/trust/policy.js';
import type { TrustLevel } from '../../../system/trust/types.js';
import type { EpisodicStorePort } from '../episodic/store-port.js';
import type { RetrievalAccessScope } from '../types.js';
import { resolveEpisodeSessionEntryTurnId } from '../episodic/turn-reference.js';
import {
  isEpisodeArcQuarantined,
  isEpisodeQuarantined,
  type MemorySessionQuarantineFilter,
} from './session-quarantine.js';
import {
  isEpisodeVisibleForTurn,
  listEpisodeArcMemberships,
  type EpisodeArcMembership,
} from './episodic.js';
import { episodeForAudience, isEpisodeUnreviewed } from './episodic-cloning.js';
import { readRetained } from './read-retained.js';

export type EpisodeDrilldownStore = Pick<
  EpisodicStorePort,
  'getEpisode' | 'getEpisodesByIds' | 'listEpisodeArcsForEpisode' | 'searchByThread'
>;

export interface EpisodeDrilldownSessionReader {
  getEntriesBefore(sessionId: string, beforeId: number, limit: number): SessionEntry[];
  getEntriesInRange(sessionId: string, startId: number, endId: number): SessionEntry[];
}

/** Lines read at a time while the turns of a span are looked for. */
const TURN_SEARCH_PAGE_SIZE = 256;

/** Where the turns of a conversation begin and end, as far back as it was read. */
interface TurnPositions {
  readonly turns: Map<string, { firstId: number; lastId: number }>;
  /** The oldest line that was read; 0 when there is none before it. */
  oldestId: number;
}

export interface EpisodeDrilldownInput {
  episodeId: string;
  channelId: string;
  audienceChannelId: string | undefined;
  /** The private channels that are one conversation with this turn. */
  ownConversation?: OwnConversation;
  trustLevel: TrustLevel;
  channelDisclosure: ChannelDisclosureContext;
  canonicalContactId?: string;
  accessScope?: RetrievalAccessScope;
  sessionQuarantineFilter?: MemorySessionQuarantineFilter | null;
  siblingLimit: number;
}

export interface EpisodeDrilldownTurn {
  turnId: string;
  channelId: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  authorName?: string;
}

/**
 * Why a span's verbatim turns are not present:
 *   - 'compacted'     the source session was rolled out / compacted, so the turn
 *                     boundaries are no longer materialized (old episodes — the
 *                     primary drill-down target — routinely hit this).
 *   - 'cross_channel' the span belongs to a channel the viewer is not authorized
 *                     to read verbatim; the episode can be visible cross-channel
 *                     (contact-match) yet carry sessions the viewer never saw.
 *   - 'malformed'     the span is missing its session or turn boundaries.
 *   - 'reversed'      the persisted turn boundaries are inverted.
 */
export type EpisodeSpanUnavailableReason =
  | 'compacted'
  | 'cross_channel'
  | 'malformed'
  | 'reversed';

export interface ExpandedEpisodeSpan {
  spanRef: EpisodeSpanRef;
  turns: EpisodeDrilldownTurn[];
  /**
   * Present when this span could not be — or must not be — expanded into
   * verbatim turns. The episode's metadata (title/landmark/meaning) still
   * renders; the raw user/assistant turns do not. Absent for a normally
   * expanded span.
   */
  unavailable?: EpisodeSpanUnavailableReason;
}

export interface EpisodeArcSibling {
  arc: EpisodeArc;
  episode: Episode;
}

export interface EpisodeDrilldownResult {
  episode: Episode;
  spans: ExpandedEpisodeSpan[];
  arcSiblings: EpisodeArcSibling[];
  threadSiblings: Episode[];
}

const SPAN_UNAVAILABLE_NOTES: Record<EpisodeSpanUnavailableReason, string> = {
  compacted: 'source session was compacted or rolled out',
  cross_channel: 'span belongs to another channel; withheld to metadata only',
  malformed: 'span is missing its session or turn boundaries',
  reversed: 'span turn boundaries are inverted in the source session',
};

export function formatEpisodeDrilldown(result: EpisodeDrilldownResult): string {
  const episode = result.episode;
  const turnCount = result.spans.reduce((sum, span) => sum + span.turns.length, 0);
  const lines = [
    `Episode: ${episode.title} (${episode.id})`,
    `Time: ${episode.startedAt} to ${episode.endedAt}`,
    `Landmark: ${episode.landmark}`,
  ];
  if (episode.themes.length > 0) {
    lines.push(`Themes: ${episode.themes.join(', ')}`);
  }
  if (episode.meaning?.text) {
    lines.push(`Meaning: ${episode.meaning.text}`);
  } else if (isEpisodeUnreviewed(episode)) {
    // Candidates, not verdicts (h4fp.6): without her authored meaning the
    // title/landmark are machine-drafted summaries, marked so they never
    // masquerade as her settled lived past.
    lines.push('(unreviewed: machine-drafted summary — you have not yet given this episode its meaning)');
  }

  lines.push(`Source turns (${turnCount} message${turnCount === 1 ? '' : 's'}):`);
  if (result.spans.length === 0) {
    lines.push('- No source spans are recorded for this episode.');
  }
  for (const span of result.spans) {
    lines.push(
      `- Span ${span.spanRef.spanId} (${span.spanRef.sessionId ?? span.spanRef.channelId}, `
      + `${span.spanRef.startTurnId} to ${span.spanRef.endTurnId})`,
    );
    if (span.unavailable) {
      lines.push(`  - (verbatim turns unavailable: ${SPAN_UNAVAILABLE_NOTES[span.unavailable]})`);
      continue;
    }
    for (const turn of span.turns) {
      const speaker = turn.authorName?.trim() || turn.role;
      lines.push(
        `  - ${new Date(turn.timestamp).toISOString()} ${speaker} [${turn.turnId}]: ${turn.content}`,
      );
    }
  }

  lines.push(`Arc siblings (${result.arcSiblings.length}):`);
  if (result.arcSiblings.length === 0) {
    lines.push('- None.');
  } else {
    for (const sibling of result.arcSiblings) {
      lines.push(
        `- ${sibling.arc.arcKind} via ${sibling.arc.id}: `
        + `${sibling.episode.title} (${sibling.episode.id}) — ${sibling.episode.landmark}`
        + (isEpisodeUnreviewed(sibling.episode) ? ' [unreviewed]' : ''),
      );
    }
  }

  lines.push(`Thread siblings (${result.threadSiblings.length}):`);
  if (result.threadSiblings.length === 0) {
    lines.push('- None.');
  } else {
    for (const sibling of result.threadSiblings) {
      lines.push(
        `- ${sibling.title} (${sibling.id}) — ${sibling.landmark}`
        + (isEpisodeUnreviewed(sibling) ? ' [unreviewed]' : ''),
      );
    }
  }

  return lines.join('\n');
}

/**
 * Resolve one visible episode into its journal-current source turns and its
 * visible arc/thread neighborhood. Missing and inaccessible episodes share the
 * same null outcome so exact-id probing cannot disclose protected memories.
 */
export async function retrieveEpisodeDrilldown(
  store: EpisodeDrilldownStore,
  sessionReader: EpisodeDrilldownSessionReader,
  input: EpisodeDrilldownInput,
): Promise<EpisodeDrilldownResult | null> {
  const storedEpisode = await store.getEpisode(input.episodeId);
  if (!storedEpisode) return null;

  const readEpisode = (stored: Episode): Episode => (
    episodeForAudience(parseEpisode(stored), input.audienceChannelId)
  );
  const episode = readEpisode(storedEpisode);
  const quarantineFilter = input.sessionQuarantineFilter ?? null;
  const visibilityInput = {
    contextText: '',
    channelId: input.channelId,
    audienceChannelId: input.audienceChannelId,
    ownConversation: input.ownConversation,
    trustLevel: input.trustLevel,
    channelDisclosure: input.channelDisclosure,
    ...(input.canonicalContactId ? { canonicalContactId: input.canonicalContactId } : {}),
    ...(input.accessScope ? { accessScope: input.accessScope } : {}),
  };
  const isRecallable = (candidate: Episode): boolean => (
    !isEpisodeQuarantined(quarantineFilter, candidate)
    && isEpisodeVisibleForTurn(candidate, visibilityInput)
  );
  if (!isRecallable(episode)) return null;

  const limit = input.siblingLimit;
  const memberships = await readRetained({
    limit,
    readPage: offset => listEpisodeArcMemberships(store, episode.id, {
      audienceChannelId: input.audienceChannelId,
      limit,
      offset,
    }),
    rowId: membership => membership.arc.id,
    isRetained: ({ arc, members }) => (
      !isEpisodeArcQuarantined(quarantineFilter, arc) && members.every(isRecallable)
    ),
  });

  const { threadId } = episode;
  const threadSiblings = threadId
    ? await readRetained({
      limit,
      readPage: async offset => (await store.searchByThread(threadId, { limit, offset }))
        .map(readEpisode),
      rowId: candidate => candidate.id,
      isRetained: candidate => candidate.id !== episode.id && isRecallable(candidate),
    })
    : [];

  return {
    episode,
    spans: await expandEpisodeSpans(
      sessionReader,
      episode.spanRefs,
      channelId => channelId === input.channelId || isOwnSession(input.ownConversation, channelId),
      input.accessScope === 'companion_self_reflection'
        || input.accessScope === 'companion_self_creation',
    ),
    arcSiblings: toArcSiblings(episode.id, memberships),
    threadSiblings,
  };
}

function unavailableSpan(
  spanRef: EpisodeSpanRef,
  reason: EpisodeSpanUnavailableReason,
): ExpandedEpisodeSpan {
  return { spanRef: { ...spanRef }, turns: [], unavailable: reason };
}

/**
 * The lines from the beginning of one turn to the end of another, or none when
 * one of them is gone. The turns are looked for page by page from the newest
 * line backwards: a recent episode does not have a long conversation read, and
 * an old one lets others have their turn between the pages. The lines
 * themselves are then read at once, without what was withdrawn meanwhile.
 */
async function readSpanEntries(
  sessionReader: EpisodeDrilldownSessionReader,
  sessionId: string,
  positions: TurnPositions,
  startTurnId: string,
  endTurnId: string,
): Promise<SessionEntry[]> {
  const { turns } = positions;
  // Lines of others may stand between those of a turn, so its first line is
  // the one with a whole page before it that holds none.
  const bothFound = (): boolean => {
    const start = turns.get(startTurnId);
    return start !== undefined && turns.has(endTurnId)
      && start.firstId - positions.oldestId >= TURN_SEARCH_PAGE_SIZE;
  };
  while (positions.oldestId > 0 && !bothFound()) {
    const page = sessionReader.getEntriesBefore(sessionId, positions.oldestId, TURN_SEARCH_PAGE_SIZE);
    for (const entry of page) {
      const turnId = resolveEpisodeSessionEntryTurnId(entry);
      const known = turns.get(turnId);
      turns.set(turnId, {
        firstId: Math.min(entry.id, known?.firstId ?? entry.id),
        lastId: Math.max(entry.id, known?.lastId ?? entry.id),
      });
    }
    positions.oldestId = page.length < TURN_SEARCH_PAGE_SIZE ? 0 : page[0]!.id;
    await yieldToEventLoop();
  }
  const start = turns.get(startTurnId);
  const end = turns.get(endTurnId);
  if (!start || !end) return [];
  return sessionReader.getEntriesInRange(
    sessionId,
    Math.min(start.firstId, end.firstId),
    Math.max(start.lastId, end.lastId),
  );
}

/**
 * Expand each span into its journal-current verbatim turns, fail-closed on both
 * availability and authorization:
 *   - a span whose source session was rolled out/compacted, or that is
 *     structurally incomplete/inverted, degrades to metadata-only (no throw) so
 *     one unavailable span never errors the whole drill-down (old episodes are
 *     the primary target and routinely have compacted sources);
 *   - verbatim turns are only expanded for spans that belong to a channel the
 *     viewer is authorized for: the one of the turn, and the person's other
 *     private channels where they are one conversation with it.
 *     An episode can be visible cross-channel via a trusted
 *     contact-match yet carry spans/sessions the viewer was never present in —
 *     including consolidated, multi-participant episodes that union foreign
 *     turns. Those restore the prior cross-channel disclosure ceiling
 *     (title/landmark/meaning only). When a span's channel cannot be pinned to
 *     an authorized channel, it is NOT expanded.
 */
async function expandEpisodeSpans(
  sessionReader: EpisodeDrilldownSessionReader,
  spanRefs: readonly EpisodeSpanRef[],
  isAuthorizedChannel: (channelId: string) => boolean,
  allowCrossChannel: boolean,
): Promise<ExpandedEpisodeSpan[]> {
  const positionsBySession = new Map<string, TurnPositions>();

  const expandSpan = async (spanRef: EpisodeSpanRef): Promise<ExpandedEpisodeSpan> => {
    const sessionId = spanRef.sessionId?.trim() || spanRef.channelId?.trim();
    const startTurnId = spanRef.startTurnId?.trim();
    const endTurnId = spanRef.endTurnId?.trim();
    if (!sessionId || !startTurnId || !endTurnId) {
      return unavailableSpan(spanRef, 'malformed');
    }

    let positions = positionsBySession.get(sessionId);
    if (!positions) {
      positions = { turns: new Map(), oldestId: Number.MAX_SAFE_INTEGER };
      positionsBySession.set(sessionId, positions);
    }
    const entries = await readSpanEntries(sessionReader, sessionId, positions, startTurnId, endTurnId);

    const indexed = entries.map(entry => ({
      entry,
      turnId: resolveEpisodeSessionEntryTurnId(entry),
    }));
    const startIndex = indexed.findIndex(candidate => candidate.turnId === startTurnId);
    const reverseEndIndex = indexed.slice().reverse().findIndex(candidate => candidate.turnId === endTurnId);
    const endIndex = reverseEndIndex < 0 ? -1 : indexed.length - 1 - reverseEndIndex;
    if (startIndex < 0 || endIndex < 0) {
      return unavailableSpan(spanRef, 'compacted');
    }
    if (startIndex > endIndex) {
      return unavailableSpan(spanRef, 'reversed');
    }

    const roleEntries = indexed
      .slice(startIndex, endIndex + 1)
      .filter((candidate): candidate is typeof candidate & {
        entry: SessionEntry & { role: 'user' | 'assistant' };
      } => candidate.entry.role === 'user' || candidate.entry.role === 'assistant');

    // Per-span re-authorization: only the viewer's own authorized channels may
    // disclose raw turns. Any turn sourced from a different channel (or a span
    // whose channel cannot be determined) means the viewer was not a participant
    // of this specific span/session — withhold verbatim, keep metadata only.
    const spanChannels = new Set(roleEntries.map(({ entry }) => entry.channelId));
    const belongsToAuthorizedChannel = [...spanChannels].every(isAuthorizedChannel);
    if (!allowCrossChannel && !belongsToAuthorizedChannel) {
      return unavailableSpan(spanRef, 'cross_channel');
    }

    const turns = roleEntries.map(({ entry, turnId }) => ({
      turnId,
      channelId: entry.channelId,
      role: entry.role,
      content: entry.content,
      timestamp: entry.timestamp,
      ...(entry.authorName ? { authorName: entry.authorName } : {}),
    }));

    return {
      spanRef: { ...spanRef },
      turns,
    };
  };

  const spans: ExpandedEpisodeSpan[] = [];
  for (const spanRef of spanRefs) spans.push(await expandSpan(spanRef));
  return spans;
}

function toArcSiblings(
  rootEpisodeId: string,
  memberships: readonly EpisodeArcMembership[],
): EpisodeArcSibling[] {
  return memberships.map((membership) => {
    const sibling = membership.members.find(member => member.id !== rootEpisodeId);
    if (!sibling) {
      throw new Error(
        `episode arc "${membership.arc.id}" does not contain a sibling for "${rootEpisodeId}"`,
      );
    }
    return {
      arc: membership.arc,
      episode: sibling,
    };
  });
}
