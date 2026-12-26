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
  createEpisodeScorer,
  episodeMatchesScopeQuery,
  normalizeTheme,
  type EpisodeCandidate,
  type EpisodeScorer,
} from './episode-scoring.js';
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
  EpisodicChainStore,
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

/**
 * What one search knows of the episodes it has met. Its chains lead over the
 * same episodes again and again, so all parts of one search use the same state
 * and check and score each episode once.
 */
export interface EpisodicSearchState {
  scorer: EpisodeScorer;
  /** By id, as the audience of this search may read them. */
  episodes: Map<string, Episode>;
}

export function createEpisodicSearchState(
  text: string,
  scopeQuery: MemoryScopeQuery | undefined,
): EpisodicSearchState {
  return { scorer: createEpisodeScorer(text, scopeQuery), episodes: new Map() };
}

/** One ranked chain and the root it grew from. */
interface RankedEpisodicChain {
  root: EpisodeCandidate;
  chain: EpisodicRetrievalChain;
}

export async function retrieveEpisodicChains(
  store: EpisodicRetrievalStore,
  input: EpisodicRetrievalInput,
): Promise<EpisodicRetrievalChain[]> {
  const state = createEpisodicSearchState(input.contextText, input.scopeQuery);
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
  if (!state.scorer.hasWords && !input.scopeQuery) {
    return rolledOutBreadcrumbs;
  }
  const rankedChains = await retrieveRankedEpisodicChains(store, input, state, maxChains);
  return mergePreferredBreadcrumbs(
    rolledOutBreadcrumbs,
    rankedChains.map(({ chain }) => chain),
    maxChains,
  );
}

async function retrieveRankedEpisodicChains(
  store: EpisodicChainStore,
  input: EpisodicRetrievalInput,
  state: EpisodicSearchState,
  maxChains: number,
): Promise<RankedEpisodicChain[]> {
  const { scorer } = state;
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
        && isRootCandidate(scorer.score(episode))
      ) {
        input.onQuarantineWithheld({ kind: 'episode', id: episode.id });
      }
      return false;
    },
  });
  for (const episode of episodes) state.episodes.set(episode.id, episode);
  const roots = episodes
    .filter((episode) => {
      if (isEpisodeVisibleForTurn(episode, input)) return true;
      // Report only withheld episodes that would have matched the query.
      if (
        input.onVisibilityWithheld
        && isEpisodeWithheldByVisibility(episode, input)
        && isRootCandidate(scorer.score(episode))
      ) {
        input.onVisibilityWithheld(episode.id);
      }
      return false;
    })
    .map(episode => scorer.score(episode))
    .filter(isRootCandidate)
    .sort(compareEpisodeCandidates);

  const chains: RankedEpisodicChain[] = [];
  const usedEpisodeIds = new Set<string>();
  for (const root of roots) {
    if (usedEpisodeIds.has(root.episode.id)) continue;
    const chain = await buildEpisodeChain({
      store,
      root,
      input,
      state,
      maxDepth,
      maxEpisodesPerChain,
      arcScanLimit: episodicPolicy.arcScanLimit,
      minRelatedMatchScore: episodicPolicy.minRelatedMatchScore,
    });
    if (chain.episodes.length === 0) continue;
    chains.push({ root, chain });
    for (const episode of chain.episodes) {
      usedEpisodeIds.add(episode.id);
    }
    if (chains.length >= maxChains) break;
  }

  return chains.sort(({ chain: left }, { chain: right }) => {
    if (right.score !== left.score) return right.score - left.score;
    return left.rootEpisodeId.localeCompare(right.rootEpisodeId);
  });
}

/**
 * Deliberately query canonical L0.1 episodes using the same lexical ranking,
 * visibility rules, and arc expansion as foreground episodic retrieval.
 */
export async function searchEpisodicEpisodesLexically(
  store: EpisodicChainStore,
  input: EpisodicLexicalSearchInput,
  state: EpisodicSearchState = createEpisodicSearchState(input.query, input.scopeQuery),
): Promise<EpisodicLexicalSearchResult[]> {
  const query = input.query.trim();
  if (!query) return [];
  const { includeChain, limit, query: _query, ...retrievalInput } = input;
  const episodicPolicy = resolveMemoryRetrievalPolicy(input.memoryRetrievalPolicy).episodic;
  const resultLimit = positiveIntegerOr(limit, episodicPolicy.maxChains);
  const chains = await retrieveRankedEpisodicChains(store, {
    ...retrievalInput,
    contextText: query,
  }, state, includeChain
    ? positiveIntegerOr(input.scanLimit, episodicPolicy.scanLimit)
    : resultLimit);

  return chains.flatMap(({ root, chain }) => {
    if (includeChain && !includeChain(chain)) return [];
    // The requested scope alone can select a root, which is no lexical match.
    if (root.matchedTerms.length === 0) return [];
    return [{
      episode: cloneEpisode(root.episode),
      chain,
      lexicalScore: root.lexicalScore,
      matchedTerms: [...root.matchedTerms].sort(),
      retrievalMode: 'lexical' as const,
    }];
  }).slice(0, resultLimit);
}

/**
 * Apply canonical visibility and arc expansion to a root selected by another
 * retrieval mode (for example semantic episode search).
 */
