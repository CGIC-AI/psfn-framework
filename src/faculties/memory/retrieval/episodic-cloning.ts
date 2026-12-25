import type { Episode, EpisodeArc } from '../../../shared/contracts/episodic-memory.js';
import { isCompanionDmChannel } from '../../../shared/contracts/companion-channels.js';
import type { EpisodicRetrievalChain, RecalledEpisode } from './episodic-types.js';

export function cloneEpisode(episode: Episode): Episode {
  return {
    ...episode,
    participantContactIds: [...episode.participantContactIds],
    salience: { ...episode.salience },
    affect: { ...episode.affect, labels: [...episode.affect.labels] },
    ...(episode.machineSignals
      ? {
        machineSignals: {
          ...episode.machineSignals,
          topicTags: [...episode.machineSignals.topicTags],
          ...(episode.machineSignals.vad ? { vad: { ...episode.machineSignals.vad } } : {}),
        },
      }
      : {}),
    themes: [...episode.themes],
    spanRefs: episode.spanRefs.map(ref => ({ ...ref })),
    artifactRefs: episode.artifactRefs.map(ref => ({ ...ref })),
    provenanceRefs: episode.provenanceRefs.map(ref => ({ ...ref })),
  };
}

/**
 * An episode as the audience's conversation may read it. The dream pass writes
 * her meaning with the whole day in view, private human talks included, so a
 * companion DM reads none, not even for its own episodes (psfn-framework-2dkv1).
 * Apply this before scoring: a word of the meaning must not match or rank.
 */
export function episodeForAudience(
  episode: Episode,
  audienceChannelId: string | undefined,
): RecalledEpisode {
  if (!episode.meaning || !isCompanionDmChannel(audienceChannelId)) return episode;
  const { meaning: _withheld, ...rest } = episode;
  return { ...rest, meaningWithheld: true };
}

/** Whether she has yet to review the episode, as opposed to her meaning being withheld. */
export function isEpisodeUnreviewed(episode: RecalledEpisode): boolean {
  return !episode.meaning && !episode.meaningWithheld;
}

export function cloneEpisodeArc(arc: EpisodeArc): EpisodeArc {
  return {
    ...arc,
    themes: [...arc.themes],
    spanRefs: arc.spanRefs.map(ref => ({ ...ref })),
    artifactRefs: arc.artifactRefs.map(ref => ({ ...ref })),
    provenanceRefs: arc.provenanceRefs.map(ref => ({ ...ref })),
  };
}

export function cloneEpisodicRetrievalChain(
  chain: EpisodicRetrievalChain,
): EpisodicRetrievalChain {
  return {
    rootEpisodeId: chain.rootEpisodeId,
    episodes: chain.episodes.map(cloneEpisode),
    arcs: chain.arcs.map(cloneEpisodeArc),
    score: chain.score,
    matchedTerms: [...chain.matchedTerms],
  };
}
