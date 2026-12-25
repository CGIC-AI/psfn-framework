import {
  parseEpisode,
  parseEpisodeArc,
  type Episode,
  type EpisodeArc,
  type EpisodeArcKind,
  type EpisodeArtifactRef,
  type EpisodeProvenanceRef,
  type EpisodeSpanRef,
} from '../../../shared/contracts/episodic-memory.js';
import { isOwnSession, type OwnConversation } from '../../../shared/contracts/own-conversation.js';
import { trustAtLeast, type TrustLevel } from '../../../system/trust/types.js';
import {
  isWithheldFromCompanionDm,
  type ChannelDisclosureContext,
} from '../../../system/trust/policy.js';
import {
  resolveMemoryRetrievalPolicy,
  type MemoryRetrievalPolicy,
} from '../../../system/config/memory-retrieval-policy.js';
import type {
  EpisodicStorePort,
} from '../episodic/store-port.js';
import type { MemoryScopeQuery, RetrievalAccessScope } from '../types.js';
import type { RolledOutSessionBoundary } from '../../../core/session/rolled-out-session-boundary.js';
import {
  mergePreferredBreadcrumbs,
  retrieveRolledOutBreadcrumbs,
} from './rolled-out-breadcrumbs.js';
import {
  cloneEpisode,
  cloneEpisodeArc,
  episodeForAudience,
} from './episodic-cloning.js';
import {
  isEpisodeArcQuarantined,
  isEpisodeQuarantined,
  type MemorySessionQuarantineFilter,
} from './session-quarantine.js';
import type {
  EpisodicLexicalSearchResult,
  EpisodicQuarantineWithheld,
  EpisodicRetrievalChain,
  EpisodicRetrievalStore,
} from './episodic-types.js';
import { readRetained } from './read-retained.js';
import { positiveIntegerOr } from '../../../shared/utils/numeric.js';

export { cloneEpisodicRetrievalChain } from './episodic-cloning.js';
export type {
  EpisodicLexicalSearchResult,
  EpisodicRetrievalChain,
  EpisodicRetrievalStore,
} from './episodic-types.js';

export type EpisodicArcMembershipStore = Pick<
  EpisodicStorePort,
  'listEpisodeArcsForEpisode' | 'getEpisodesByIds'
>;

export type EpisodicTimelineStore = Pick<
  EpisodicStorePort,
  'searchByTime' | 'listEpisodes' | 'getEpisode' | 'listEpisodeArcsForEpisode'
>;

export interface EpisodicTimelineEntry {
  episode: Episode;
  source: 'range' | 'linked';
  outsideRequestedRange: boolean;
  relation?: EpisodeArcKind;
  linkedFromEpisodeId?: string;
  linkedArcId?: string;
}

export interface EpisodicRetrievalInput {
  contextText: string;
  channelId: string;
  /** The conversation that receives the result; see RetrievalAccessOptions. */
  audienceChannelId: string | undefined;
  /** The private channels that are one conversation with this turn. */
  ownConversation?: OwnConversation;
  rolledOutSessionBoundary?: RolledOutSessionBoundary;
  trustLevel: TrustLevel;
  channelDisclosure: ChannelDisclosureContext;
  canonicalContactId?: string;
  accessScope?: RetrievalAccessScope;
  scopeQuery?: MemoryScopeQuery;
  scanLimit?: number;
  maxChains?: number;
  maxDepth?: number;
  maxEpisodesPerChain?: number;
  memoryRetrievalPolicy?: MemoryRetrievalPolicy;
  /**
   * Optional retired-session quarantine filter applied BEFORE root scoring and
   * BFS arc expansion so one quarantined neighbor never wipes a clean chain
   * (psfn-framework-eoj3s.1 / ik47b.4).
   */
  sessionQuarantineFilter?: MemorySessionQuarantineFilter | null;
  /**
   * Receives each quarantined episode that would have matched as a root and
   * each quarantined episode or arc the chain walk reached and removed, so
   * callers can count withheld material without its contents (ik47b.4).
   */
  onQuarantineWithheld?: (withheld: EpisodicQuarantineWithheld) => void;
  /**
   * Receives the id of each candidate episode the visibility gate withholds
   * from this turn, so deliberate tool results can report a content-free
   * gated count instead of implying no memory exists (psfn-framework-jequ8).
   */
  onVisibilityWithheld?: (episodeId: string) => void;
}

export type EpisodicLexicalSearchInput = Omit<
  EpisodicRetrievalInput,
  'contextText' | 'rolledOutSessionBoundary' | 'maxChains'
> & {
  query: string;
  limit?: number;
  includeChain?: (chain: EpisodicRetrievalChain) => boolean;
};

export type EpisodicSelectedRootInput = Omit<
  EpisodicRetrievalInput,
  'contextText' | 'rolledOutSessionBoundary' | 'maxChains'
> & {
  episodeId: string;
  rootScore: number;
  contextText?: string;
  matchedTerms?: readonly string[];
};