export async function buildEpisodicChainFromRoot(
  store: EpisodicChainStore,
  input: EpisodicSelectedRootInput,
  state: EpisodicSearchState = createEpisodicSearchState(input.contextText ?? '', input.scopeQuery),
): Promise<EpisodicRetrievalChain | null> {
  if (!Number.isFinite(input.rootScore) || input.rootScore < 0 || input.rootScore > 1) {
    throw new Error('episodic selected-root score must be between 0 and 1');
  }
  const root = await findEpisode(store, input, state, input.episodeId);
  if (!root) return null;
  const quarantineFilter = input.sessionQuarantineFilter ?? null;
  if (isEpisodeQuarantined(quarantineFilter, root)) {
    input.onQuarantineWithheld?.({ kind: 'episode', id: root.id });
    return null;
  }
  const retrievalInput = { ...input, contextText: input.contextText?.trim() ?? '' };
  if (!isEpisodeVisibleForTurn(root, retrievalInput)) {
    if (isEpisodeWithheldByVisibility(root, retrievalInput)) {
      input.onVisibilityWithheld?.(root.id);
    }
    return null;
  }
  if (input.scopeQuery?.mode === 'only' && !episodeMatchesScopeQuery(root, input.scopeQuery)) {
    return null;
  }

  const episodicPolicy = resolveMemoryRetrievalPolicy(input.memoryRetrievalPolicy).episodic;
  const lexicalEvidence = state.scorer.score(root);
  const matchedTerms = new Set([
    ...(input.matchedTerms ?? []),
    ...(lexicalEvidence?.matchedTerms ?? []),
  ]);
  return await buildEpisodeChain({
    store,
    root: {
      episode: root,
      score: input.rootScore,
      lexicalScore: lexicalEvidence?.lexicalScore ?? 0,
      matchedTerms: [...matchedTerms].sort(),
    },
    input: retrievalInput,
    state,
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

  const state = createEpisodicSearchState('', input.scopeQuery);
  for (const episode of scannedEpisodes) {
    state.episodes.set(episode.id, episode);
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
      state,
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
  store: EpisodicChainStore;
  root: EpisodeCandidate;
  input: EpisodicRetrievalInput;
  state: EpisodicSearchState;
  maxDepth: number;
  maxEpisodesPerChain: number;
  arcScanLimit: number;
  minRelatedMatchScore: number;
}): Promise<EpisodicRetrievalChain> {
  const episodes: Episode[] = [cloneEpisode(input.root.episode)];
  const arcs: EpisodeArc[] = [];
  let relatedScore = 0;
  const matchedTerms = new Set(input.root.matchedTerms);
  const visited = new Set([input.root.episode.id]);
  const queue: Array<{ episode: Episode; depth: number }> = [
    { episode: input.root.episode, depth: 0 },
  ];
  const quarantineFilter = input.input.sessionQuarantineFilter ?? null;
  const resolveRelated = async (arc: EpisodeArc, episodeId: string): Promise<Episode> => {
    const relatedId = arc.sourceEpisodeId === episodeId ? arc.targetEpisodeId : arc.sourceEpisodeId;
    const related = await findEpisode(input.store, input.input, input.state, relatedId);
    if (!related) {
      throw new Error(`episode arc "${arc.id}" references unavailable episode "${relatedId}"`);
    }
    return related;
  };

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

      const candidate = input.state.scorer.score(related);
      if (!isRelatedEpisodeUseful(
        input.root,
        arc,
        candidate,
        input.state.scorer,
        input.minRelatedMatchScore,
      )) {
        continue;
      }

      visited.add(related.id);
      episodes.push(cloneEpisode(related));
      arcs.push(cloneEpisodeArc(arc));
      relatedScore += (candidate?.score ?? 0) * 0.35;
      for (const term of candidate?.matchedTerms ?? []) {
        matchedTerms.add(term);
      }
      queue.push({ episode: related, depth: current.depth + 1 });
    }
  }

  const arcScore = arcs.reduce((sum, arc) => sum + (arc.salience * arc.confidence * 0.12), 0);

  return {
    rootEpisodeId: input.root.episode.id,
    episodes,
    arcs,
    score: Number((input.root.score + relatedScore + arcScore).toFixed(4)),
    matchedTerms: [...matchedTerms].sort(),
  };
}

/** An episode of this search; the store is asked only for one it has not met. */
async function findEpisode(
  store: EpisodicChainStore,
  audience: Pick<EpisodicRetrievalInput, 'audienceChannelId'>,
  state: EpisodicSearchState,
  episodeId: string,
): Promise<Episode | undefined> {
  const known = state.episodes.get(episodeId);
  if (known) return known;
  const stored = await store.getEpisode(episodeId);
  if (!stored) return undefined;
  const episode = readEpisode(stored, audience);
  state.episodes.set(episode.id, episode);
  return episode;
}

/** Every stored episode enters recall here, so none is scored or shown unfiltered. */
function readEpisode(
  stored: Episode,
  audience: Pick<EpisodicRetrievalInput, 'audienceChannelId'>,
): Episode {
  return episodeForAudience(parseEpisode(cloneEpisode(stored)), audience.audienceChannelId);
}

function isRelatedEpisodeUseful(
  root: EpisodeCandidate,
  arc: EpisodeArc,
  related: EpisodeCandidate | null,
  scorer: EpisodeScorer,
  minRelatedMatchScore: number,
): boolean {
  if (related && related.score >= minRelatedMatchScore) {
    return true;
  }
  const arcThemes = arc.themes.map(normalizeTheme);
  if (arcThemes.some(theme => scorer.matches(theme))) {
    return true;
  }
  const rootThemeSet = new Set(root.episode.themes.map(normalizeTheme));
  const sharedRootTheme = arcThemes.some(theme => rootThemeSet.has(theme));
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
