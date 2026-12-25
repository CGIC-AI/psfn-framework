import { createHash } from 'node:crypto';

import type { MemorySubjectClassification } from '../../../shared/contracts/memory-subject.js';
import type { MemoryStorePort } from '../memory-store-port.js';
import { createMemorySubjectEvidenceDigest } from '../subject-classification.js';
import type { PurrMemory } from '../types.js';
import type { SourceRevalidationOutcome } from './lifecycle.js';
import type { BiographicalClaimSource } from './types.js';

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => (
    `${JSON.stringify(key)}:${stableStringify(record[key])}`
  )).join(',')}}`;
}

function digest(value: unknown): string {
  return createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
}

function memoryIdFromRef(ref: string): string | undefined {
  if (!ref.startsWith('memory:')) return undefined;
  const id = ref.slice('memory:'.length).trim();
  return id || undefined;
}

interface LiveBiographicalMemory {
  readonly memory: PurrMemory;
  readonly classification: MemorySubjectClassification;
  readonly source: BiographicalClaimSource;
}

/** Build one exact source snapshot from the current canonical memory row. */
function sourceSnapshot(
  memory: PurrMemory,
  classification: MemorySubjectClassification,
): BiographicalClaimSource {
  return {
    ref: `memory:${memory.id}`,
    revision: String(classification.memoryRevision),
    evidenceDigest: createMemorySubjectEvidenceDigest(memory),
    sensitivityAtProjection: memory.sensitivity,
    subjectEvidenceDigest: classification.evidenceDigest,
    consentFingerprint: digest(memory.consentFlags ?? {}),
    // Candidate admission (o61vb.11) needs the exact owner-policy inputs on the
    // snapshot. Neither field participates in the source-set digest, so adding
    // them keeps stored claims and the read-time revalidator digest-identical.
    sourceType: memory.type,
    // `readLiveBiographicalMemories` leaves out every non-active lifecycle: a
    // deleted, superseded, recall-revoked, or non-current-classification memory
    // never reaches here, so a resolved snapshot is by construction `active`.
    lifecycleStateAtProjection: 'active',
    ...(memory.provenance?.channelId
      ? { sourceChannelId: memory.provenance.channelId }
      : {}),
  };
}

/**
 * Those of these memories that may back a claim right now, by id, each with the
 * source snapshot of its current row. Any other id is absent.
 */
export async function readLiveBiographicalMemories(
  memoryStore: MemoryStorePort,
  memoryIds: readonly string[],
): Promise<Map<string, LiveBiographicalMemory>> {
  // This read waits for pending memory writes, so the rows read after it are at
  // least as new as the classifications they are held against.
  const classifications = await memoryStore.getMemorySubjectClassifications(memoryIds);
  const live = new Map<string, LiveBiographicalMemory>();
  for (const memory of await memoryStore.getByIds([...classifications.keys()])) {
    const classification = classifications.get(memory.id);
    if (
      memory.deletedAt !== undefined
      || memory.supersededBy !== undefined
      || memory.consentFlags?.allowRecall === false
      || classification?.status !== 'current'
    ) {
      continue;
    }
    live.set(memory.id, {
      memory,
      classification,
      source: sourceSnapshot(memory, classification),
    });
  }
  return live;
}

/**
 * Production read-time revalidator for memory-backed claims. Unknown source
 * families fail closed; no legacy summary or cached effective sensitivity is
 * consulted.
 */
export class MemoryBackedBiographicalSourceRevalidator {
  constructor(private readonly memoryStore: MemoryStorePort) {}

  async revalidate(
    sourceSets: readonly (readonly BiographicalClaimSource[])[],
    _now: Date,
  ): Promise<SourceRevalidationOutcome[]> {
    const live = await readLiveBiographicalMemories(
      this.memoryStore,
      sourceSets.flat().flatMap(stored => memoryIdFromRef(stored.ref) ?? []),
    );
    return sourceSets.map((sources): SourceRevalidationOutcome => {
      const currentSources: BiographicalClaimSource[] = [];
      for (const stored of sources) {
        const memoryId = memoryIdFromRef(stored.ref);
        const current = memoryId === undefined ? undefined : live.get(memoryId);
        if (!current) return { status: 'invalid', reason: 'missing', sourceRef: stored.ref };
        currentSources.push(current.source);
      }
      return { status: 'valid', currentSources };
    });
  }
}
