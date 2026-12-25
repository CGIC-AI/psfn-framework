import { cloneMemory } from '../../../core/turns/snapshot.js';
import type { MemoryStorePort, RecentMemoryText } from '../memory-store-port.js';
import {
  memoryMatchesScopeQuery,
  type MemoryScopeQuery,
  type PurrMemory,
  type RetrievalCandidateChannel,
} from '../types.js';
import { isInternalMemoryArtifact } from '../internal-artifacts.js';
import {
  resolveMemoryRetrievalPolicy,
  type MemoryRetrievalPolicy,
} from '../../../system/config/memory-retrieval-policy.js';
import { resolveMemoriesByIds } from './memory-batch.js';
import {
  clamp,
  tokenizeForExplicitMatch,
} from './scoring.js';

export type RetrievedMemoryCandidate = PurrMemory & {
  similarity: number;
  retrievalChannel?: RetrievalCandidateChannel;
};

const ZERO_UNIT = 0;
const ONE_UNIT = 1;
const LONG_TOKEN_CHARS = 6;
const LEXICAL_AUGMENT_BASE_SCALE = 0.6;
const LEXICAL_AUGMENT_BASE_LOW = 0.25;
const LEXICAL_AUGMENT_BASE_HIGH = 0.52;
const LEXICAL_AUGMENT_OVERLAP_STEP = 0.02;
const LEXICAL_AUGMENT_OVERLAP_CEILING = 0.12;
const LEXICAL_AUGMENT_SALIENCE_WEIGHT = 0.04;
const LEXICAL_AUGMENT_IMPORTANCE_WEIGHT = 0.03;
const LEXICAL_AUGMENT_SIMILARITY_CEILING = 0.58;
const HYBRID_RRF_CONSTANT = 60;
const HYBRID_DUAL_MATCH_LIFT_CEILING = 0.06;
const FTS_RANK_SIMILARITY_BASE = 0.42;
const FTS_RANK_SIMILARITY_SPAN = 0.16;
const FTS_CALIBRATED_SIMILARITY_CEILING = 0.60;

export function mergeScoredMemoryCandidates(
  primary: RetrievedMemoryCandidate[],
  augment: RetrievedMemoryCandidate[],
): RetrievedMemoryCandidate[] {
  if (augment.length === 0) return primary;
  const byId = new Map<string, RetrievedMemoryCandidate>();
  for (const memory of primary) {
    byId.set(memory.id, memory);
  }
  for (const memory of augment) {
    const existing = byId.get(memory.id);
    if (!existing) {
      byId.set(memory.id, memory);
    } else if (
      existing.retrievalChannel !== 'embedding'
      && memory.similarity > existing.similarity
    ) {
      byId.set(memory.id, memory);
    }
  }
  return [...byId.values()].sort((left, right) => (
    right.similarity - left.similarity
    || right.salience - left.salience
    || right.extractedAt - left.extractedAt
  ));
}

function calibrateFtsRankSimilarity(rawSimilarity: number, rankOneBased: number, pureFallback: boolean): number {
  const rankDecay = (HYBRID_RRF_CONSTANT + ONE_UNIT) / (HYBRID_RRF_CONSTANT + rankOneBased);
  const rankCalibrated = Math.min(
    FTS_CALIBRATED_SIMILARITY_CEILING,
    FTS_RANK_SIMILARITY_BASE + FTS_RANK_SIMILARITY_SPAN * rankDecay,
  );
  if (pureFallback && Number.isFinite(rawSimilarity) && rawSimilarity > rankCalibrated) {
    return clamp(rawSimilarity, ZERO_UNIT, ONE_UNIT);
  }
  return rankCalibrated;
}

/**
 * Fuses embedding candidates, Postgres full-text search (FTS) candidates, and
 * recent lexical-augment candidates on a commensurate similarity scale using
 * reciprocal-rank weighting (psfn-framework-d5e0p.19, psfn-framework-d5e0p.24).
 */