export interface EpisodicTimelineInput {
  from?: string;
  to?: string;
  channelId: string;
  audienceChannelId: string | undefined;
  ownConversation?: OwnConversation;
  trustLevel: TrustLevel;
  channelDisclosure: ChannelDisclosureContext;
  canonicalContactId?: string;
  accessScope?: RetrievalAccessScope;
  scopeQuery?: MemoryScopeQuery;
  limit?: number;
  scanLimit?: number;
  maxDepth?: number;
  maxEpisodesPerRoot?: number;
  memoryRetrievalPolicy?: MemoryRetrievalPolicy;
  /**
   * Optional retired-session quarantine filter applied BEFORE root scoring and
   * BFS arc expansion so one quarantined neighbor never wipes a clean chain
   * (psfn-framework-eoj3s.1 / ik47b.4).
   */
  sessionQuarantineFilter?: MemorySessionQuarantineFilter | null;
  /**
   * Receives the id of each candidate episode the visibility gate withholds
   * from this turn, so deliberate tool results can report a content-free
   * gated count instead of implying no memory exists (psfn-framework-jequ8).
   */
  onVisibilityWithheld?: (episodeId: string) => void;
}

interface EpisodeCandidate {
  episode: Episode;
  score: number;
  lexicalScore: number;
  matchedTerms: string[];
}

const QUERY_STOP_WORDS = new Set([
  'about',
  'again',
  'all',
  'also',
  'and',
  'anything',
  'are',
  'been',
  'being',
  'but',
  'can',
  'chain',
  'could',
  'did',
  'does',
  'for',
  'from',
  'had',
  'happen',
  'happened',
  'has',
  'have',
  'her',
  'him',
  'his',
  'how',
  'into',
  'its',
  'just',
  'know',
  'memory',
  'more',
  'not',
  'now',
  'our',
  'out',
  'please',
  'recall',
  'remember',
  'she',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'they',
  'this',
  'through',
  'too',
  'very',
  'was',
  'were',
  'what',
  'when',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

export async function retrieveEpisodicChains(
  store: EpisodicRetrievalStore,
  input: EpisodicRetrievalInput,
): Promise<EpisodicRetrievalChain[]> {
  const queryTokens = tokenizeQuery(input.contextText);
  const episodicPolicy = resolveMemoryRetrievalPolicy(input.memoryRetrievalPolicy).episodic;
  const maxChains = positiveIntegerOr(input.maxChains, episodicPolicy.maxChains);
  const quarantineFilter = input.sessionQuarantineFilter ?? null;
  const rolledOutBreadcrumbs = await retrieveRolledOutBreadcrumbs({
    store,
    boundary: input.rolledOutSessionBoundary,
    maxChains,
    scanLimit: positiveIntegerOr(input.scanLimit, episodicPolicy.scanLimit),
    isVisible: episode => (
      !isEpisodeQuarantined(quarantineFilter, episode)
      && isEpisodeVisibleForTurn(episode, input)
    ),
    readEpisode: episode => readEpisode(episode, input),
  });
  if (queryTokens.length === 0 && !input.scopeQuery) {
    return rolledOutBreadcrumbs;
  }
  const rankedChains = await retrieveRankedEpisodicChains(store, input, maxChains);
  return mergePreferredBreadcrumbs(rolledOutBreadcrumbs, rankedChains, maxChains);
}

async function retrieveRankedEpisodicChains(
  store: EpisodicRetrievalStore,
  input: EpisodicRetrievalInput,
  maxChains: number,
): Promise<EpisodicRetrievalChain[]> {
  const queryTokens = tokenizeQuery(input.contextText);
  const normalizedQuery = normalizeSearchText(input.contextText);
  const episodicPolicy = resolveMemoryRetrievalPolicy(input.memoryRetrievalPolicy).episodic;
  const maxDepth = normalizeNonNegativeInteger(input.maxDepth, episodicPolicy.maxDepth);
  const maxEpisodesPerChain = positiveIntegerOr(
    input.maxEpisodesPerChain,
    episodicPolicy.maxEpisodesPerChain,
  );
  const quarantineFilter = input.sessionQuarantineFilter ?? null;
  const scanLimit = positiveIntegerOr(input.scanLimit, episodicPolicy.scanLimit);
  const isRootCandidate = (candidate: EpisodeCandidate | null): candidate is EpisodeCandidate => (
    candidate !== null && candidate.score >= episodicPolicy.minRootMatchScore
  );
  const episodes = await readRetained({
    limit: scanLimit,
    readPage: async offset => (await store.listEpisodes({ limit: scanLimit, offset, order: 'desc' }))
      .map(episode => readEpisode(episode, input)),
    rowId: episode => episode.id,
    isRetained: (episode) => {
      if (!isEpisodeQuarantined(quarantineFilter, episode)) return true;
      if (
        input.onQuarantineWithheld
        && isRootCandidate(scoreEpisode(episode, queryTokens, normalizedQuery, input.scopeQuery))
      ) {
        input.onQuarantineWithheld({ kind: 'episode', id: episode.id });
      }
      return false;
    },
  });
  const episodeIndex = new Map(episodes.map(episode => [episode.id, episode]));
  const roots = episodes
    .filter((episode) => {
      if (isEpisodeVisibleForTurn(episode, input)) return true;
      // Report only withheld episodes that would have matched the query.
      if (
        input.onVisibilityWithheld
        && isEpisodeWithheldByVisibility(episode, input)
        && isRootCandidate(scoreEpisode(episode, queryTokens, normalizedQuery, input.scopeQuery))
      ) {
        input.onVisibilityWithheld(episode.id);
      }
      return false;
    })
    .map(episode => scoreEpisode(episode, queryTokens, normalizedQuery, input.scopeQuery))
    .filter(isRootCandidate)
    .sort(compareEpisodeCandidates);

  const chains: EpisodicRetrievalChain[] = [];
  const usedEpisodeIds = new Set<string>();
  for (const root of roots) {
    if (usedEpisodeIds.has(root.episode.id)) continue;
    const chain = await buildEpisodeChain({
      store,
      root,
      input,
      queryTokens,
      normalizedQuery,
      episodeIndex,
      maxDepth,
      maxEpisodesPerChain,
      arcScanLimit: episodicPolicy.arcScanLimit,
      minRelatedMatchScore: episodicPolicy.minRelatedMatchScore,
    });
    if (chain.episodes.length === 0) continue;
    chains.push(chain);
    for (const episode of chain.episodes) {
      usedEpisodeIds.add(episode.id);
    }
    if (chains.length >= maxChains) break;
  }

  const rankedChains = chains.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return left.rootEpisodeId.localeCompare(right.rootEpisodeId);
  });
  return rankedChains;
}

