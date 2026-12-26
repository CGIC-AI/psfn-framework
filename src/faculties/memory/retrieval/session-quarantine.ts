import type { PurrMemory } from '../types.js';
import type { Episode, EpisodeArc } from '../../../shared/contracts/episodic-memory.js';
import {
  createEmptyMemoryWithheldSummary,
  incrementMemoryWithheldReason,
  incrementMemoryWithheldRelevanceBand,
  resolveMemoryWithheldRelevanceBand,
  type MemoryWithheldSummary,
} from '../withheld-summary.js';
import { cloneEpisodicRetrievalChain } from './episodic-cloning.js';
import type { EpisodicQuarantineWithheld, EpisodicRetrievalChain } from './episodic-types.js';

export interface MemorySessionQuarantineFilter {
  isSessionRetiredOrQuarantined(logicalSessionId: string): boolean;
  getRetiredLogicalSessionIds?(): ReadonlySet<string>;
}

/**
 * One look at the retired conversations, for one phase of a search. The live filter reads the route file again for
 * every single question, thousands of times per search. Every phase takes a look of its own, so that a conversation
 * withdrawn meanwhile is still withheld. A filter that cannot list its conversations keeps being asked.
 */
export function snapshotSessionQuarantineFilter(
  filter: MemorySessionQuarantineFilter | null,
): MemorySessionQuarantineFilter | null {
  if (!filter?.getRetiredLogicalSessionIds) return filter;
  const retiredIds: ReadonlySet<string> = new Set(filter.getRetiredLogicalSessionIds());
  return {
    isSessionRetiredOrQuarantined: logicalSessionId => retiredIds.has(logicalSessionId.trim()),
    getRetiredLogicalSessionIds: () => retiredIds,
  };
}

export type MemoryQuarantineCandidate =
  Pick<PurrMemory, 'id' | 'sourceRef' | 'provenance' | 'provenanceRefs'>
  & { similarity?: number };

function isRetiredSessionId(
  filter: MemorySessionQuarantineFilter | null,
  logicalSessionId: string | undefined,
): boolean {
  const normalized = logicalSessionId?.trim();
  if (!normalized || !filter) return false;
  return filter.isSessionRetiredOrQuarantined(normalized);
}

export function isMemoryQuarantined(
  filter: MemorySessionQuarantineFilter | null,
  memory: MemoryQuarantineCandidate,
): boolean {
  if (!filter) return false;
  if (isRetiredSessionId(filter, memory.provenance?.sessionId)) return true;
  if (referenceTargetsRetiredSession(filter, memory.sourceRef)) return true;
  return (memory.provenanceRefs ?? []).some(ref => referenceTargetsRetiredSession(filter, ref));
}

export function summarizeQuarantinedMemories<T extends MemoryQuarantineCandidate>(
  filter: MemorySessionQuarantineFilter | null,
  memories: readonly T[],
): { summary?: MemoryWithheldSummary; withheldIds: string[] } {
  const summary = createEmptyMemoryWithheldSummary();
  const withheldIds = new Set<string>();
  const seenIds = new Set<string>();
  for (const memory of memories) {
    if (seenIds.has(memory.id)) continue;
    seenIds.add(memory.id);
    if (!isMemoryQuarantined(filter, memory)) continue;
    incrementMemoryWithheldReason(summary, 'session_quarantine.blocked');
    incrementMemoryWithheldRelevanceBand(
      summary,
      resolveMemoryWithheldRelevanceBand(memory.similarity),
    );
    withheldIds.add(memory.id);
  }
  return {
    ...(summary.totalCount > 0 ? { summary } : {}),
    withheldIds: [...withheldIds],
  };
}

export function filterQuarantinedMemories<T extends MemoryQuarantineCandidate>(
  filter: MemorySessionQuarantineFilter | null,
  memories: readonly T[],
): { memories: T[]; summary?: MemoryWithheldSummary; withheldIds: string[] } {
  if (!filter || memories.length === 0) {
    return { memories: [...memories], withheldIds: [] };
  }
  const summary = createEmptyMemoryWithheldSummary();
  const withheldIds = new Set<string>();
  const filtered: T[] = [];
  const seenIds = new Set<string>();
  for (const memory of memories) {
    if (isMemoryQuarantined(filter, memory)) {
      if (!seenIds.has(memory.id)) {
        seenIds.add(memory.id);
        incrementMemoryWithheldReason(summary, 'session_quarantine.blocked');
        incrementMemoryWithheldRelevanceBand(
          summary,
          resolveMemoryWithheldRelevanceBand(memory.similarity),
        );
        withheldIds.add(memory.id);
      }
      continue;
    }
    filtered.push(memory);
  }
  return {
    memories: filtered,
    ...(summary.totalCount > 0 ? { summary } : {}),
    withheldIds: [...withheldIds],
  };
}