export function fuseHybridMemoryCandidates(input: {
  embedding: readonly RetrievedMemoryCandidate[];
  fts: readonly RetrievedMemoryCandidate[];
  lexicalAugment: readonly RetrievedMemoryCandidate[];
}): RetrievedMemoryCandidate[] {
  const pureFallback = input.embedding.length === 0 && input.lexicalAugment.length === 0;
  const byId = new Map<string, RetrievedMemoryCandidate>();
  const rrfById = new Map<string, number>();

  for (let index = 0; index < input.embedding.length; index += 1) {
    const memory = input.embedding[index]!;
    const tagged: RetrievedMemoryCandidate = {
      ...memory,
      retrievalChannel: memory.retrievalChannel ?? 'embedding',
    };
    const existing = byId.get(memory.id);
    if (!existing || tagged.similarity > existing.similarity) {
      byId.set(memory.id, tagged);
    }
    rrfById.set(
      memory.id,
      (rrfById.get(memory.id) ?? ZERO_UNIT) + ONE_UNIT / (HYBRID_RRF_CONSTANT + index + ONE_UNIT),
    );
  }

  for (let index = 0; index < input.fts.length; index += 1) {
    const memory = input.fts[index]!;
    const rankOneBased = index + ONE_UNIT;
    const rankDecay = (HYBRID_RRF_CONSTANT + ONE_UNIT) / (HYBRID_RRF_CONSTANT + rankOneBased);
    rrfById.set(
      memory.id,
      (rrfById.get(memory.id) ?? ZERO_UNIT) + ONE_UNIT / (HYBRID_RRF_CONSTANT + rankOneBased),
    );
    const existing = byId.get(memory.id);
    if (existing) {
      const dualLift = Math.min(
        HYBRID_DUAL_MATCH_LIFT_CEILING,
        HYBRID_DUAL_MATCH_LIFT_CEILING * rankDecay,
      );
      byId.set(memory.id, {
        ...existing,
        similarity: Math.min(ONE_UNIT, existing.similarity + dualLift),
      });
    } else {
      byId.set(memory.id, {
        ...memory,
        similarity: calibrateFtsRankSimilarity(memory.similarity, rankOneBased, pureFallback),
        retrievalChannel: 'fts',
      });
    }
  }

  for (let index = 0; index < input.lexicalAugment.length; index += 1) {
    const memory = input.lexicalAugment[index]!;
    const rankOneBased = index + ONE_UNIT;
    rrfById.set(
      memory.id,
      (rrfById.get(memory.id) ?? ZERO_UNIT) + ONE_UNIT / (HYBRID_RRF_CONSTANT + rankOneBased),
    );
    if (!byId.has(memory.id)) {
      byId.set(memory.id, {
        ...memory,
        retrievalChannel: 'lexical_augment',
      });
    }
  }

  return [...byId.values()].sort((left, right) => (
    right.similarity - left.similarity
    || (rrfById.get(right.id) ?? ZERO_UNIT) - (rrfById.get(left.id) ?? ZERO_UNIT)
    || right.salience - left.salience
    || right.extractedAt - left.extractedAt
  ));
}

