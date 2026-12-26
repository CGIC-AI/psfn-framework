import type {
  Episode,
  EpisodeArc,
} from '../../../shared/contracts/episodic-memory.js';
import type { EpisodicStorePort, EpisodicStoreResult } from '../episodic/store-port.js';

/**
 * An episode as one audience reads it. The marker says her meaning was taken
 * out; the episode contract refuses it, so such a copy can never be stored.
 */
export type RecalledEpisode = Episode & { meaningWithheld?: true };

export type EpisodicRetrievalStore = Pick<
  EpisodicStorePort,
  'listEpisodes' | 'searchByTime' | 'getEpisode' | 'listEpisodeArcsForEpisode'
>;

/** All that ranking the roots and walking their chains asks of a store. */
export interface EpisodicChainStore extends Pick<EpisodicStorePort, 'listEpisodes'> {
  getEpisode(id: string): EpisodicStoreResult<Episode | undefined>;
  /** The arcs on both sides of one episode, newest first. */
  listEpisodeArcsForEpisode(
    episodeId: string,
    page: { direction: 'both'; limit: number; offset: number },
  ): EpisodicStoreResult<EpisodeArc[]>;
}

export interface EpisodicRetrievalChain {
  rootEpisodeId: string;
  episodes: Episode[];
  arcs: EpisodeArc[];
  score: number;
  matchedTerms: string[];
}

/**
 * One episode or arc a retired-session quarantine withheld from a result.
 * Carries the id and kind only so telemetry can count withheld material
 * without its contents (psfn-framework-ik47b.4).
 */
export interface EpisodicQuarantineWithheld {
  kind: 'episode' | 'arc';
  id: string;
}

export interface EpisodicLexicalSearchResult {
  episode: Episode;
  chain: EpisodicRetrievalChain;
  lexicalScore: number;
  matchedTerms: string[];
  retrievalMode: 'lexical';
}