/**
 * Deliberately query canonical L0.1 episodes using the same lexical ranking,
 * visibility rules, and arc expansion as foreground episodic retrieval.
 */
export async function searchEpisodicEpisodesLexically(
  store: EpisodicRetrievalStore,
  input: EpisodicLexicalSearchInput,
): Promise<EpisodicLexicalSearchResult[]> {
  const query = input.query.trim();
  if (!query) return [];
  const { includeChain, limit, query: _query, ...retrievalInput } = input;
  const episodicPolicy = resolveMemoryRetrievalPolicy(input.memoryRetrievalPolicy).episodic;
  const resultLimit = positiveIntegerOr(limit, episodicPolicy.maxChains);
  const chains = await retrieveRankedEpisodicChains(store, {
    ...retrievalInput,
    contextText: query,
  }, includeChain
    ? positiveIntegerOr(input.scanLimit, episodicPolicy.scanLimit)
    : resultLimit);
  const queryTokens = tokenizeQuery(query);
  const normalizedQuery = normalizeSearchText(query);

  return chains.flatMap((chain) => {
    if (includeChain && !includeChain(chain)) return [];
    const episode = chain.episodes.find(candidate => candidate.id === chain.rootEpisodeId);
    if (!episode) return [];
    const evidence = scoreEpisode(episode, queryTokens, normalizedQuery);
    if (!evidence) return [];
    return [{
      episode: cloneEpisode(episode),
      chain,
      lexicalScore: evidence.lexicalScore,
      matchedTerms: [...evidence.matchedTerms].sort(),
      retrievalMode: 'lexical' as const,
    }];
  }).slice(0, resultLimit);
}

/**
 * Apply canonical visibility and arc expansion to a root selected by another
 * retrieval mode (for example semantic episode search).
 */