/** Undefined when the memory shares too few words with the conversation. */
function recentLexicalSimilarity(
  memory: RecentMemoryText,
  contextTokens: ReadonlySet<string>,
  policy: MemoryRetrievalPolicy['lexicalAugment'],
): number | undefined {
  const memoryTokens = new Set([
    ...tokenizeForExplicitMatch(memory.text),
    ...memory.tags.flatMap(tag => tokenizeForExplicitMatch(tag)),
  ]);
  let overlap = 0;
  let longOverlap = false;
  for (const token of memoryTokens) {
    if (!contextTokens.has(token)) continue;
    overlap++;
    if (token.length >= LONG_TOKEN_CHARS) {
      longOverlap = true;
    }
  }
  if (overlap < policy.minOverlap || !longOverlap) return undefined;

  const calibratedBase = clamp(
    policy.baseSimilarity * LEXICAL_AUGMENT_BASE_SCALE,
    LEXICAL_AUGMENT_BASE_LOW,
    LEXICAL_AUGMENT_BASE_HIGH,
  );
  const overlapWeight = Math.min(LEXICAL_AUGMENT_OVERLAP_CEILING, overlap * LEXICAL_AUGMENT_OVERLAP_STEP);
  const salienceWeight = clamp(memory.salience, ZERO_UNIT, ONE_UNIT) * LEXICAL_AUGMENT_SALIENCE_WEIGHT;
  const importanceWeight = clamp(memory.importance, ZERO_UNIT, ONE_UNIT) * LEXICAL_AUGMENT_IMPORTANCE_WEIGHT;
  return Math.min(
    LEXICAL_AUGMENT_SIMILARITY_CEILING,
    calibratedBase + overlapWeight + salienceWeight + importanceWeight,
  );
}

interface RecentLexicalMatch {
  id: string;
  similarity: number;
  extractedAt: number;
}

/** The recent memories that share words with the conversation, best first. Only their compared part is read. */
export async function matchRecentMemoriesByWords(input: {
  memoryStore: MemoryStorePort;
  contextText: string;
  scopeQuery: MemoryScopeQuery | undefined;
  memoryRetrievalPolicy?: MemoryRetrievalPolicy;
}): Promise<RecentLexicalMatch[]> {
  const contextTokens = new Set(tokenizeForExplicitMatch(input.contextText));
  if (contextTokens.size === 0) return [];
  const policy = resolveMemoryRetrievalPolicy(input.memoryRetrievalPolicy).lexicalAugment;

  const matches: RecentLexicalMatch[] = [];
  for (const memory of await input.memoryStore.listRecentMemoryTexts(policy.maxScan)) {
    if (isInternalMemoryArtifact(memory)) continue;
    if (input.scopeQuery?.mode === 'only' && !memoryMatchesScopeQuery(memory, input.scopeQuery)) {
      continue;
    }
    const similarity = recentLexicalSimilarity(memory, contextTokens, policy);
    if (similarity !== undefined) {
      matches.push({ id: memory.id, similarity, extractedAt: memory.extractedAt });
    }
  }
  return matches.sort((left, right) => (
    right.similarity - left.similarity
    || right.extractedAt - left.extractedAt
  ));
}

/** Loads the best matches that the other searches have not found. One that is gone by now is not replaced. */
export async function loadRecentLexicalMatches(input: {
  memoryStore: MemoryStorePort;
  matches: readonly RecentLexicalMatch[];
  existingIds: ReadonlySet<string>;
  memoryRetrievalPolicy?: MemoryRetrievalPolicy;
}): Promise<RetrievedMemoryCandidate[]> {
  const similarityById = new Map(input.matches
    .filter(match => !input.existingIds.has(match.id))
    .slice(0, resolveMemoryRetrievalPolicy(input.memoryRetrievalPolicy).lexicalAugment.selectedLimit)
    .map(match => [match.id, match.similarity]));
  const chosen = await resolveMemoriesByIds(input.memoryStore, [...similarityById.keys()]);
  return chosen.map(memory => ({
    ...cloneMemory(memory),
    similarity: similarityById.get(memory.id)!,
    retrievalChannel: 'lexical_augment',
  }));
}

/** Both steps at once, where the memories found by the other searches are known already. */
export async function collectRecentLexicalMemoryCandidates(input: {
  memoryStore: MemoryStorePort;
  contextText: string;
  existingIds: ReadonlySet<string>;
  scopeQuery: MemoryScopeQuery | undefined;
  memoryRetrievalPolicy?: MemoryRetrievalPolicy;
}): Promise<RetrievedMemoryCandidate[]> {
  return await loadRecentLexicalMatches({ ...input, matches: await matchRecentMemoriesByWords(input) });
}
