import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { Episode, EpisodeArc } from '../../../shared/contracts/episodic-memory.js';
import { createComponentLogger } from '../../../shared/logger.js';
import type { EpisodicStorePort } from '../episodic/store-port.js';
import type { EpisodicChainStore } from './episodic-types.js';

const log = createComponentLogger('Retrieval');

export type EpisodeSearchReadStore = Pick<
  EpisodicStorePort,
  'listEpisodes' | 'getEpisodesByIds' | 'listEpisodeArcsForEpisode' | 'listEpisodeArcsForEpisodes'
>;

export interface EpisodeSearchReads extends EpisodicChainStore {
  /** Reads these episodes together, so that asking for one of them waits for nothing. */
  readAhead(episodeIds: readonly string[]): Promise<void>;
}

/** One store page. An episode with more arcs than that asks the store for the rest. */
const ARCS_PER_EPISODE = 1000;
/** An answer from memory does not wait, so without a pause a search would hold up the whole process. */
const ANSWERS_PER_TURN = 50;

/**
 * What one search has read of the stored episodes and their arcs. Its chains
 * lead over the same episodes again and again: what a chain is missing is read
 * for all episodes known so far in one statement, and answered from memory after
 * that. Make one per search and let it go with the search, because it never
 * looks for changes.
 */
export function createEpisodeSearchReads(store: EpisodeSearchReadStore): EpisodeSearchReads {
  const episodes = new Map<string, Episode>();
  const arcsByEpisode = new Map<string, EpisodeArc[]>();
  /** Episodes at the other end of an arc that nobody has read yet. */
  const linkedIds = new Set<string>();
  let answers = 0;
  let oneByOne = false;

  const remember = (read: Episode[]): Episode[] => {
    for (const episode of read) {
      episodes.set(episode.id, episode);
      linkedIds.delete(episode.id);
    }
    return read;
  };

  const readAhead = async (episodeIds: readonly string[]): Promise<void> => {
    const unread = episodeIds.filter(id => !episodes.has(id));
    if (unread.length > 0) remember(await store.getEpisodesByIds(unread));
  };

  const readArcs = async (episodeIds: readonly string[]): Promise<void> => {
    const asked = new Map<string, EpisodeArc[]>();
    for (const id of episodeIds) {
      if (!arcsByEpisode.has(id)) asked.set(id, []);
    }
    const read = await store.listEpisodeArcsForEpisodes([...asked.keys()], {
      direction: 'both',
      limit: ARCS_PER_EPISODE,
    });
    for (const arc of read) {
      for (const id of [arc.sourceEpisodeId, arc.targetEpisodeId]) {
        // Of an episode nobody asked for, these are not all the arcs.
        asked.get(id)?.push(arc);
        if (!episodes.has(id)) linkedIds.add(id);
      }
    }
    for (const [id, arcs] of asked) arcsByEpisode.set(id, arcs);
  };

  /**
   * Whether a read for many episodes went through. The store refuses all of it
   * for one row it cannot read, but only a walk that comes to that row has to
   * stop for it. After a refusal the rest of this search therefore asks for one
   * episode at a time.
   */
  const readTogether = async (read: () => Promise<void>): Promise<boolean> => {
    if (oneByOne) return false;
    try {
      await read();
      return true;
    } catch (error) {
      oneByOne = true;
      log.warn('Reading many episodes at once failed; this search goes on one episode at a time', { error });
      return false;
    }
  };

  return {
    listEpisodes: async options => remember(await store.listEpisodes(options)),
    readAhead,
    getEpisode: async (id) => {
      if (!episodes.has(id) && !await readTogether(() => readAhead([id, ...linkedIds]))) {
        await readAhead([id]);
      }
      return episodes.get(id);
    },
    listEpisodeArcsForEpisode: async (id, page) => {
      const end = page.offset + page.limit;
      if (end > ARCS_PER_EPISODE) return await store.listEpisodeArcsForEpisode(id, page);
      if (arcsByEpisode.has(id)) {
        answers += 1;
        if (answers % ANSWERS_PER_TURN === 0) await yieldToEventLoop();
      } else if (!await readTogether(() => readArcs([id, ...episodes.keys()]))) {
        return await store.listEpisodeArcsForEpisode(id, page);
      }
      return (arcsByEpisode.get(id) ?? []).slice(page.offset, end);
    },
  };
}