export async function buildEpisodicChainFromRoot(
  store: EpisodicRetrievalStore,
  input: EpisodicSelectedRootInput,
): Promise<EpisodicRetrievalChain | null> {
  if (!Number.isFinite(input.rootScore) || input.rootScore < 0 || input.rootScore > 1) {
    throw new Error('episodic selected-root score must be between 0 and 1');
  }
  const root = await store.getEpisode(input.episodeId);
  if (!root) return null;
  const parsedRoot = readEpisode(root, input);
  const quarantineFilter = input.sessionQuarantineFilter ?? null;
  if (isEpisodeQuarantined(quarantineFilter, parsedRoot)) {
    input.onQuarantineWithheld?.({ kind: 'episode', id: parsedRoot.id });
    return null;
  }
  const rootVisibilityInput = { ...input, contextText: input.contextText ?? '' };
  if (!isEpisodeVisibleForTurn(parsedRoot, rootVisibilityInput)) {
    if (isEpisodeWithheldByVisibility(parsedRoot, rootVisibilityInput)) {
      input.onVisibilityWithheld?.(parsedRoot.id);
    }
    return null;
  }
  if (input.scopeQuery?.mode === 'only' && !episodeMatchesScopeQuery(parsedRoot, input.scopeQuery)) {
    return null;
  }

  const episodicPolicy = resolveMemoryRetrievalPolicy(input.memoryRetrievalPolicy).episodic;
  const query = input.contextText?.trim() ?? '';
  const queryTokens = tokenizeQuery(query);
  const normalizedQuery = normalizeSearchText(query);
  const lexicalEvidence = scoreEpisode(parsedRoot, queryTokens, normalizedQuery, input.scopeQuery);
  const matchedTerms = new Set([
    ...(input.matchedTerms ?? []),
    ...(lexicalEvidence?.matchedTerms ?? []),
  ]);
  return await buildEpisodeChain({
    store,
    root: {
      episode: parsedRoot,
      score: input.rootScore,
      lexicalScore: lexicalEvidence?.lexicalScore ?? 0,
      matchedTerms: [...matchedTerms].sort(),
    },
    input: {
      ...input,
      contextText: query,
    },
    queryTokens,
    normalizedQuery,
    // The walk reads each episode it reaches from the store.
    episodeIndex: new Map([[parsedRoot.id, parsedRoot]]),
    maxDepth: normalizeNonNegativeInteger(input.maxDepth, episodicPolicy.maxDepth),
    maxEpisodesPerChain: positiveIntegerOr(
      input.maxEpisodesPerChain,
      episodicPolicy.maxEpisodesPerChain,
    ),
    arcScanLimit: episodicPolicy.arcScanLimit,
    minRelatedMatchScore: episodicPolicy.minRelatedMatchScore,
  });
}

export async function retrieveEpisodicTimeline(
  store: EpisodicTimelineStore,
  input: EpisodicTimelineInput,
): Promise<EpisodicTimelineEntry[]> {
  const episodicPolicy = resolveMemoryRetrievalPolicy(input.memoryRetrievalPolicy).episodic;
  const limit = positiveIntegerOr(input.limit, episodicPolicy.timelineLimit);
  const scanLimit = positiveIntegerOr(
    input.scanLimit,
    Math.max(episodicPolicy.timelineScanLimit, limit * 4),
  );
  const maxDepth = normalizeNonNegativeInteger(input.maxDepth, episodicPolicy.timelineMaxDepth);
  const maxEpisodesPerRoot = Math.max(
    2,
    positiveIntegerOr(input.maxEpisodesPerRoot, episodicPolicy.timelineMaxEpisodesPerRoot),
  );
  const quarantineFilter = input.sessionQuarantineFilter ?? null;
  const visibilityInput: EpisodicRetrievalInput = {
    contextText: '',
    channelId: input.channelId,
    audienceChannelId: input.audienceChannelId,
    ownConversation: input.ownConversation,
    trustLevel: input.trustLevel,
    channelDisclosure: input.channelDisclosure,
    ...(input.canonicalContactId ? { canonicalContactId: input.canonicalContactId } : {}),
    ...(input.accessScope ? { accessScope: input.accessScope } : {}),
    ...(input.scopeQuery ? { scopeQuery: input.scopeQuery } : {}),
    sessionQuarantineFilter: quarantineFilter,
  };

  const scannedEpisodes = (await readRetained({
    limit: scanLimit,
    readPage: async offset => (await store.searchByTime({
      ...(input.from ? { from: input.from } : {}),
      ...(input.to ? { to: input.to } : {}),
      limit: scanLimit,
      offset,
    })).map(episode => readEpisode(episode, input)),
    rowId: episode => episode.id,
    isRetained: episode => !isEpisodeQuarantined(quarantineFilter, episode),
  })).sort(compareEpisodesChronological);

  const episodeIndex = new Map<string, Episode>();
  for (const episode of scannedEpisodes) {
    episodeIndex.set(episode.id, episode);
  }

  const visibleRoots = scannedEpisodes
    .filter((episode) => {
      if (isEpisodeVisibleForTurn(episode, visibilityInput)) return true;
      if (isEpisodeWithheldByVisibility(episode, visibilityInput)) {
        input.onVisibilityWithheld?.(episode.id);
      }
      return false;
    })
    .slice(0, limit);
  const inRangeEpisodeIds = new Set(visibleRoots.map(episode => episode.id));
  const entriesById = new Map<string, EpisodicTimelineEntry>();

  for (const root of visibleRoots) {
    if (entriesById.size >= limit && !entriesById.has(root.id)) break;
    recordTimelineEntry(entriesById, {
      episode: root,
      source: 'range',
      outsideRequestedRange: false,
    });
    if (entriesById.size >= limit) continue;

    const chain = await buildEpisodeChain({
      store,
      root: {
        episode: root,
        score: root.salience.score,
        lexicalScore: 0,
        matchedTerms: [],
      },
      input: visibilityInput,
      queryTokens: [],
      normalizedQuery: '',
      episodeIndex,
      maxDepth,
      maxEpisodesPerChain: maxEpisodesPerRoot,
      arcScanLimit: episodicPolicy.arcScanLimit,
      minRelatedMatchScore: episodicPolicy.minRelatedMatchScore,
    });

    for (const episode of chain.episodes.slice(1).sort(compareEpisodesChronological)) {
      if (entriesById.has(episode.id)) continue;
      if (entriesById.size >= limit) break;
      const arc = findTimelineArcForEpisode(episode.id, chain.arcs);
      const linkedFromEpisodeId = arc
        ? (arc.sourceEpisodeId === episode.id ? arc.targetEpisodeId : arc.sourceEpisodeId)
        : undefined;
      const source = inRangeEpisodeIds.has(episode.id) ? 'range' : 'linked';
      recordTimelineEntry(entriesById, {
        episode,
        source,
        outsideRequestedRange: !episodeOverlapsRange(episode, input.from, input.to),
        ...(arc ? { relation: arc.arcKind, linkedArcId: arc.id } : {}),
        ...(linkedFromEpisodeId ? { linkedFromEpisodeId } : {}),
      });
    }
  }

  return [...entriesById.values()].sort((left, right) => (
    compareEpisodesChronological(left.episode, right.episode)
    || sourceOrder(left.source) - sourceOrder(right.source)
  ));
}