/**
 * Counts the episodes a quarantine removed during episodic recall as
 * `session_quarantine.blocked` withheld material (psfn-framework-ik47b.4).
 * Arcs are relationships, not recallable memories, so only episodes count.
 */
export function createEpisodicQuarantineWithheldCollector(): {
  record(withheld: EpisodicQuarantineWithheld): void;
  summary(): MemoryWithheldSummary | undefined;
} {
  const episodeIds = new Set<string>();
  return {
    record(withheld) {
      if (withheld.kind === 'episode') episodeIds.add(withheld.id);
    },
    summary() {
      if (episodeIds.size === 0) return undefined;
      const summary = createEmptyMemoryWithheldSummary();
      for (let index = 0; index < episodeIds.size; index += 1) {
        incrementMemoryWithheldReason(summary, 'session_quarantine.blocked');
      }
      return summary;
    },
  };
}

export function filterQuarantinedEpisodicChains(
  filter: MemorySessionQuarantineFilter | null,
  chains: readonly EpisodicRetrievalChain[],
): EpisodicRetrievalChain[] {
  if (!filter || chains.length === 0) {
    return chains.map(cloneEpisodicRetrievalChain);
  }
  return chains
    .filter(chain => !isEpisodicChainQuarantined(filter, chain))
    .map(cloneEpisodicRetrievalChain);
}

export function isEpisodeQuarantined(
  filter: MemorySessionQuarantineFilter | null,
  episode: Episode,
): boolean {
  if (!filter) return false;
  if (episode.spanRefs.some(ref => isRetiredSessionId(filter, ref.sessionId))) return true;
  return episode.provenanceRefs.some(ref => (
    ref.kind === 'session' && isRetiredSessionId(filter, ref.refId)
  ));
}

export function isEpisodeArcQuarantined(
  filter: MemorySessionQuarantineFilter | null,
  arc: EpisodeArc,
): boolean {
  if (!filter) return false;
  if (arc.spanRefs.some(ref => isRetiredSessionId(filter, ref.sessionId))) return true;
  return arc.provenanceRefs.some(ref => (
    ref.kind === 'session' && isRetiredSessionId(filter, ref.refId)
  ));
}

function getRetiredLogicalSessionIds(
  filter: MemorySessionQuarantineFilter | null,
): ReadonlySet<string> {
  return filter?.getRetiredLogicalSessionIds?.() ?? new Set<string>();
}

function referenceTargetsRetiredSession(
  filter: MemorySessionQuarantineFilter | null,
  reference: string | undefined,
): boolean {
  const normalized = reference?.trim();
  if (!normalized || !filter) return false;
  if (isRetiredSessionId(filter, normalized)) return true;
  for (const retiredId of getRetiredLogicalSessionIds(filter)) {
    const sessionId = retiredId.trim();
    if (!sessionId) continue;
    if (normalized === `session:${sessionId}`) return true;
    if (hasDelimitedSessionReference(normalized, sessionId)) return true;
  }
  return false;
}

function hasDelimitedSessionReference(reference: string, sessionId: string): boolean {
  const marker = `session:${sessionId}`;
  const index = reference.indexOf(marker);
  if (index < 0) return false;
  const before = index === 0 ? '' : reference[index - 1];
  const after = reference[index + marker.length] ?? '';
  const beforeDelimited = index === 0 || before === '|' || before === ',' || before === ' ' || before === '#';
  const afterDelimited = after === '' || after === '|' || after === ',' || after === ' ' || after === '#';
  return beforeDelimited && afterDelimited;
}

function isEpisodicChainQuarantined(
  filter: MemorySessionQuarantineFilter | null,
  chain: EpisodicRetrievalChain,
): boolean {
  for (const episode of chain.episodes) {
    if (isEpisodeQuarantined(filter, episode)) return true;
  }
  for (const arc of chain.arcs) {
    if (isEpisodeArcQuarantined(filter, arc)) return true;
  }
  return false;
}
