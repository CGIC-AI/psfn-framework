import {
  cloneEpisodicRetrievalChain,
  retrieveEpisodicChains,
  type EpisodicRetrievalChain,
  type EpisodicRetrievalInput,
  type EpisodicRetrievalStore,
} from './episodic.js';
import {
  filterQuarantinedEpisodicChains,
  type MemorySessionQuarantineFilter,
} from './session-quarantine.js';

export async function resolveEpisodicChains(input: {
  episodicStore: EpisodicRetrievalStore | null;
  sessionQuarantineFilter: MemorySessionQuarantineFilter | null;
  request: Omit<EpisodicRetrievalInput, 'sessionQuarantineFilter'>;
  wrapError(error: unknown): Error;
}): Promise<EpisodicRetrievalChain[]> {
  if (!input.episodicStore) {
    return [];
  }

  try {
    return filterQuarantinedEpisodicChains(
      input.sessionQuarantineFilter,
      (await retrieveEpisodicChains(input.episodicStore, {
        ...input.request,
        sessionQuarantineFilter: input.sessionQuarantineFilter,
      })).map(cloneEpisodicRetrievalChain),
    );
  } catch (error) {
    throw input.wrapError(error);
  }
}