export interface EpisodeArcMembership {
  arc: EpisodeArc;
  /** Resolved member episodes (arc source and target) in chronological order. */
  members: Episode[];
}

export interface EpisodeArcMembershipOptions {
  /** The conversation that receives the result; see RetrievalAccessOptions. */
  audienceChannelId: string | undefined;
  arcKind?: EpisodeArcKind;
  limit?: number;
  offset?: number;
}

/**
 * Lists the arcs one episode belongs to, with every member episode
 * resolved — the "which threads is this memory part of" surface that the
 * recall-expansion tool (z6z) consumes. Fails closed when an arc references
 * an unavailable episode: a dangling arc member is a store invariant
 * violation (consolidation re-points memberships), never data to skip.
 */
export async function listEpisodeArcMemberships(
  store: EpisodicArcMembershipStore,
  episodeId: string,
  options: EpisodeArcMembershipOptions,
): Promise<EpisodeArcMembership[]> {
  const arcs = (await store.listEpisodeArcsForEpisode(episodeId, {
    direction: 'both',
    ...(options.arcKind ? { arcKind: options.arcKind } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.offset !== undefined ? { offset: options.offset } : {}),
  })).map(arc => parseEpisodeArc(cloneEpisodeArc(arc)));

  const memberIds = [...new Set(arcs.flatMap(arc => [arc.sourceEpisodeId, arc.targetEpisodeId]))];
  if (memberIds.length === 0) return [];
  const episodesById = new Map(
    (await store.getEpisodesByIds(memberIds)).map(episode => [episode.id, readEpisode(episode, options)]),
  );

  return arcs.map((arc) => {
    const members = [arc.sourceEpisodeId, arc.targetEpisodeId].map((memberId) => {
      const member = episodesById.get(memberId);
      if (!member) {
        throw new Error(`episode arc "${arc.id}" references unavailable episode "${memberId}"`);
      }
      return cloneEpisode(member);
    });
    members.sort(compareEpisodesChronological);
    return { arc, members };
  });
}

export function countEpisodicChainEpisodes(chains: readonly EpisodicRetrievalChain[]): number {
  const ids = new Set<string>();
  for (const chain of chains) {
    for (const episode of chain.episodes) {
      ids.add(episode.id);
    }
  }
  return ids.size;
}

export function collectEpisodicChainProvenanceRefs(
  chains: readonly EpisodicRetrievalChain[],
): string[] {
  const refs = new Set<string>();
  for (const chain of chains) {
    for (const episode of chain.episodes) {
      refs.add(`l01_episode:${episode.id}`);
      collectSpanRefProvenance(episode.spanRefs, refs);
      collectArtifactRefProvenance(episode.artifactRefs, refs);
      collectExplicitProvenance(episode.provenanceRefs, refs);
    }
    for (const arc of chain.arcs) {
      refs.add(`l01_episode_arc:${arc.id}`);
      collectSpanRefProvenance(arc.spanRefs, refs);
      collectArtifactRefProvenance(arc.artifactRefs, refs);
      collectExplicitProvenance(arc.provenanceRefs, refs);
    }
  }
  return [...refs].sort();
}

