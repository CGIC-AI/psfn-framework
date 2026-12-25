import type { Episode } from '../../../shared/contracts/episodic-memory.js';
import {
  cloneRolledOutSessionBoundary,
  type RolledOutSessionBoundary,
} from '../../../core/session/rolled-out-session-boundary.js';
import type {
  EpisodicRetrievalChain,
  EpisodicRetrievalStore,
} from './episodic-types.js';

export async function retrieveRolledOutBreadcrumbs(input: {
  store: EpisodicRetrievalStore;
  boundary?: RolledOutSessionBoundary;
  maxChains: number;
  scanLimit: number;
  isVisible(episode: Episode): boolean;
  readEpisode(stored: Episode): Episode;
}): Promise<EpisodicRetrievalChain[]> {
  if (!input.boundary) return [];
  const boundary = cloneRolledOutSessionBoundary(input.boundary);
  const read = async (limit: number): Promise<Episode[]> => await input.store.searchByTime({
    to: new Date(boundary.beforeMs).toISOString(),
    // apq0 decoupled thread_id from sessionId; a rolled-out session's episodes
    // are scoped by real span-session identity, not the topic-thread column.
    spanSessionId: boundary.sessionId,
    order: 'desc',
    limit,
  });
  const onlyVisible = (episodes: readonly Episode[]): Episode[] => (
    episodes.map(input.readEpisode).filter(input.isVisible)
  );

  // A session can hold hundreds of episodes and only the newest visible few are
  // shown, so the rest is read only when the newest hide too many.
  const newestCount = Math.min(input.scanLimit, input.maxChains * 4);
  const newest = await read(newestCount);
  let visible = onlyVisible(newest);
  const hasMore = newest.length === newestCount && newestCount < input.scanLimit;
  if (visible.length < input.maxChains && hasMore) {
    visible = onlyVisible(await read(input.scanLimit));
  }

  return visible
    .slice(0, input.maxChains)
    .map(episode => ({
      rootEpisodeId: episode.id,
      episodes: [episode],
      arcs: [],
      score: 0,
      matchedTerms: [],
    }));
}

/**
 * Without breadcrumbs the bounded block is the ranked chains up to the cap.
 * With breadcrumbs, they have first claim on the block, but an explicit
 * semantic match always retains one slot unless it already enriches a
 * breadcrumb root.
 */
export function mergePreferredBreadcrumbs(
  breadcrumbs: readonly EpisodicRetrievalChain[],
  rankedChains: readonly EpisodicRetrievalChain[],
  maxChains: number,
): EpisodicRetrievalChain[] {
  // psfn-framework-ik47b.4: the merge below keeps one ranked chain, which
  // collapsed every turn without a rolled-out boundary to a single chain.
  if (breadcrumbs.length === 0) {
    return rankedChains.slice(0, maxChains).map(chain => structuredClone(chain));
  }
  let merged = breadcrumbs.map(chain => structuredClone(chain));
  const indexByRootId = new Map(merged.map((chain, index) => [chain.rootEpisodeId, index]));
  let usedEpisodeIds = new Set(merged.flatMap(chain => chain.episodes.map(episode => episode.id)));

  for (const chain of rankedChains) {
    const breadcrumbIndex = indexByRootId.get(chain.rootEpisodeId);
    if (breadcrumbIndex === undefined) continue;
    const overlapsAnotherBreadcrumb = chain.episodes.some(episode => (
      episode.id !== chain.rootEpisodeId && usedEpisodeIds.has(episode.id)
    ));
    if (!overlapsAnotherBreadcrumb) {
      merged[breadcrumbIndex] = structuredClone(chain);
      usedEpisodeIds = new Set(merged.flatMap(item => item.episodes.map(episode => episode.id)));
    }
  }

  for (const chain of rankedChains) {
    if (usedEpisodeIds.has(chain.rootEpisodeId)) continue;
    const chainEpisodeIds = new Set(chain.episodes.map(episode => episode.id));
    merged = merged.filter(item => !chainEpisodeIds.has(item.rootEpisodeId));
    if (merged.length >= maxChains) {
      merged.splice(Math.max(0, maxChains - 1));
    }
    merged.push(structuredClone(chain));
    break;
  }

  return merged.slice(0, maxChains);
}