async function buildEpisodeChain(input: {
  store: EpisodicRetrievalStore;
  root: EpisodeCandidate;
  input: EpisodicRetrievalInput;
  queryTokens: string[];
  normalizedQuery: string;
  episodeIndex: Map<string, Episode>;
  maxDepth: number;
  maxEpisodesPerChain: number;
  arcScanLimit: number;
  minRelatedMatchScore: number;
}): Promise<EpisodicRetrievalChain> {
  const episodes: Episode[] = [cloneEpisode(input.root.episode)];
  const arcs: EpisodeArc[] = [];
  const matchedTerms = new Set(input.root.matchedTerms);
  const visited = new Set([input.root.episode.id]);
  const queue: Array<{ episode: Episode; depth: number }> = [
    { episode: input.root.episode, depth: 0 },
  ];
  const quarantineFilter = input.input.sessionQuarantineFilter ?? null;
  const resolveRelated = async (arc: EpisodeArc, episodeId: string): Promise<Episode> => (
    await resolveEpisode(
      input.store,
      input.input,
      input.episodeIndex,
      arc.sourceEpisodeId === episodeId ? arc.targetEpisodeId : arc.sourceEpisodeId,
      arc.id,
    )
  );

  while (queue.length > 0 && episodes.length < input.maxEpisodesPerChain) {
    const current = queue.shift();
    if (!current || current.depth >= input.maxDepth) continue;

    const relatedArcs = (await readRetained({
      limit: input.arcScanLimit,
      readPage: async offset => (await input.store.listEpisodeArcsForEpisode(current.episode.id, {
        direction: 'both',
        limit: input.arcScanLimit,
        offset,
      })).map(arc => parseEpisodeArc(cloneEpisodeArc(arc))),
      rowId: arc => arc.id,
      isRetained: async (arc) => {
        if (!quarantineFilter) return true;
        if (isEpisodeArcQuarantined(quarantineFilter, arc)) {
          input.input.onQuarantineWithheld?.({ kind: 'arc', id: arc.id });
          return false;
        }
        const related = await resolveRelated(arc, current.episode.id);
        if (!isEpisodeQuarantined(quarantineFilter, related)) return true;
        input.input.onQuarantineWithheld?.({ kind: 'episode', id: related.id });
        return false;
      },
    })).sort(compareArcs);

    for (const arc of relatedArcs) {
      if (episodes.length >= input.maxEpisodesPerChain) break;
      const related = await resolveRelated(arc, current.episode.id);
      if (visited.has(related.id)) continue;
      if (!isEpisodeVisibleForTurn(related, input.input)) continue;
      if (input.input.scopeQuery?.mode === 'only' && !episodeMatchesScopeQuery(related, input.input.scopeQuery)) {
        continue;
      }

      const candidate = scoreEpisode(
        related,
        input.queryTokens,
        input.normalizedQuery,
        input.input.scopeQuery,
      );
      if (!isRelatedEpisodeUseful(
        input.root,
        arc,
        candidate,
        input.queryTokens,
        input.minRelatedMatchScore,
      )) {
        continue;
      }

      visited.add(related.id);
      episodes.push(cloneEpisode(related));
      arcs.push(cloneEpisodeArc(arc));
      for (const term of candidate?.matchedTerms ?? []) {
        matchedTerms.add(term);
      }
      queue.push({ episode: related, depth: current.depth + 1 });
    }
  }

  const arcScore = arcs.reduce((sum, arc) => sum + (arc.salience * arc.confidence * 0.12), 0);
  const relatedScore = episodes
    .slice(1)
    .map(episode => scoreEpisode(episode, input.queryTokens, input.normalizedQuery, input.input.scopeQuery)?.score ?? 0)
    .reduce((sum, score) => sum + (score * 0.35), 0);

  return {
    rootEpisodeId: input.root.episode.id,
    episodes,
    arcs,
    score: Number((input.root.score + relatedScore + arcScore).toFixed(4)),
    matchedTerms: [...matchedTerms].sort(),
  };
}

async function resolveEpisode(
  store: EpisodicRetrievalStore,
  audience: Pick<EpisodicRetrievalInput, 'audienceChannelId'>,
  episodeIndex: Map<string, Episode>,
  episodeId: string,
  arcId: string,
): Promise<Episode> {
  const indexed = episodeIndex.get(episodeId);
  if (indexed) return indexed;

  const episode = await store.getEpisode(episodeId);
  if (!episode) {
    throw new Error(`episode arc "${arcId}" references unavailable episode "${episodeId}"`);
  }
  const parsed = readEpisode(episode, audience);
  episodeIndex.set(parsed.id, parsed);
  return parsed;
}

/** Every stored episode enters recall here, so none is scored or shown unfiltered. */
function readEpisode(
  stored: Episode,
  audience: Pick<EpisodicRetrievalInput, 'audienceChannelId'>,
): Episode {
  return episodeForAudience(parseEpisode(cloneEpisode(stored)), audience.audienceChannelId);
}

function scoreEpisode(
  episode: Episode,
  queryTokens: readonly string[],
  normalizedQuery: string,
  scopeQuery?: MemoryScopeQuery,
): EpisodeCandidate | null {
  const matchedTerms = new Set<string>();
  let weightedMatches = 0;

  const weightedFields = [
    { weight: 2.4, tokens: tokenizeSearchText(episode.themes.join(' ')) },
    {
      weight: 2.0,
      tokens: tokenizeSearchText([episode.title, episode.meaning?.text ?? ''].join(' ')),
    },
    { weight: 1.3, tokens: tokenizeSearchText(episode.landmark) },
    { weight: 0.8, tokens: tokenizeSearchText(episode.affect.labels.join(' ')) },
  ];

  for (const queryToken of queryTokens) {
    let bestWeight = 0;
    for (const field of weightedFields) {
      if (field.tokens.some(token => tokensMatch(token, queryToken))) {
        bestWeight = Math.max(bestWeight, field.weight);
      }
    }
    if (bestWeight > 0) {
      matchedTerms.add(queryToken);
      weightedMatches += bestWeight;
    }
  }

  const scopeMatch = episodeMatchesScopeQuery(episode, scopeQuery);
  const searchableText = normalizeSearchText([
    episode.title,
    episode.landmark,
    episode.themes.join(' '),
    episode.affect.labels.join(' '),
    episode.meaning?.text ?? '',
  ].join(' '));
  const phraseBoost = normalizedQuery.length >= 6 && searchableText.includes(normalizedQuery)
    ? 0.25
    : 0;
  const queryDenominator = Math.max(1, queryTokens.length * 2.4);
  const lexicalScore = Math.min(1, (weightedMatches / queryDenominator) + phraseBoost);
  const score = Math.min(
    1,
    lexicalScore
      + (episode.salience.score * 0.22)
      + (scopeMatch ? 0.18 : 0),
  );

  if (matchedTerms.size === 0 && !scopeMatch) {
    return null;
  }

  return {
    episode,
    score,
    lexicalScore,
    matchedTerms: [...matchedTerms],
  };
}

function isRelatedEpisodeUseful(
  root: EpisodeCandidate,
  arc: EpisodeArc,
  related: EpisodeCandidate | null,
  queryTokens: readonly string[],
  minRelatedMatchScore: number,
): boolean {
  if (related && related.score >= minRelatedMatchScore) {
    return true;
  }
  const queryThemeMatch = arc.themes.some(theme => (
    queryTokens.some(token => tokensMatch(normalizeToken(theme), token))
  ));
  if (queryThemeMatch) {
    return true;
  }
  const rootThemeSet = new Set(root.episode.themes.map(normalizeToken));
  const sharedRootTheme = arc.themes.some(theme => rootThemeSet.has(normalizeToken(theme)));
  if (sharedRootTheme && arc.confidence >= 0.4) {
    return true;
  }
  return (
    (arc.arcKind === 'continuation' || arc.arcKind === 'causal' || arc.arcKind === 'resolution')
    && arc.confidence >= 0.45
  );
}

/** Lived in the person's own channels, all of it: a merged episode can hold turns of another conversation. */
function isOwnEpisode(episode: Episode, ownConversation: OwnConversation | undefined): boolean {
  const isOwn = (channelId: string | undefined): boolean => (
    channelId !== undefined && isOwnSession(ownConversation, channelId)
  );
  return isOwn(episode.channelId) && episode.spanRefs.every(span => isOwn(span.channelId ?? episode.channelId));
}

export function isEpisodeVisibleForTurn(episode: Episode, input: EpisodicRetrievalInput): boolean {
  // A merged episode can hold turns of another conversation, so every span counts.
  const isWithheldSource = (channelId: string | undefined): boolean => (
    isWithheldFromCompanionDm(input.audienceChannelId, { channelId })
  );
  if (isWithheldSource(episode.channelId)
    || episode.spanRefs.some(span => isWithheldSource(span.channelId ?? episode.channelId))) {
    return false;
  }
  if (input.accessScope === 'companion_self_reflection' || input.accessScope === 'companion_self_creation') {
    return input.scopeQuery?.mode !== 'only'
      || episodeMatchesScopeQuery(episode, input.scopeQuery);
  }
  if (episode.channelId === input.channelId || isOwnEpisode(episode, input.ownConversation)) {
    return true;
  }
  if (input.scopeQuery?.mode === 'only' && !episodeMatchesScopeQuery(episode, input.scopeQuery)) {
    return false;
  }

  const contactMatch = input.canonicalContactId !== undefined
    && episode.participantContactIds.includes(input.canonicalContactId);
  if (!contactMatch) {
    return false;
  }

  // E3.3: the retired 'broadcast' visibility check is now the envelope flag.
  return !input.channelDisclosure.broadcast && trustAtLeast(input.trustLevel, 'trusted');
}

/**
 * An episode the trust/room gate hides from this turn. An episode excluded
 * only because the caller asked for a narrower scope is filtered, not gated.
 */
function isEpisodeWithheldByVisibility(episode: Episode, input: EpisodicRetrievalInput): boolean {
  if (isEpisodeVisibleForTurn(episode, input)) return false;
  return !(input.scopeQuery?.mode === 'only' && !episodeMatchesScopeQuery(episode, input.scopeQuery));
}

function episodeMatchesScopeQuery(episode: Episode, scopeQuery: MemoryScopeQuery | undefined): boolean {
  if (!scopeQuery) return false;
  const refMatch = scopeQuery.refs?.some((ref) => {
    if (ref.kind === 'conversation') {
      return episode.threadId === ref.id || episode.channelId === ref.id;
    }
    if (ref.kind === 'contact') {
      return episode.participantContactIds.includes(ref.id);
    }
    return false;
  }) ?? false;
  if (refMatch) return true;

  const episodeThemeSet = new Set(episode.themes.map(normalizeToken));
  return scopeQuery.tags?.some(tag => episodeThemeSet.has(normalizeToken(tag))) ?? false;
}

function compareEpisodeCandidates(left: EpisodeCandidate, right: EpisodeCandidate): number {
  if (right.score !== left.score) return right.score - left.score;
  if (right.episode.salience.score !== left.episode.salience.score) {
    return right.episode.salience.score - left.episode.salience.score;
  }
  if (right.episode.startedAt !== left.episode.startedAt) {
    return right.episode.startedAt.localeCompare(left.episode.startedAt);
  }
  return left.episode.id.localeCompare(right.episode.id);
}

function compareArcs(left: EpisodeArc, right: EpisodeArc): number {
  const rightScore = right.salience * right.confidence;
  const leftScore = left.salience * left.confidence;
  if (rightScore !== leftScore) return rightScore - leftScore;
  if (right.updatedAt !== left.updatedAt) return right.updatedAt.localeCompare(left.updatedAt);
  return left.id.localeCompare(right.id);
}

function compareEpisodesChronological(left: Episode, right: Episode): number {
  if (left.startedAt !== right.startedAt) return left.startedAt.localeCompare(right.startedAt);
  if (left.endedAt !== right.endedAt) return left.endedAt.localeCompare(right.endedAt);
  return left.id.localeCompare(right.id);
}

function sourceOrder(source: EpisodicTimelineEntry['source']): number {
  return source === 'range' ? 0 : 1;
}

function recordTimelineEntry(
  entriesById: Map<string, EpisodicTimelineEntry>,
  entry: EpisodicTimelineEntry,
): void {
  const existing = entriesById.get(entry.episode.id);
  if (!existing || (existing.source === 'linked' && entry.source === 'range')) {
    entriesById.set(entry.episode.id, {
      ...entry,
      episode: cloneEpisode(entry.episode),
    });
  }
}

function findTimelineArcForEpisode(
  episodeId: string,
  arcs: readonly EpisodeArc[],
): EpisodeArc | undefined {
  return arcs.find(arc => arc.sourceEpisodeId === episodeId || arc.targetEpisodeId === episodeId);
}

function episodeOverlapsRange(episode: Episode, from: string | undefined, to: string | undefined): boolean {
  if (from !== undefined && episode.endedAt < from) return false;
  if (to !== undefined && episode.startedAt > to) return false;
  return true;
}

function tokenizeQuery(value: string): string[] {
  return [...new Set(tokenizeSearchText(value).filter(token => !QUERY_STOP_WORDS.has(token)))];
}

function tokenizeSearchText(value: string): string[] {
  return normalizeSearchText(value).match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? [];
}

function normalizeSearchText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeToken(value: string): string {
  return normalizeSearchText(value).replace(/\s+/g, '_');
}

function tokensMatch(candidateToken: string, queryToken: string): boolean {
  if (candidateToken === queryToken) return true;
  const candidateStem = singularizeToken(candidateToken);
  const queryStem = singularizeToken(queryToken);
  if (candidateStem === queryStem) return true;
  return (
    candidateToken.length >= 5
    && queryToken.length >= 5
    && (candidateToken.includes(queryToken) || queryToken.includes(candidateToken))
  );
}

function singularizeToken(token: string): string {
  if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('es') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('s') && token.length > 4) return token.slice(0, -1);
  return token;
}


function normalizeNonNegativeInteger(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  const normalized = Math.floor(value as number);
  return normalized >= 0 ? normalized : fallback;
}

function collectSpanRefProvenance(refs: readonly EpisodeSpanRef[], out: Set<string>): void {
  for (const ref of refs) {
    out.add(`l0_span:${ref.spanId}`);
    if (ref.sessionId) out.add(`session:${ref.sessionId}`);
    if (ref.startTurnId) out.add(`turn:${ref.startTurnId}`);
    if (ref.endTurnId) out.add(`turn:${ref.endTurnId}`);
  }
}

function collectArtifactRefProvenance(refs: readonly EpisodeArtifactRef[], out: Set<string>): void {
  for (const ref of refs) {
    out.add(`l0_artifact:${ref.artifactId}`);
  }
}

function collectExplicitProvenance(refs: readonly EpisodeProvenanceRef[], out: Set<string>): void {
  for (const ref of refs) {
    out.add(`${ref.kind}:${ref.refId}`);
  }
}
