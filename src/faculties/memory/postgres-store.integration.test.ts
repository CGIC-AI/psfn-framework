import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createPostgresPool, ensurePostgresSchema } from '../../persistence/postgres.js';
import {
  POSTGRES_CONTACT_MIGRATIONS,
  POSTGRES_MEMORY_MIGRATIONS,
} from '../../persistence/postgres/migrations.js';
import {
  DEFAULT_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { createPostgresMemoryStoreFromPool } from './postgres-store.js';
import {
  embeddingAnnOrderExpression,
  l2EmbeddingAnnIndexName,
} from './postgres-store/embedding-index.js';
import { MEMORY_SUBJECT_METADATA_SELECT_COLUMNS } from './postgres-store/subject-queries.js';
import { buildMemorySubjectAuthorizationPredicate } from './postgres-store/subject-policy.js';
import type { PurrMemory } from './types.js';
import type { MemoryAdminListOptions } from './memory-store-port.js';
import { MEMORY_SUBJECT_CLASSIFIER_VERSION } from '../../shared/contracts/memory-subject.js';
import type { MemorySubjectQueryAuthorization } from '../../shared/contracts/memory-subject.js';
import { createPostgresContactStore } from '../../core/contacts/postgres-adapter.js';
import { persistMemorySubjectProjection } from './postgres-store/subject-projection.js';
import {
  createSubjectAuthorizedMemoryStore,
  getSubjectAuthorizedAdminMemoryStats,
  memorySubjectAccessContextFromCorrelation,
} from './subject-authorized-store.js';
import {
  getRequestContext,
  runWithRequestContext,
} from '../../primitives/llm/request-context.js';
import { isInternalMemoryArtifact } from './internal-artifacts.js';
import {
  subjectAdminFilter,
  subjectAdminPrivacySummary,
  subjectAdminStats,
} from '../../test-support/in-memory-memory-subjects.js';
import { MemoryWriter } from './writer.js';
import { evaluateMemoryPolicy } from '../../system/trust/policy.js';
import { PostgresCustodyChainReader } from '../../persistence/postgres/custody-chain-reader.js';
import type { EmbeddingProviderPort } from '../../shared/contracts/embedding-provider.js';
import { MemoryRetriever } from './retrieval.js';
import { describeMemorySubjectMutationContract } from '../../test-support/memory-subject-mutation-contract.js';
import {
  createPostgresEpisodicStoreFromPool,
} from './episodic/index.js';
import {
  createSubjectAuthorizedEpisodicStore,
} from './episodic/subject-authorized-store.js';
import {
  reattributePostgresMemorySubjects,
} from '../../persistence/repair/memory-subject-reattribution.js';

const INTEGRATION_TIMEOUT_MS = 120_000;
const DEFAULT_EMBEDDING = new Float32Array([0.9, 0.1, 0.1, 0.1]);
const CONSENT_TURN_ID = '01936f2c-4a1b-7c3d-8e5f-0a1b2c3d4e5f';

let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness();
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  if (harness) {
    await harness.stop();
  }
}, INTEGRATION_TIMEOUT_MS);

function makeMemory(overrides: Partial<PurrMemory> = {}): PurrMemory {
  return {
    id: overrides.id ?? 'memory-test-id',
    text: overrides.text ?? 'Postgres integration memory',
    type: overrides.type ?? 'semantic',
    importance: overrides.importance ?? 0.6,
    confidence: overrides.confidence ?? 0.9,
    emotionalValence: overrides.emotionalValence ?? 0.1,
    salience: overrides.salience ?? 0.3,
    sourceRef: overrides.sourceRef ?? 'api:test:postgres',
    extractedAt: overrides.extractedAt ?? 1_700_000_000_000,
    lastAccessed: overrides.lastAccessed ?? 1_700_000_000_000,
    accessCount: overrides.accessCount ?? 0,
    tags: overrides.tags ?? ['postgres', 'integration'],
    sensitivity: overrides.sensitivity ?? 'low',
    consentFlags: overrides.consentFlags ?? {},
    ...(overrides.formationVAD ? { formationVAD: overrides.formationVAD } : {}),
    ...(overrides.sourceType ? { sourceType: overrides.sourceType } : {}),
    ...(overrides.provenance ? { provenance: overrides.provenance } : {}),
    ...(overrides.scopeRef ? { scopeRef: overrides.scopeRef } : {}),
    ...(overrides.scopeTags ? { scopeTags: overrides.scopeTags } : {}),
    ...(overrides.provenanceRefs ? { provenanceRefs: overrides.provenanceRefs } : {}),
    ...(overrides.retentionClass ? { retentionClass: overrides.retentionClass } : {}),
    ...(overrides.supersededBy ? { supersededBy: overrides.supersededBy } : {}),
    ...(overrides.contactId ? { contactId: overrides.contactId } : {}),
    ...(overrides.deletedAt !== undefined ? { deletedAt: overrides.deletedAt } : {}),
    ...(overrides.deletedBy ? { deletedBy: overrides.deletedBy } : {}),
    ...(overrides.deleteReason ? { deleteReason: overrides.deleteReason } : {}),
  };
}

function encodeJsonValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value);
}

function subjectAuthorization(
  viewerContactId: string,
  action: MemorySubjectQueryAuthorization['action'],
  overrides: Partial<MemorySubjectQueryAuthorization> = {},
): MemorySubjectQueryAuthorization {
  return {
    action,
    viewerContactIds: [viewerContactId],
    allowedSubjectClasses: ['single_contact'],
    allowedViewerRelations: ['self'],
    classifierVersion: MEMORY_SUBJECT_CLASSIFIER_VERSION,
    grantBindings: [],
    ...overrides,
  };
}

async function withMemoryDatabase<T>(handler: (pool: Pool) => Promise<T>): Promise<T> {
  if (!harness) {
    throw new Error('Postgres integration harness is not available');
  }
  const database = await harness.createDatabase();
  const pool = createPostgresPool(database.databaseUrl, {
    applicationName: 'psfn-memory-integration',
    allowExitOnIdle: true,
    max: 4,
  });
  try {
    return await handler(pool);
  } finally {
    await pool.end();
  }
}

async function seedMemoryRow(pool: Pool, memory: PurrMemory, embedding: readonly number[]): Promise<void> {
  await pool.query(`
    INSERT INTO l2_memories (
      id, text, type, importance, confidence, emotional_valence, formation_vad, salience,
      salience_decay_anchor_at, source_ref, extracted_at, last_accessed, access_count, superseded_by, tags,
      scope_ref_kind, scope_ref_id, scope_ref_label, scope_tags, provenance_refs,
      retention_class, sensitivity, consent_flags, contact_id, deleted_at, deleted_by,
      delete_reason, embedding
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28::vector
    )
  `, [
    memory.id,
    memory.text,
    memory.type,
    memory.importance,
    memory.confidence,
    memory.emotionalValence,
    encodeJsonValue(memory.formationVAD),
    memory.salience,
    memory.salienceDecayAnchorAt ?? memory.lastAccessed,
    memory.sourceRef,
    memory.extractedAt,
    memory.lastAccessed,
    memory.accessCount,
    memory.supersededBy ?? null,
    encodeJsonValue(memory.tags),
    memory.scopeRef?.kind ?? null,
    memory.scopeRef?.id ?? null,
    memory.scopeRef?.label ?? null,
    encodeJsonValue(memory.scopeTags ?? []),
    encodeJsonValue(memory.provenanceRefs ?? []),
    memory.retentionClass ?? null,
    memory.sensitivity,
    encodeJsonValue(memory.consentFlags ?? {}),
    memory.contactId ?? null,
    memory.deletedAt ?? null,
    memory.deletedBy ?? null,
    memory.deleteReason ?? null,
    `[${embedding.join(',')}]`,
  ]);
}

describeMemorySubjectMutationContract(
  'PostgreSQL',
  async run => await withMemoryDatabase(async pool => (
    await run(await createPostgresMemoryStoreFromPool(pool, 4))
  )),
  INTEGRATION_TIMEOUT_MS,
);

describe('postgres subject-authorized tool writer background mutations', () => {
  it('records the supersedes link and the post-write maintenance review end to end', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const embeddings: EmbeddingProviderPort = {
        dims: 4,
        embed: async () => DEFAULT_EMBEDDING,
        embedBatch: async texts => texts.map(() => DEFAULT_EMBEDDING),
      };
      // The production tool writer: the subject-authorized proxy resolved from
      // the live request context (src/app/agent/main.ts toolMemoryStore).
      const toolStore = createSubjectAuthorizedMemoryStore(
        store,
        () => memorySubjectAccessContextFromCorrelation(getRequestContext()),
      );
      const maintenanceErrors: unknown[] = [];
      const writer = new MemoryWriter(toolStore, embeddings, {
        onMaintenanceError: error => maintenanceErrors.push(error),
      });
      const context = {
        channelId: 'discord:dm:contact-a',
        requesterProvenance: 'human' as const,
        viewerMemorySubjectContactId: 'contact-a',
      };

      const { oldWrite, newWrite } = await runWithRequestContext(context, async () => {
        const oldWrite = await writer.write({
          text: 'Current workspace is /home/user/old.',
          type: 'semantic',
          confidence: 0.3,
          tags: ['current_state', 'workspace'],
        });
        const newWrite = await writer.write({
          text: 'Current workspace is /home/user/new.',
          type: 'semantic',
          confidence: 0.45,
          tags: ['current_state', 'workspace'],
        });
        return { oldWrite, newWrite };
      });
      // Maintenance reviews are queued on a timer that keeps the request context.
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(newWrite.action).toBe('superseded');
      expect((await store.getById(oldWrite.memory.id))?.supersededBy).toBe(newWrite.memory.id);
      expect(await store.getEvolutionLinksForSourceMemory(newWrite.memory.id)).toEqual([
        expect.objectContaining({
          targetMemoryId: oldWrite.memory.id,
          relation: 'supersedes',
          reason: 'memory_writer:current_state_replacement',
        }),
      ]);
      expect(maintenanceErrors).toEqual([]);
      const reviews = await store.listMemoryMaintenanceReviews();
      // Low-confidence writes queue provenance reviews for both memories — the
      // old one's may land after the new write superseded it.
      expect(reviews.map(review => review.subjectMemoryId)).toEqual(
        expect.arrayContaining([oldWrite.memory.id, newWrite.memory.id]),
      );

      // The guard still refuses the same mutations without a trusted subject.
      await expect(toolStore.recordEvolutionLink({
        sourceMemoryId: newWrite.memory.id,
        targetMemoryId: oldWrite.memory.id,
        relation: 'supersedes',
        confidence: 0.9,
        reason: 'untrusted',
        sourceRef: 'test',
        sourceType: 'conversation',
        provenanceRefs: [],
      })).rejects.toThrow('Memory access requires a trusted memory subject');
    });
  }, INTEGRATION_TIMEOUT_MS);
});

describe('postgres companion-internal memory writes (h4bq1)', () => {
  it('lets a companion-internal system turn write through the tool writer as companion_private', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const embeddings: EmbeddingProviderPort = {
        dims: 4,
        embed: async () => DEFAULT_EMBEDDING,
        embedBatch: async texts => texts.map(() => DEFAULT_EMBEDDING),
      };
      const toolStore = createSubjectAuthorizedMemoryStore(
        store,
        () => memorySubjectAccessContextFromCorrelation(getRequestContext()),
      );
      const writer = new MemoryWriter(toolStore, embeddings);

      const result = await runWithRequestContext({
        channelId: 'internal:free-time:workspace',
        requesterProvenance: 'system',
      }, async () => await writer.write({
        text: 'Free-time workspace note: the sketch folder is tidy now.',
        type: 'semantic',
        confidence: 0.8,
      }));

      const stored = await store.getById(result.memory.id);
      expect(stored?.provenance?.subjectContactId).toBeUndefined();
      expect(stored?.provenance?.subjectScope).toBe('companion_internal');
      expect(await store.getMemorySubjectClassification(result.memory.id)).toMatchObject({
        subjectClass: 'companion_private',
        status: 'current',
        subjectContactIds: [],
      });
      const internalView = await runWithRequestContext({
        channelId: 'internal:free-time:workspace',
        requesterProvenance: 'system',
      }, async () => await toolStore.getById(result.memory.id));
      expect(internalView?.id).toBe(result.memory.id);
      const contactView = await runWithRequestContext({
        channelId: 'discord:dm:contact-a',
        requesterProvenance: 'human',
        viewerMemorySubjectContactId: 'contact-a',
      }, async () => await toolStore.getById(result.memory.id));
      expect(contactView).toBeUndefined();
      await expect(writer.write({
        text: 'An untrusted caller tries to write.',
        type: 'semantic',
        confidence: 0.8,
      })).rejects.toThrow('Memory access requires a trusted memory subject');
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('repairs memories already stamped with the companion:internal pseudo contact', async () => {
    await withMemoryDatabase(async (pool) => {
      const first = await createPostgresMemoryStoreFromPool(pool, 4);
      await first.insertMemory(makeMemory({
        id: 'legacy-internal-note',
        text: 'Legacy free-time note written before h4bq1.',
        provenance: { subjectContactId: 'companion:internal', channelId: 'internal:free-time:workspace' },
      }), DEFAULT_EMBEDDING);
      await first.insertMemory(makeMemory({
        id: 'contact-note',
        text: 'A real contact memory stays untouched.',
        provenance: { subjectContactId: 'contact-a' },
      }), DEFAULT_EMBEDDING);
      const before = await first.getMemorySubjectClassification('legacy-internal-note');
      expect(before?.subjectClass).not.toBe('companion_private');
      const contactBefore = await first.getMemorySubjectClassification('contact-note');

      // Next startup: migrations repair the row, the reopened classifier
      // checkpoint reclassifies it before the store is returned.
      const restarted = await createPostgresMemoryStoreFromPool(pool, 4);
      const repaired = await restarted.getById('legacy-internal-note');
      expect(repaired?.provenance?.subjectContactId).toBeUndefined();
      expect(repaired?.provenance?.subjectScope).toBe('companion_internal');
      expect(repaired?.provenance?.channelId).toBe('internal:free-time:workspace');
      expect(await restarted.getMemorySubjectClassification('legacy-internal-note')).toMatchObject({
        subjectClass: 'companion_private',
        status: 'current',
        subjectContactIds: [],
      });
      const contactAfter = await restarted.getMemorySubjectClassification('contact-note');
      expect(contactAfter).toMatchObject({
        subjectClass: contactBefore?.subjectClass,
        memoryRevision: contactBefore?.memoryRevision,
        status: 'current',
      });

      // Idempotent: a further startup changes nothing.
      const third = await createPostgresMemoryStoreFromPool(pool, 4);
      expect((await third.getMemorySubjectClassification('legacy-internal-note'))?.memoryRevision)
        .toBe((await restarted.getMemorySubjectClassification('legacy-internal-note'))?.memoryRevision);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('backfills pre-provenance scratchpad rows as unknown and round-trips recorded provenance (yy0r2)', async () => {
    await withMemoryDatabase(async (pool) => {
      const first = await createPostgresMemoryStoreFromPool(pool, 4);
      await first.addScratchpadEntry('conversation note', {
        id: 'sp-conversation', provenance: { scope: 'conversation', channelId: 'api:room-a' },
      });
      await first.addScratchpadEntry('global note', { id: 'sp-global', provenance: { scope: 'companion_global' } });
      // A row as written before the provenance columns existed.
      await pool.query('ALTER TABLE scratchpad_entries DROP CONSTRAINT scratchpad_entries_source_check');
      await pool.query('ALTER TABLE scratchpad_entries ALTER COLUMN source_scope DROP NOT NULL');
      await pool.query(
        'INSERT INTO scratchpad_entries (id, content, created_at, updated_at, source_scope, source_channel_id) VALUES ($1,$2,$3,$3,NULL,NULL)',
        ['sp-legacy', 'legacy note', Date.now()],
      );

      const restarted = await createPostgresMemoryStoreFromPool(pool, 4);
      const byId = new Map(restarted.listScratchpadEntries(64).map(entry => [entry.id, entry.provenance]));
      expect(byId.get('sp-conversation')).toEqual({ scope: 'conversation', channelId: 'api:room-a' });
      expect(byId.get('sp-global')).toEqual({ scope: 'companion_global' });
      expect(byId.get('sp-legacy')).toEqual({ scope: 'unknown' });

      await expect(pool.query(
        "INSERT INTO scratchpad_entries (id, content, created_at, updated_at, source_scope, source_channel_id) VALUES ('bad','x',1,1,'conversation',NULL)",
      )).rejects.toThrow(/scratchpad_entries_source_check/u);
      await expect(pool.query(
        "INSERT INTO scratchpad_entries (id, content, created_at, updated_at) VALUES ('bad2','x',1,1)",
      )).rejects.toThrow(/source_scope/u);
    });
  }, INTEGRATION_TIMEOUT_MS);
});

describe('postgres memory store integration', () => {
  it('makes patched text immediately retrievable through new semantic and lexical projections', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      // Share no lexical tokens with `retrievalRequest.contextText` ('patched memory query')
      // so the pre-patch assertion verifies neither vector nor hybrid FTS matches the old row.
      const oldText = 'obsolete amber baseline record';
      const patchedText = 'shakedown probe cobalt thunderstamp 7749 [PATCHED]';
      const oldEmbedding = new Float32Array([1, 0, 0, 0]);
      const patchedEmbedding = new Float32Array([0, 1, 0, 0]);
      const embeddingCalls: string[] = [];
      const embedText = async (text: string): Promise<Float32Array> => {
        embeddingCalls.push(text);
        if (text === patchedText || text === 'patched memory query') return patchedEmbedding;
        if (text === oldText || text === 'original memory query') return oldEmbedding;
        throw new Error(`Unexpected embedding input: ${text}`);
      };
      const embeddings: EmbeddingProviderPort = {
        dims: 4,
        embed: embedText,
        embedBatch: async (texts) => await Promise.all(texts.map(embedText)),
      };
      const memory = makeMemory({
        id: 'patched-retrieval-projection',
        text: oldText,
        // A renderable sensitivity: 'low' is not a valid SensitivityLevel and
        // the trust ceiling withholds it from the context block under every
        // trust tier, which would mask the retrieval-projection assertion.
        sensitivity: 'public',
        provenance: { subjectContactId: 'contact-a' },
      });
      await store.insertMemory(memory, oldEmbedding);
      const authorizedStore = createSubjectAuthorizedMemoryStore(store, {
        viewerContactId: 'contact-a',
      });
      const writer = new MemoryWriter(authorizedStore, embeddings);
      const retriever = new MemoryRetriever(authorizedStore, embeddings, {
        retrievalThreshold: 0.99,
        telemetryEnabled: false,
        contextWindow: 32_000,
      });
      const retrievalRequest = {
        contextText: 'patched memory query',
        channelId: 'api:patched-memory-regression',
        trustLevel: 'primary' as const,
      };

      const beforePatch = await retriever.refreshActiveMemoryContext(retrievalRequest);
      expect(beforePatch?.contextBlock ?? '').not.toContain(memory.text);

      await writer.patchMemory({
        memoryId: memory.id,
        text: patchedText,
        reason: 'integration regression',
      });

      await expect(authorizedStore.searchByEmbedding(patchedEmbedding, 0.99, 10))
        .resolves.toEqual([expect.objectContaining({ id: memory.id, text: patchedText })]);
      await expect(authorizedStore.searchByEmbedding(oldEmbedding, 0.99, 10))
        .resolves.toEqual([]);
      await expect(authorizedStore.searchByText('cobalt patched', 10))
        .resolves.toEqual([expect.objectContaining({ id: memory.id, text: patchedText })]);

      const afterPatch = await retriever.refreshActiveMemoryContext(retrievalRequest);
      expect(afterPatch?.contextBlock).toContain(patchedText);
      expect(afterPatch?.selectedMemoryIds).toContain(memory.id);

      const deleted = await authorizedStore.softDeleteMemory(memory.id, {
        deletedBy: 'integration:test',
        reason: 'restore projection regression',
      });
      expect(deleted).not.toBeNull();
      const embeddingCallCountBeforeRestore = embeddingCalls.length;
      await expect(authorizedStore.undoSoftDelete(deleted!.deleteId, {
        restoredBy: 'integration:test',
      })).resolves.not.toBeNull();
      expect(embeddingCalls).toHaveLength(embeddingCallCountBeforeRestore);
      await expect(authorizedStore.searchByEmbedding(patchedEmbedding, 0.99, 10))
        .resolves.toEqual([expect.objectContaining({ id: memory.id, text: patchedText })]);
      await expect(authorizedStore.searchByText('cobalt patched', 10))
        .resolves.toEqual([expect.objectContaining({ id: memory.id, text: patchedText })]);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('lists active memory embeddings since a cutoff from Postgres with the prior in-memory semantics (a27w.1)', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const base = 1_700_000_000_000;
      const embA = new Float32Array([0.12, 0.22, 0.32, 0.42]);
      const embB = new Float32Array([0.52, 0.62, 0.72, 0.82]);
      // Active, in-window.
      await store.insertMemory(
        makeMemory({ id: 'lae-a', text: 'active a', extractedAt: base + 10, salience: 0.3, sensitivity: 'public', provenance: { subjectContactId: 'contact-a' } }),
        embA,
      );
      await store.insertMemory(
        makeMemory({ id: 'lae-b', text: 'active b', extractedAt: base + 20, salience: 0.4, sensitivity: 'public', provenance: { subjectContactId: 'contact-a' } }),
        embB,
      );
      // Active but BEFORE the cutoff → excluded by extracted_at >= sinceMs.
      await store.insertMemory(
        makeMemory({ id: 'lae-old', text: 'too old', extractedAt: base - 100, sensitivity: 'public', provenance: { subjectContactId: 'contact-a' } }),
        new Float32Array([0.9, 0.1, 0.1, 0.1]),
      );
      // Deleted in-window → excluded.
      await store.insertMemory(
        makeMemory({ id: 'lae-del', text: 'deleted', extractedAt: base + 30, sensitivity: 'public', provenance: { subjectContactId: 'contact-a' } }),
        new Float32Array([0.2, 0.2, 0.2, 0.2]),
      );
      await store.softDeleteMemory('lae-del', { deletedBy: 'integration:test' });
      // Superseded in-window → excluded.
      await seedMemoryRow(
        pool,
        makeMemory({ id: 'lae-sup', text: 'superseded', extractedAt: base + 40, supersededBy: 'lae-a' }),
        [0.3, 0.3, 0.3, 0.3],
      );
      // In-window but NULL embedding → excluded, never re-embedded.
      await seedMemoryRow(
        pool,
        makeMemory({ id: 'lae-noemb', text: 'no embedding', extractedAt: base + 50 }),
        [0.4, 0.4, 0.4, 0.4],
      );
      await pool.query(`UPDATE l2_memories SET embedding = NULL WHERE id = 'lae-noemb'`);

      const samples = await store.listActiveMemoryEmbeddingsSince(base);
      expect(samples.map(sample => sample.id)).toEqual(['lae-a', 'lae-b']);
      expect(samples[0]?.extractedAt).toBe(base + 10);
      expect(samples[0]?.salience).toBeCloseTo(0.3, 5);
      expect(samples[0]?.type).toBe('semantic');
      expect(Array.from(samples[0]!.embedding)).toEqual(Array.from(embA));
      expect(Array.from(samples[1]!.embedding)).toEqual(Array.from(embB));

      // sinceMs boundary is inclusive (>=), matching the former `< sinceMs` skip.
      const strictCutoff = await store.listActiveMemoryEmbeddingsSince(base + 20);
      expect(strictCutoff.map(sample => sample.id)).toEqual(['lae-b']);
      // limit is applied after the extractedAt ASC, id ASC ordering.
      const limited = await store.listActiveMemoryEmbeddingsSince(base, 1);
      expect(limited.map(sample => sample.id)).toEqual(['lae-a']);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('preserves the stored embedding across plain soft delete and restore via on-demand fetch (a27w.1)', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const embedding = new Float32Array([0.12, 0.34, 0.56, 0.78]);
      await store.insertMemory(
        makeMemory({ id: 'sd-embed', text: 'soft delete embedding survives', sensitivity: 'public', provenance: { subjectContactId: 'contact-a' } }),
        embedding,
      );
      await expect(store.searchByEmbedding(embedding, 0.99, 5, undefined, { authorization: 'bypass-system-internal' }))
        .resolves.toEqual([expect.objectContaining({ id: 'sd-embed' })]);

      const deleted = await store.softDeleteMemory('sd-embed', { deletedBy: 'integration:test' });
      expect(deleted).not.toBeNull();
      await expect(store.searchByEmbedding(embedding, 0.99, 5, undefined, { authorization: 'bypass-system-internal' })).resolves.toEqual([]);
      // The re-upsert must NOT null the vector — the on-demand fetch preserves it.
      const rawAfterDelete = await pool.query<{ embedding: string | null }>(
        `SELECT embedding::text AS embedding FROM l2_memories WHERE id = 'sd-embed'`,
      );
      expect(rawAfterDelete.rows[0]?.embedding).toBeTruthy();

      await expect(store.undoSoftDelete(deleted!.deleteId, { restoredBy: 'integration:test' }))
        .resolves.not.toBeNull();
      await expect(store.searchByEmbedding(embedding, 0.99, 5, undefined, { authorization: 'bypass-system-internal' }))
        .resolves.toEqual([expect.objectContaining({ id: 'sd-embed' })]);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('persists approval, denial, deletion, and restoration in proposal-linked audit chains', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4, {
        memoryDeletionPolicy: {
          justificationCategories: [
            {
              id: 'privacy_or_consent',
              label: 'Privacy or consent',
              eligible: true,
              explanationPatterns: ['consent'],
              // alco2: this is the operator-owned declaration that approving
              // under this category is a consent WITHDRAWAL, which is what
              // makes the approval a real consentFlags producer.
              consentWithdrawal: true,
            },
            {
              id: 'duplicate_or_superseded',
              label: 'Duplicate or superseded',
              eligible: true,
              explanationPatterns: ['canonical replacement'],
            },
          ],
        },
      });
      const proposalStore = store.memoryDeletionProposalStore;
      await store.insertMemory(
        makeMemory({
          id: 'proposal-approved',
          provenance: { turnId: CONSENT_TURN_ID, actor: 'companion' },
        }),
        DEFAULT_EMBEDDING,
      );
      await store.insertMemory(makeMemory({ id: 'proposal-denied' }), DEFAULT_EMBEDDING);

      const proposed = await proposalStore.createMemoryDeletionProposal({
        proposalId: 'proposal-chain-approved',
        memoryId: 'proposal-approved',
        justificationCategory: 'privacy_or_consent',
        explanation: 'The retained fact no longer has consent to remain active.',
        proposedBy: 'Companion',
        proposedAt: 1_700_000_000_100,
      });
      expect(proposed.status).toBe('pending_partner_alert');
      expect((await store.getById('proposal-approved'))?.deletedAt).toBeUndefined();

      await expect(proposalStore.markMemoryDeletionPartnerAlerted(proposed.id, 1_700_000_000_200))
        .resolves.toMatchObject({ status: 'pending_operator_validation' });
      const approved = await proposalStore.approveMemoryDeletionProposal(
        proposed.id,
        'operator:test',
        1_700_000_000_300,
      );
      expect(approved).toMatchObject({ status: 'approved', operatorId: 'operator:test' });
      expect(approved.deleteId).toBeTruthy();
      expect(await store.getDeleteVersion(approved.deleteId!)).toMatchObject({
        proposalId: proposed.id,
        memoryId: 'proposal-approved',
      });
      expect((await store.getById('proposal-approved'))?.deletedAt).toBe(1_700_000_000_300);

      // alco2: approval under a consent-withdrawal category is the production
      // path that writes consentFlags, and it writes them to the REAL columns.
      const withdrawn = await store.getById('proposal-approved');
      expect(withdrawn?.consentFlags).toEqual({
        allowRecall: false,
        deleteOnRequest: true,
        redactionBehavior: 'delete',
      });
      expect(withdrawn?.provenance?.consentProducer).toEqual({
        producerId: 'memory.deletion_proposal',
        justificationCategoryId: 'privacy_or_consent',
        requestedBy: 'operator:test',
        recordedAtMs: 1_700_000_000_300,
      });
      expect(evaluateMemoryPolicy({
        consentFlags: withdrawn?.consentFlags,
        memorySensitivity: 'low',
        trustLevel: 'partner',
        privacyLevel: 'private',
        isBroadcast: false,
      })).toMatchObject({
        decision: 'deny',
        layer: 'consent',
        reasonTag: 'consent.allow_recall_denied',
      });

      // ccgdz.8: the withdrawal is visible on the custody chain of the turn the
      // memory was derived from, over the real memory columns.
      const custodyReader = PostgresCustodyChainReader.fromPool(pool);
      await expect(custodyReader.listDerivedArtifactsForGeneration({
        turnId: CONSENT_TURN_ID,
        limit: 10,
      })).resolves.toEqual([expect.objectContaining({
        kind: 'memory',
        consentDenied: true,
        consentProducerId: 'memory.deletion_proposal',
        retired: true,
      })]);
      expect(await proposalStore.listMemoryDeletionAuditEvents(proposed.id)).toEqual([
        expect.objectContaining({ proposalId: proposed.id, eventType: 'proposed', actorRole: 'Companion' }),
        expect.objectContaining({ proposalId: proposed.id, eventType: 'partner_alerted', actorRole: 'Partner' }),
        expect.objectContaining({ proposalId: proposed.id, eventType: 'approved', actorRole: 'Operator' }),
        expect.objectContaining({ proposalId: proposed.id, eventType: 'deleted', actorRole: 'Operator', deleteId: approved.deleteId }),
      ]);

      await expect(store.undoSoftDelete(approved.deleteId!, {
        restoredAt: 1_700_000_000_400,
        restoredBy: 'tool:memory|action:restore',
        actorRole: 'Companion',
      })).resolves.toMatchObject({ proposalId: proposed.id, restoredAt: 1_700_000_000_400 });
      await expect(proposalStore.getMemoryDeletionProposal(proposed.id))
        .resolves.toMatchObject({ status: 'restored', deleteId: approved.deleteId });
      // The withdrawal survives the restore. Recovering a consent-withdrawn
      // memory recovers the record for audit, never the recall — the Layer-3
      // gate still denies it.
      const restoredMemory = await store.getById('proposal-approved');
      expect(restoredMemory?.deletedAt).toBeUndefined();
      expect(restoredMemory?.consentFlags?.allowRecall).toBe(false);
      expect(restoredMemory?.provenance?.consentProducer?.producerId)
        .toBe('memory.deletion_proposal');
      expect((await proposalStore.listMemoryDeletionAuditEvents(proposed.id)).at(-1)).toMatchObject({
        proposalId: proposed.id,
        eventType: 'restored',
        actorRole: 'Companion',
        deleteId: approved.deleteId,
      });

      const denied = await proposalStore.createMemoryDeletionProposal({
        proposalId: 'proposal-chain-denied',
        memoryId: 'proposal-denied',
        justificationCategory: 'duplicate_or_superseded',
        explanation: 'A verified canonical replacement exists.',
        proposedBy: 'Companion',
      });
      await proposalStore.markMemoryDeletionPartnerAlerted(denied.id);
      await expect(proposalStore.denyMemoryDeletionProposal(denied.id, 'operator:test'))
        .resolves.toMatchObject({ status: 'denied' });
      expect((await store.getById('proposal-denied'))?.deletedAt).toBeUndefined();
      expect((await proposalStore.listMemoryDeletionAuditEvents(denied.id)).map(event => event.eventType))
        .toEqual(['proposed', 'partner_alerted', 'denied']);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps the forward schema insert-compatible with the pre-anchor rollback writer', async () => {
    await withMemoryDatabase(async (pool) => {
      await ensurePostgresSchema(pool, POSTGRES_MEMORY_MIGRATIONS);
      const beforeInsert = Date.now();

      const rollbackWriterUpsert = `
        INSERT INTO l2_memories (
          id, text, type, importance, confidence, emotional_valence, formation_vad, salience,
          source_ref, source_type, provenance_json, extracted_at, last_accessed, access_count,
          superseded_by, tags,
          scope_ref_kind, scope_ref_id, scope_ref_label, scope_tags, provenance_refs,
          retention_class, sensitivity, consent_flags, contact_id, deleted_at, deleted_by,
          delete_reason, embedding
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16::jsonb,
          $17,$18,$19,$20::jsonb,$21::jsonb,$22,$23,$24::jsonb,$25,$26,$27,$28,$29::vector
        )
        ON CONFLICT (id) DO UPDATE SET
          text = EXCLUDED.text,
          type = EXCLUDED.type,
          importance = EXCLUDED.importance,
          confidence = EXCLUDED.confidence,
          emotional_valence = EXCLUDED.emotional_valence,
          formation_vad = EXCLUDED.formation_vad,
          salience = EXCLUDED.salience,
          source_ref = EXCLUDED.source_ref,
          source_type = EXCLUDED.source_type,
          provenance_json = EXCLUDED.provenance_json,
          extracted_at = EXCLUDED.extracted_at,
          last_accessed = EXCLUDED.last_accessed,
          access_count = EXCLUDED.access_count,
          superseded_by = EXCLUDED.superseded_by,
          tags = EXCLUDED.tags,
          scope_ref_kind = EXCLUDED.scope_ref_kind,
          scope_ref_id = EXCLUDED.scope_ref_id,
          scope_ref_label = EXCLUDED.scope_ref_label,
          scope_tags = EXCLUDED.scope_tags,
          provenance_refs = EXCLUDED.provenance_refs,
          retention_class = EXCLUDED.retention_class,
          sensitivity = EXCLUDED.sensitivity,
          consent_flags = EXCLUDED.consent_flags,
          contact_id = EXCLUDED.contact_id,
          deleted_at = EXCLUDED.deleted_at,
          deleted_by = EXCLUDED.deleted_by,
          delete_reason = EXCLUDED.delete_reason,
          embedding = EXCLUDED.embedding
      `;
      const rollbackWriterValues = (text: string, lastAccessed: number, accessCount: number) => [
        'rollback-writer-memory',
        text,
        'semantic',
        0.6,
        0.9,
        0.1,
        '{"valence":0.1,"arousal":0.2,"dominance":0.3}',
        0.3,
        'api:test:rollback-writer',
        'conversation',
        '{}',
        1_700_000_000_000,
        lastAccessed,
        accessCount,
        null,
        '["rollback"]',
        null,
        null,
        null,
        '[]',
        '[]',
        null,
        'personal',
        '{}',
        null,
        null,
        null,
        null,
        '[0.1,0.2]',
      ];

      await pool.query(
        rollbackWriterUpsert,
        rollbackWriterValues('Legacy writer compatibility memory', 1_700_000_000_000, 0),
      );

      const result = await pool.query<{
        salience_decay_anchor_at: string;
        text: string;
        access_count: number;
      }>(`
        SELECT salience_decay_anchor_at, text, access_count
        FROM l2_memories
        WHERE id = 'rollback-writer-memory'
      `);
      const anchor = Number(result.rows[0]?.salience_decay_anchor_at);
      expect(anchor).toBeGreaterThanOrEqual(beforeInsert);
      expect(anchor).toBeLessThanOrEqual(Date.now());

      await pool.query(
        rollbackWriterUpsert,
        rollbackWriterValues('Legacy rollback writer conflict update', 1_700_000_000_500, 1),
      );
      const updated = await pool.query<{
        salience_decay_anchor_at: string;
        text: string;
        access_count: number;
      }>(`
        SELECT salience_decay_anchor_at, text, access_count
        FROM l2_memories
        WHERE id = 'rollback-writer-memory'
      `);
      expect(updated.rows[0]).toEqual({
        salience_decay_anchor_at: String(anchor),
        text: 'Legacy rollback writer conflict update',
        access_count: 1,
      });
    });
  });

  it('classifies inserts atomically and keeps idempotent retries on the same revision', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const input = makeMemory({
        id: 'atomic-subject-write',
        provenance: { subjectContactId: 'contact-a' },
      });

      await store.insertMemory(input, DEFAULT_EMBEDDING);
      await store.insertMemory(input, DEFAULT_EMBEDDING);

      const projection = await pool.query<{
        subject_class: string;
        status: string;
        classifier_version: number;
        memory_revision: string;
        evidence_digest: string;
        memory_digest: string;
        authorization_revision: string;
        contacts: string[];
      }>(`
        SELECT c.subject_class, c.status, c.classifier_version, c.memory_revision,
               c.evidence_digest, m.subject_evidence_digest AS memory_digest,
               m.authorization_revision,
               COALESCE(array_agg(sc.contact_id ORDER BY sc.contact_id)
                 FILTER (WHERE sc.contact_id IS NOT NULL), '{}') AS contacts
        FROM l2_memories m
        JOIN l2_memory_subject_classifications c ON c.memory_id = m.id
        LEFT JOIN l2_memory_subject_contacts sc ON sc.memory_id = m.id
        WHERE m.id = $1
        GROUP BY c.memory_id, c.subject_class, c.status, c.classifier_version,
                 c.memory_revision, c.evidence_digest, m.subject_evidence_digest,
                 m.authorization_revision
      `, [input.id]);
      expect(projection.rows[0]).toMatchObject({
        subject_class: 'single_contact',
        status: 'current',
        classifier_version: MEMORY_SUBJECT_CLASSIFIER_VERSION,
        memory_revision: '1',
        authorization_revision: '1',
        contacts: ['contact-a'],
      });
      expect(projection.rows[0]?.evidence_digest).toBe(projection.rows[0]?.memory_digest);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('answers a list of classifications after the writes before it and never inside a transaction', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const pending = store.insertMemory(makeMemory({ id: 'on-its-way' }), DEFAULT_EMBEDDING);
      expect([...(await store.getMemorySubjectClassifications(['on-its-way', 'missing'])).keys()])
        .toEqual(['on-its-way']);
      await pending;
      await expect(store.runInTransaction(
        async () => await store.getMemorySubjectClassifications(['on-its-way']),
      )).rejects.toThrow('unavailable inside a memory-store transaction');
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('rolls back the memory row when classification persistence fails', async () => {
    await withMemoryDatabase(async (pool) => {
      // This test intentionally mutates the live schema. Let the factory's
      // concurrent ANN build settle first so DROP TABLE cannot deadlock with it.
      const store = await createPostgresMemoryStoreFromPool(pool, 4, {
        awaitAnnIndexBuild: true,
      });
      await pool.query('DROP TABLE l2_memory_subject_classifications CASCADE');

      await expect(store.insertMemory(makeMemory({ id: 'classification-failure' }), DEFAULT_EMBEDDING))
        .rejects.toThrow();
      const rows = await pool.query('SELECT id FROM l2_memories WHERE id = $1', ['classification-failure']);
      expect(rows.rows).toEqual([]);
      expect(await store.getById('classification-failure')).toBeUndefined();
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps an explicit consent denial through hydration and an access-counter touch (xnfks)', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      await store.insertMemory(
        makeMemory({
          id: 'consent-denied',
          sensitivity: 'public',
          consentFlags: { allowRecall: false, deleteOnRequest: true },
          provenance: { subjectContactId: 'contact-a' },
        }),
        DEFAULT_EMBEDDING,
      );

      // The column really does hold booleans; only the read path was lossy.
      const stored = await pool.query<{ consent_flags: unknown }>(
        'SELECT consent_flags FROM l2_memories WHERE id = $1',
        ['consent-denied'],
      );
      expect(stored.rows[0]?.consent_flags).toEqual({ allowRecall: false, deleteOnRequest: true });

      expect((await store.getById('consent-denied'))?.consentFlags)
        .toEqual({ allowRecall: false, deleteOnRequest: true });

      // retrieval.ts touches lastAccessed/accessCount for every recalled memory.
      // updateMemory rebuilds the row from fromMemoryRow and writes it back, so a
      // lossy decoder did not merely hide the flags — this touch permanently
      // flattened the subject's stored consent on the very first recall.
      await store.updateMemory('consent-denied', { lastAccessed: Date.now(), accessCount: 1 });

      expect((await store.getById('consent-denied'))?.consentFlags)
        .toEqual({ allowRecall: false, deleteOnRequest: true });
      const afterTouch = await pool.query<{ consent_flags: unknown }>(
        'SELECT consent_flags FROM l2_memories WHERE id = $1',
        ['consent-denied'],
      );
      expect(afterTouch.rows[0]?.consent_flags).toEqual({ allowRecall: false, deleteOnRequest: true });

      // A fresh store proves the value survived to disk rather than living only
      // in the writer's in-process snapshot.
      const reopened = await createPostgresMemoryStoreFromPool(pool, 4);
      expect((await reopened.getById('consent-denied'))?.consentFlags)
        .toEqual({ allowRecall: false, deleteOnRequest: true });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('reclassifies every subject-evidence mutation and leaves access counters revision-stable', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const input = makeMemory({
        id: 'subject-mutation-memory',
        provenance: { subjectContactId: 'contact-a' },
        provenanceRefs: ['turn:1'],
      });
      await store.insertMemory(input, DEFAULT_EMBEDDING);
      const before = await pool.query<{
        authorization_revision: string;
        evidence_digest: string;
      }>(`
        SELECT m.authorization_revision, c.evidence_digest
        FROM l2_memories m
        JOIN l2_memory_subject_classifications c ON c.memory_id = m.id
        WHERE m.id = $1
      `, [input.id]);

      await store.updateMemory(input.id, {
        text: 'Changed subject evidence text',
        provenance: { subjectContactIds: ['contact-a', 'contact-b'] },
        provenanceRefs: ['turn:2'],
        contactId: 'contact-mentioned',
        embedding: new Float32Array([0.1, 0.9, 0.1, 0.1]),
      });
      const after = await pool.query<{
        authorization_revision: string;
        memory_revision: string;
        evidence_digest: string;
        memory_digest: string;
        subject_class: string;
        status: string;
        contacts: string[];
      }>(`
        SELECT m.authorization_revision, c.memory_revision, c.evidence_digest,
               m.subject_evidence_digest AS memory_digest, c.subject_class, c.status,
               array_agg(sc.contact_id ORDER BY sc.contact_id) AS contacts
        FROM l2_memories m
        JOIN l2_memory_subject_classifications c ON c.memory_id = m.id
        JOIN l2_memory_subject_contacts sc ON sc.memory_id = m.id
        WHERE m.id = $1
        GROUP BY m.authorization_revision, c.memory_revision, c.evidence_digest,
                 m.subject_evidence_digest, c.subject_class, c.status
      `, [input.id]);
      expect(after.rows[0]).toMatchObject({
        authorization_revision: '2',
        memory_revision: '2',
        subject_class: 'multiple_contacts',
        status: 'current',
        contacts: ['contact-a', 'contact-b'],
      });
      expect(after.rows[0]?.evidence_digest).toBe(after.rows[0]?.memory_digest);
      expect(after.rows[0]?.evidence_digest).not.toBe(before.rows[0]?.evidence_digest);

      await store.updateMemory(input.id, { accessCount: 9, lastAccessed: 999 });
      const afterAccess = await pool.query<{
        authorization_revision: string;
        status: string;
      }>(`
        SELECT m.authorization_revision, c.status
        FROM l2_memories m
        JOIN l2_memory_subject_classifications c ON c.memory_id = m.id
        WHERE m.id = $1
      `, [input.id]);
      expect(afterAccess.rows[0]).toEqual({ authorization_revision: '2', status: 'current' });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('filters every named-memory sensitivity from list, detail, search, count, snippet, embedding, export, and prompt inputs in SQL', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const sensitivities = ['public', 'personal', 'intimate', 'confidential'] as const;
      const authorizedIds = sensitivities.map(sensitivity => `authorized-${sensitivity}`);
      for (const sensitivity of sensitivities) {
        await store.insertMemory(makeMemory({
          id: `authorized-${sensitivity}`,
          text: `private ${sensitivity} subject marker`,
          sensitivity,
          provenance: { subjectContactId: 'contact-a' },
          ...(sensitivity === 'public' ? {
            scopeRef: { kind: 'project' as const, id: 'alpha' },
            scopeTags: ['private-alpha'],
          } : {}),
        }), DEFAULT_EMBEDDING);
        await store.insertMemory(makeMemory({
          id: `unauthorized-${sensitivity}`,
          text: `private ${sensitivity} subject marker`,
          sensitivity,
          provenance: { subjectContactId: 'contact-b' },
        }), DEFAULT_EMBEDDING);
      }
      await store.insertMemory(makeMemory({
        id: 'unattributed',
        text: 'private unattributed marker',
      }), DEFAULT_EMBEDDING);

      const requests = [
        { action: 'list' as const, selector: { kind: 'list' as const } },
        {
          action: 'detail' as const,
          selector: { kind: 'detail' as const, memoryId: 'authorized-personal' },
        },
        { action: 'search' as const, selector: { kind: 'text_search' as const, query: 'subject marker' } },
        { action: 'snippet' as const, selector: { kind: 'text_search' as const, query: 'marker' } },
        { action: 'embedding' as const, selector: {
          kind: 'embedding_search' as const,
          embedding: DEFAULT_EMBEDDING,
          threshold: 0.99,
        } },
        { action: 'export' as const, selector: { kind: 'list' as const } },
        { action: 'prompt_preview' as const, selector: { kind: 'list' as const } },
      ];
      for (const request of requests) {
        const result = await store.queryAuthorizedMemorySubjects({
          authorization: subjectAuthorization('contact-a', request.action),
          selector: request.selector,
        });
        const expectedIds = request.selector.kind === 'detail'
          ? ['authorized-personal']
          : authorizedIds;
        expect(result.total, request.action).toBe(expectedIds.length);
        expect(result.memories.map(memory => memory.id).sort(), request.action)
          .toEqual([...expectedIds].sort());
      }
      const count = await store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'count'),
        selector: { kind: 'count' },
      });
      expect(count).toEqual({ memories: [], total: sensitivities.length });

      expect(await store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'search'),
        selector: {
          kind: 'text_search',
          query: 'subject marker',
          scopeQuery: { mode: 'only', refs: [{ kind: 'project', id: 'other' }] },
        },
      })).toEqual({ memories: [], total: 0 });

      const hiddenDetail = await store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'detail'),
        selector: { kind: 'detail', memoryId: 'unauthorized-public' },
      });
      expect(hiddenDetail).toEqual({ memories: [], total: 0 });

      // Batch detail resolves exactly the authorized subset in a single query,
      // matching the union of the equivalent per-id detail queries and never
      // disclosing inaccessible/nonexistent ids through order or count.
      const batchInputIds = [
        'authorized-personal',
        'unauthorized-personal',
        'authorized-confidential',
        'unattributed',
        'does-not-exist',
        'authorized-personal', // duplicate is coalesced
      ];
      const batched = await store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'detail'),
        selector: { kind: 'details_batch', memoryIds: batchInputIds },
      });
      const perItemAuthorized = new Set<string>();
      for (const id of new Set(batchInputIds)) {
        const single = await store.queryAuthorizedMemorySubjects({
          authorization: subjectAuthorization('contact-a', 'detail'),
          selector: { kind: 'detail', memoryId: id },
        });
        for (const memory of single.memories) perItemAuthorized.add(memory.id);
      }
      expect(new Set(batched.memories.map(memory => memory.id))).toEqual(perItemAuthorized);
      expect(batched.total).toBe(perItemAuthorized.size);
      expect(batched.memories.map(memory => memory.id).sort())
        .toEqual(['authorized-confidential', 'authorized-personal']);

      // Empty / oversized batches fail closed rather than widening access.
      await expect(store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'detail'),
        selector: { kind: 'details_batch', memoryIds: [] },
      })).rejects.toThrow(/requires at least one memoryId/);

      const explicitlyAuthorizedUnknownSubjects = await store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'count', {
          allowedSubjectClasses: ['ambiguous', 'unattributed', 'unbound_person'],
          allowedViewerRelations: ['none'],
        }),
        selector: { kind: 'count' },
      });
      expect(explicitlyAuthorizedUnknownSubjects).toEqual({ memories: [], total: 1 });

      await expect(store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'count'),
        selector: {
          kind: 'embedding_search',
          embedding: DEFAULT_EMBEDDING,
          threshold: 0.99,
        },
      })).rejects.toThrow(/does not permit embedding_search/);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('computes memory statistics only from rows authorized for the trusted subject', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      await store.insertMemory(makeMemory({
        id: 'stats-visible-semantic',
        text: 'visible semantic content',
        type: 'semantic',
        salience: 0.25,
        provenance: { subjectContactId: 'contact-a' },
      }), DEFAULT_EMBEDDING);
      await store.insertMemory(makeMemory({
        id: 'stats-visible-procedural',
        text: 'visible procedural content',
        type: 'procedural',
        salience: 0.75,
        provenance: { subjectContactId: 'contact-a' },
      }), DEFAULT_EMBEDDING);
      await store.insertMemory(makeMemory({
        id: 'stats-hidden-subject',
        text: 'hidden subject content',
        type: 'emotional',
        salience: 1,
        provenance: { subjectContactId: 'contact-b' },
      }), DEFAULT_EMBEDDING);
      await store.insertMemory(makeMemory({
        id: 'stats-unattributed',
        text: 'unattributed content',
        type: 'relational',
        salience: 1,
      }), DEFAULT_EMBEDDING);

      const authorized = createSubjectAuthorizedMemoryStore(store, {
        viewerContactId: 'contact-a',
      });
      const stats = await authorized.getStats();
      expect(stats).toEqual({
        total: 2,
        byType: { semantic: 1, procedural: 1 },
        avgSalience: 0.5,
      });
      expect(JSON.stringify(stats)).not.toContain('content');

      const denied = createSubjectAuthorizedMemoryStore(store, {});
      await expect(denied.getStats()).resolves.toEqual({
        total: 0,
        byType: {},
        avgSalience: 0,
      });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps real-Postgres Garden admin stats equal to the internal-artifact-free admin page', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const memories: PurrMemory[] = [
        makeMemory({
          id: 'self-semantic', type: 'semantic', sensitivity: 'personal', salience: 0.25,
          provenance: { subjectContactId: 'contact-a' },
        }),
        makeMemory({
          id: 'self-procedural', type: 'procedural', sensitivity: 'personal', salience: 0.75,
          provenance: { subjectContactId: 'contact-a' },
        }),
        makeMemory({
          id: 'cross-subject-intimate', type: 'relational', sensitivity: 'intimate', salience: 1,
          provenance: { subjectContactId: 'contact-b' },
        }),
        makeMemory({
          id: 'self-context-feedback', type: 'semantic', sensitivity: 'personal', salience: 0.1,
          sourceRef: 'source:context_feedback|dashboard-parity', tags: ['context_feedback'],
          provenance: { subjectContactId: 'contact-a' },
        }),
        makeMemory({
          id: 'unattributed-relational', type: 'relational', sensitivity: 'personal', salience: 0.5,
        }),
      ];
      for (const memory of memories) await store.insertMemory(memory, DEFAULT_EMBEDDING);

      const cases = [
        {
          label: 'sole_admin',
          context: { viewerContactId: 'contact-a', adminAccessMode: 'sole_admin' } as const,
          expected: { total: 4, byType: { semantic: 1, procedural: 1, relational: 2 }, avgSalience: 0.625 },
        },
        {
          label: 'multi_admin',
          context: { viewerContactId: 'contact-a', adminAccessMode: 'multi_admin' } as const,
          expected: { total: 3, byType: { semantic: 1, procedural: 1, relational: 1 }, avgSalience: 0.5 },
        },
        {
          label: 'member',
          context: { viewerContactId: 'contact-a' } as const,
          expected: { total: 2, byType: { semantic: 1, procedural: 1 }, avgSalience: 0.5 },
        },
      ];

      for (const testCase of cases) {
        const stats = await getSubjectAuthorizedAdminMemoryStats(store, testCase.context);
        const page = await createSubjectAuthorizedMemoryStore(store, testCase.context)
          .listAdminMemories();
        expect(stats, testCase.label).toEqual(testCase.expected);
        expect(stats.total, testCase.label).toBe(page.total);
        expect(page.memories.map(memory => memory.id), testCase.label)
          .not.toContain('self-context-feedback');
      }

      // The ordinary subject-store aggregate is a different contract and keeps
      // its existing full-active-corpus behavior for non-Garden consumers.
      await expect(createSubjectAuthorizedMemoryStore(store, cases[0].context).getStats())
        .resolves.toMatchObject({ total: 5 });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('computes subject-authorized admin summaries/filters in SQL identically to the JS path (a27w.5)', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const base = 1_700_000_000_000;
      // Mixed authorized/unauthorized fixture with distinct extractedAt values so
      // ordering is total (no id-tiebreak collation ambiguity between SQL and JS).
      const fixture: PurrMemory[] = [
        makeMemory({
          id: 'a1', type: 'semantic', sensitivity: 'low', extractedAt: base + 50,
          sourceRef: 'discord:general', tags: ['project'], salience: 0.2,
          provenance: { subjectContactId: 'contact-a' },
        }),
        makeMemory({
          id: 'a2', type: 'episodic', sensitivity: 'intimate', extractedAt: base + 40,
          sourceRef: 'api:x', tags: ['preference', 'durable'], retentionClass: 'durable',
          contactId: 'contact-c', salience: 0.4, consentFlags: { allowRecall: false },
          provenance: { subjectContactId: 'contact-a' },
        }),
        makeMemory({
          id: 'a3', type: 'semantic', sensitivity: 'confidential', extractedAt: base + 30,
          sourceRef: 'discord:dm', scopeRef: { kind: 'project', id: 'alpha' },
          tags: ['favorite'], contactId: 'contact-a', salience: 0.6,
          provenance: { subjectContactId: 'contact-a' },
        }),
        // Internal cognitive artifact: the subject authorization predicate already
        // excludes context-feedback rows for a viewer-contact caller, so it must
        // never surface in any admin summary/filter/slice or count.
        makeMemory({
          id: 'a4', type: 'procedural', sensitivity: 'low', extractedAt: base + 20,
          sourceRef: 'source:context_feedback|fb1', tags: ['context_feedback'], salience: 0.1,
          provenance: { subjectContactId: 'contact-a' },
        }),
        makeMemory({
          id: 'a5', type: 'semantic', sensitivity: 'personal', extractedAt: base + 10,
          sourceRef: 'discord:general', tags: ['preference:color'], retentionClass: 'standard',
          salience: 0.5, provenance: { subjectContactId: 'contact-a' },
        }),
        // Unauthorized (subject contact-b) — must never appear or be counted.
        makeMemory({
          id: 'b1', type: 'semantic', sensitivity: 'intimate', extractedAt: base + 45,
          sourceRef: 'discord:general', tags: ['preference'], contactId: 'contact-d', salience: 0.9,
          provenance: { subjectContactId: 'contact-b' },
        }),
        // Unauthorized but contactId==contact-a: proves authorization is applied
        // BEFORE the contact filter, not after.
        makeMemory({
          id: 'b2', type: 'semantic', sensitivity: 'low', extractedAt: base + 35,
          sourceRef: 'discord:dm', contactId: 'contact-a', salience: 0.3,
          provenance: { subjectContactId: 'contact-b' },
        }),
        // Unattributed — not authorized for this ordinary member projection.
        makeMemory({ id: 'u1', type: 'relational', sensitivity: 'low', extractedAt: base + 5 }),
      ];
      for (const memory of fixture) await store.insertMemory(memory, DEFAULT_EMBEDDING);

      const authorized = createSubjectAuthorizedMemoryStore(store, {
        viewerContactId: 'contact-a',
        reportWithheldByAuthorization: true,
      });

      // JS oracle: hydrate the full authorized corpus via the proven row primitive
      // (extracted_at DESC order), then aggregate with the shared JS reference.
      const hydrated: PurrMemory[] = [];
      for (let offset = 0; ; ) {
        const page = await store.queryAuthorizedMemorySubjects({
          authorization: subjectAuthorization('contact-a', 'list'),
          selector: { kind: 'list', limit: 500, offset },
        });
        hydrated.push(...page.memories);
        offset += page.memories.length;
        if (page.memories.length === 0 || offset >= page.total) break;
      }
      // a4 (context-feedback) is excluded by the authorization predicate itself.
      expect(hydrated.map(memory => memory.id)).toEqual(['a1', 'a2', 'a3', 'a5']);
      const adminCorpus = hydrated.filter(memory => !isInternalMemoryArtifact(memory));
      expect(adminCorpus.map(memory => memory.id)).toEqual(['a1', 'a2', 'a3', 'a5']);

      const unauthorizedIds = new Set(['a4', 'b1', 'b2', 'u1']);
      const assertNoLeak = (ids: readonly string[], label: string): void => {
        for (const id of ids) expect(unauthorizedIds.has(id), `${label} leaked ${id}`).toBe(false);
      };

      // getStats — over the full active authorized corpus.
      const stats = await authorized.getStats();
      expect(stats).toEqual(subjectAdminStats(hydrated));
      expect(stats.total).toBe(4);

      // Privacy summary — internal artifact excluded. Every field matches the JS
      // oracle, consentGatedCount included: hydration preserves boolean consent
      // flags (xnfks), so the JS path counts the same rows the SQL aggregate
      // counts from the stored jsonb. Assert the oracle's own count first, so a
      // hydration regression names itself here instead of surfacing as an opaque
      // object mismatch — SQL returns 1 either way, and only the oracle moves.
      const expectedPrivacy = subjectAdminPrivacySummary(adminCorpus);
      expect(expectedPrivacy.consentGatedCount).toBe(1); // a2 carries allowRecall:false
      expect(await authorized.getAdminMemoryPrivacySummary()).toEqual(expectedPrivacy);

      // listAdminMemories: unfiltered + several filter shapes.
      const optionSets: MemoryAdminListOptions[] = [
        {},
        { type: 'semantic' },
        { sensitivity: 'confidential' },
        { preferenceOnly: true },
        { retentionClass: 'durable' },
        { startDate: base + 25, endDate: base + 55 },
        { limit: 2, offset: 1 },
      ];
      for (const options of optionSets) {
        const result = await authorized.listAdminMemories(options);
        const expectedFiltered = subjectAdminFilter(adminCorpus, options);
        const expectedAllFiltered = subjectAdminFilter(
          fixture.filter(memory => !isInternalMemoryArtifact(memory)),
          options,
        );
        const offset = Math.max(0, Math.floor(options.offset ?? 0));
        const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 50)));
        expect(result.memories.map(memory => memory.id), JSON.stringify(options))
          .toEqual(expectedFiltered.slice(offset, offset + limit).map(memory => memory.id));
        expect(result.total, JSON.stringify(options)).toBe(expectedFiltered.length);
        expect(result.withheldBySubjectAuthorizationCount, JSON.stringify(options))
          .toBe(expectedAllFiltered.length - expectedFiltered.length);
        expect(result.privacySummary).toEqual(expectedPrivacy);
        assertNoLeak(result.memories.map(memory => memory.id), `listAdminMemories ${JSON.stringify(options)}`);
      }

      // Channel slice.
      const channel = await authorized.getMemoriesByChannel('discord', 10);
      expect(channel.map(memory => memory.id))
        .toEqual(hydrated.filter(memory => memory.sourceRef.startsWith('discord:')).slice(0, 10).map(memory => memory.id));
      expect(channel.map(memory => memory.id)).toEqual(['a1', 'a3', 'a5']);
      assertNoLeak(channel.map(memory => memory.id), 'getMemoriesByChannel');

      // Contact slice: includes authorized a3 (contactId contact-a), excludes the
      // unauthorized b2 whose contactId is also contact-a.
      const contact = await authorized.getMemoriesByContact('contact-a', 10);
      expect(contact.map(memory => memory.id)).toEqual(['a3']);
      assertNoLeak(contact.map(memory => memory.id), 'getMemoriesByContact');

      // A caller with no trusted subject counts nothing.
      const denied = createSubjectAuthorizedMemoryStore(store, {});
      expect(await denied.getStats()).toEqual({ total: 0, byType: {}, avgSalience: 0 });
      expect((await denied.getAdminMemoryPrivacySummary()).activeMemoryCount).toBe(0);
      expect(await denied.listAdminMemories()).toMatchObject({ memories: [], total: 0 });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('fails closed when an admin aggregate query errors (a27w.5)', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4, {
        awaitAnnIndexBuild: true,
      });
      await store.insertMemory(makeMemory({
        id: 'fc1', provenance: { subjectContactId: 'contact-a' },
      }), DEFAULT_EMBEDDING);
      const authorized = createSubjectAuthorizedMemoryStore(store, { viewerContactId: 'contact-a' });
      await expect(authorized.getStats()).resolves.toBeDefined();
      // Remove the backing table: the SQL aggregate must throw, never fall back to
      // an unauthorized or empty summary.
      await pool.query('DROP TABLE l2_memories CASCADE');
      await expect(authorized.getStats()).rejects.toThrow();
      await expect(authorized.getAdminMemoryPrivacySummary()).rejects.toThrow();
      await expect(authorized.listAdminMemories()).rejects.toThrow();
      await expect(authorized.getMemoriesByChannel('discord', 5)).rejects.toThrow();
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('hides stale projections and invalidates exact grant bindings after mutation', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const input = makeMemory({
        id: 'grant-bound-memory',
        provenance: { subjectContactId: 'contact-a' },
      });
      await store.insertMemory(input, DEFAULT_EMBEDDING);
      const classification = await store.getMemorySubjectClassification(input.id);
      expect(classification).toBeDefined();
      const grantBindings = [{
        memoryId: input.id,
        memoryRevision: classification!.memoryRevision,
        classifierVersion: classification!.classifierVersion,
        evidenceDigest: classification!.evidenceDigest,
      }];
      expect((await store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'detail', { grantBindings }),
        selector: { kind: 'detail', memoryId: input.id },
      })).total).toBe(1);

      await store.updateMemory(input.id, {
        text: 'revision changed',
        embedding: new Float32Array([0.1, 0.9, 0.1, 0.1]),
      });
      expect(await store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'detail', { grantBindings }),
        selector: { kind: 'detail', memoryId: input.id },
      })).toEqual({ memories: [], total: 0 });

      await pool.query(`
        UPDATE l2_memory_subject_classifications
        SET classifier_version = classifier_version + 1
        WHERE memory_id = $1
      `, [input.id]);
      expect((await store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'count'),
        selector: { kind: 'count' },
      })).total).toBe(0);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('hides internal derived artifacts from human subject authorization before counts and IDs', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      await store.insertMemory(makeMemory({
        id: 'subject-visible',
        provenance: { subjectContactId: 'contact-a' },
      }), DEFAULT_EMBEDDING);
      await store.insertMemory(makeMemory({
        id: 'subject-derived-internal',
        sourceRef: 'source:context_feedback|contact-a',
        tags: ['context_feedback'],
        provenance: { subjectContactId: 'contact-a' },
      }), DEFAULT_EMBEDDING);

      expect((await store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'count'),
        selector: { kind: 'count' },
      })).total).toBe(1);
      expect(await store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'detail'),
        selector: { kind: 'detail', memoryId: 'subject-derived-internal' },
      })).toEqual({ memories: [], total: 0 });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('preauthorizes every bulk target and mutates atomically without revealing inaccessible counts', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      await store.insertMemory(makeMemory({
        id: 'bulk-a',
        sensitivity: 'public',
        provenance: { subjectContactId: 'contact-a' },
      }), DEFAULT_EMBEDDING);
      await store.insertMemory(makeMemory({
        id: 'bulk-b',
        sensitivity: 'personal',
        provenance: { subjectContactId: 'contact-b' },
      }), DEFAULT_EMBEDDING);

      await expect(store.mutateAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'bulk_mutation'),
        memoryIds: ['bulk-a', 'bulk-b'],
        updates: { sensitivity: 'confidential' },
      })).rejects.toThrow('Memory subject authorization denied');
      expect((await store.getById('bulk-a'))?.sensitivity).toBe('public');
      expect((await store.getById('bulk-b'))?.sensitivity).toBe('personal');

      expect(await store.mutateAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'update'),
        memoryIds: ['bulk-a'],
        updates: {
          sensitivity: 'confidential',
          text: 'authorized update',
          embedding: new Float32Array([0.1, 0.9, 0.1, 0.1]),
        },
      })).toBe(1);
      expect(await store.getById('bulk-a')).toMatchObject({
        sensitivity: 'confidential',
        text: 'authorized update',
      });

      await pool.query('UPDATE l2_memories SET importance = 0.99 WHERE id = $1', ['bulk-a']);
      expect(await store.mutateAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'update'),
        memoryIds: ['bulk-a'],
        updates: { sensitivity: 'intimate' },
      })).toBe(1);
      const preservedSiblingWrite = await pool.query<{ importance: number; sensitivity: string }>(
        'SELECT importance, sensitivity FROM l2_memories WHERE id = $1',
        ['bulk-a'],
      );
      expect(preservedSiblingWrite.rows[0]).toMatchObject({
        importance: 0.99,
        sensitivity: 'intimate',
      });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps subject-authorized replacement writes atomic inside an existing transaction', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      await store.insertMemory(makeMemory({
        id: 'replace-a',
        provenance: { subjectContactId: 'contact-a' },
      }), DEFAULT_EMBEDDING);
      await store.insertMemory(makeMemory({
        id: 'replace-b',
        provenance: { subjectContactId: 'contact-b' },
      }), DEFAULT_EMBEDDING);

      await expect(store.persistAuthorizedMemoryWrite({
        authorization: subjectAuthorization('contact-a', 'bulk_mutation'),
        memory: makeMemory({
          id: 'replacement-denied',
          provenance: { subjectContactId: 'contact-a' },
        }),
        embedding: DEFAULT_EMBEDDING,
        supersededMemoryIds: ['replace-a', 'replace-b'],
      })).rejects.toThrow('Memory subject authorization denied');
      expect(await store.getById('replacement-denied')).toBeUndefined();
      expect((await store.getById('replace-a'))?.supersededBy).toBeUndefined();
      expect((await store.getById('replace-b'))?.supersededBy).toBeUndefined();

      await store.runInTransaction(async () => {
        await store.persistAuthorizedMemoryWrite({
          authorization: subjectAuthorization('contact-a', 'bulk_mutation'),
          memory: makeMemory({
            id: 'replacement-allowed',
            provenance: { subjectContactId: 'contact-a' },
          }),
          embedding: DEFAULT_EMBEDDING,
          supersededMemoryIds: ['replace-a'],
        });
      });
      expect((await store.getById('replace-a'))?.supersededBy).toBe('replacement-allowed');
      expect(await store.getById('replacement-allowed')).toBeDefined();

      await store.runInTransaction(async () => {
        await store.mutateAuthorizedMemorySubjects({
          authorization: subjectAuthorization('contact-a', 'update'),
          memoryIds: ['replacement-allowed'],
          updates: { sensitivity: 'confidential' },
        });
      });
      expect((await store.getById('replacement-allowed'))?.sensitivity).toBe('confidential');
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('authorizes soft-delete and restore checkpoints without exposing known inaccessible ids', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      await store.insertMemory(makeMemory({
        id: 'delete-authorized-a',
        provenance: { subjectContactId: 'contact-a' },
      }), DEFAULT_EMBEDDING);
      await store.insertMemory(makeMemory({
        id: 'delete-unauthorized-b',
        provenance: { subjectContactId: 'contact-b' },
      }), DEFAULT_EMBEDDING);

      expect(await store.softDeleteAuthorizedMemorySubject({
        authorization: subjectAuthorization('contact-a', 'update'),
        memoryId: 'delete-unauthorized-b',
      })).toBeNull();
      expect((await store.getById('delete-unauthorized-b'))?.deletedAt).toBeUndefined();

      const deleted = await store.softDeleteAuthorizedMemorySubject({
        authorization: subjectAuthorization('contact-a', 'update'),
        memoryId: 'delete-authorized-a',
        options: { deleteId: 'authorized-delete-version', deletedAt: 1_800_000_000_000 },
      });
      expect(deleted).toMatchObject({
        deleteId: 'authorized-delete-version',
        memoryId: 'delete-authorized-a',
        deletedAt: 1_800_000_000_000,
      });
      expect((await store.getById('delete-authorized-a'))?.deletedAt).toBe(1_800_000_000_000);

      expect(await store.undoAuthorizedMemorySubjectDelete({
        authorization: subjectAuthorization('contact-b', 'update'),
        deleteId: 'authorized-delete-version',
      })).toBeNull();
      expect((await store.getById('delete-authorized-a'))?.deletedAt).toBe(1_800_000_000_000);

      expect(await store.undoAuthorizedMemorySubjectDelete({
        authorization: subjectAuthorization('contact-a', 'update'),
        deleteId: 'authorized-delete-version',
        options: { restoredAt: 1_800_000_000_100 },
      })).toMatchObject({
        deleteId: 'authorized-delete-version',
        restoredAt: 1_800_000_000_100,
      });
      expect((await store.getById('delete-authorized-a'))?.deletedAt).toBeUndefined();
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('backfills historical rows in bounded resumable batches and records ambiguity without guessing', async () => {
    await withMemoryDatabase(async (pool) => {
      await ensurePostgresSchema(pool, POSTGRES_MEMORY_MIGRATIONS);
      for (const id of ['legacy-a', 'legacy-b', 'legacy-c']) {
        await seedMemoryRow(pool, makeMemory({ id }), [0.9, 0.1, 0.1, 0.1]);
      }
      await pool.query(`
        UPDATE l2_memories
        SET provenance_json = '{"subjectContactId":"contact-a","channelId":"room-a"}'::jsonb,
            scope_ref_kind = 'conversation', scope_ref_id = 'room-b'
        WHERE id = 'legacy-b'
      `);
      await pool.query(`
        UPDATE l2_memories
        SET provenance_json = '{"subjectContactId":"contact-c"}'::jsonb
        WHERE id = 'legacy-c'
      `);
      const store = await createPostgresMemoryStoreFromPool(pool, 4, { subjectBackfill: false });

      const first = await store.backfillMemorySubjectClassifications({ batchSize: 2, now: 1000 });
      expect(first).toMatchObject({
        state: 'processed',
        processedCount: 2,
        totalProcessedCount: 2,
        classifierVersion: MEMORY_SUBJECT_CLASSIFIER_VERSION,
      });
      expect(Object.keys(first).sort()).toEqual([
        'classifierVersion',
        'durationMs',
        'processedCount',
        'reasonCounts',
        'state',
        'totalProcessedCount',
      ]);

      const second = await store.backfillMemorySubjectClassifications({ batchSize: 2, now: 2000 });
      expect(second).toMatchObject({ state: 'processed', processedCount: 1, totalProcessedCount: 3 });
      const complete = await store.backfillMemorySubjectClassifications({ batchSize: 2, now: 3000 });
      expect(complete).toMatchObject({ state: 'complete', processedCount: 0, totalProcessedCount: 3 });

      expect(await store.getMemorySubjectClassification('legacy-b')).toMatchObject({
        subjectClass: 'ambiguous',
        status: 'current',
        subjectContactIds: ['contact-a'],
        reasonClass: 'conflicting_room_evidence',
      });
      expect(await store.getMemorySubjectClassification('legacy-c')).toMatchObject({
        subjectClass: 'single_contact',
        subjectContactIds: ['contact-c'],
      });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('finishes the resumable subject backfill before exposing a historical corpus', async () => {
    await withMemoryDatabase(async (pool) => {
      await ensurePostgresSchema(pool, POSTGRES_MEMORY_MIGRATIONS);
      await seedMemoryRow(pool, makeMemory({
        id: 'startup-backfill-memory',
        provenance: { subjectContactId: 'contact-a' },
      }), [0.9, 0.1, 0.1, 0.1]);
      await pool.query(`
        UPDATE l2_memories
        SET provenance_json = '{"subjectContactId":"contact-a"}'::jsonb
        WHERE id = 'startup-backfill-memory'
      `);

      const store = await createPostgresMemoryStoreFromPool(pool, 4);

      expect(await store.getMemorySubjectClassification('startup-backfill-memory')).toMatchObject({
        subjectClass: 'single_contact',
        status: 'current',
        subjectContactIds: ['contact-a'],
      });
      expect((await store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'detail'),
        selector: { kind: 'detail', memoryId: 'startup-backfill-memory' },
      })).total).toBe(1);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('re-attributes post-cutover memories and episodes, then resets the terminal subject checkpoint', async () => {
    await withMemoryDatabase(async (pool) => {
      await ensurePostgresSchema(pool, [
        ...POSTGRES_CONTACT_MIGRATIONS,
        ...POSTGRES_MEMORY_MIGRATIONS,
      ]);
      await pool.query(`
        INSERT INTO contacts (
          id, display_name, trust_level, relationship_type,
          emotional_baseline, first_seen, last_seen
        ) VALUES
          ('contact-current', 'Current contact', 'primary', 'partner', '{}'::jsonb, '2026-01-01', '2026-01-01')
      `);

      // Finish an empty-corpus checkpoint first. The historical row arrives
      // after that terminal checkpoint, reproducing the pg_dump/cutover gap.
      await createPostgresMemoryStoreFromPool(pool, 4);
      await seedMemoryRow(pool, makeMemory({
        id: 'late-cutover-memory',
        contactId: 'contact-before-cutover',
        scopeRef: { kind: 'contact', id: 'contact-before-cutover' },
      }), [0.9, 0.1, 0.1, 0.1]);
      await pool.query(`
        UPDATE l2_memories
        SET provenance_json = jsonb_build_object(
          'subjectContactId', 'contact-before-cutover',
          'subjectContactIds', jsonb_build_array('contact-before-cutover'),
          'routedContactId', 'contact-before-cutover'
        )
        WHERE id = 'late-cutover-memory'
      `);

      const episodicStore = createPostgresEpisodicStoreFromPool(pool, {
        now: () => new Date('2026-07-30T12:00:00.000Z'),
      });
      await episodicStore.createCompanionAuthoredEpisode({
        id: 'late-cutover-episode',
        threadId: 'thread-cutover',
        channelId: 'api:cutover',
        title: 'Historical cutover episode',
        landmark: 'A historical episode imported after the contact cutover.',
        startedAt: '2026-07-01T10:00:00.000Z',
        endedAt: '2026-07-01T10:10:00.000Z',
        participantContactIds: ['contact-before-cutover'],
        salience: { score: 0.5 },
        affect: { valence: 0, arousal: 0, dominance: 0.5, labels: ['neutral'] },
        themes: ['cutover'],
        spanRefs: [{ spanId: 'span-cutover', sessionId: 'api:cutover' }],
        artifactRefs: [],
        provenanceRefs: [],
      });

      const beforeStore = await createPostgresMemoryStoreFromPool(pool, 4);
      expect(beforeStore.getStartupMemorySubjectClassificationCoverage?.()).toMatchObject({
        totalMemoryCount: 1,
        currentClassificationCount: 0,
        missingCurrentClassificationCount: 1,
      });
      const before = createSubjectAuthorizedMemoryStore(beforeStore, {
        viewerContactId: 'contact-current',
      });
      await expect(before.countActiveMemories()).resolves.toBe(0);
      await expect(createSubjectAuthorizedEpisodicStore(episodicStore, {
        viewerContactId: 'contact-current',
      }).listEpisodes()).resolves.toEqual([]);

      const dryRun = await reattributePostgresMemorySubjects(pool, {
        mappings: [{ fromContactId: 'contact-before-cutover', toContactId: 'contact-current' }],
        dryRun: true,
        embeddingDims: 4,
        now: new Date('2026-07-30T13:00:00.000Z'),
      });
      expect(dryRun).toMatchObject({
        dryRun: true,
        plannedMemoryUpdates: 1,
        plannedEpisodeUpdates: 1,
        updatedMemories: 0,
        updatedEpisodes: 0,
        backfill: null,
      });

      const applied = await reattributePostgresMemorySubjects(pool, {
        mappings: [{ fromContactId: 'contact-before-cutover', toContactId: 'contact-current' }],
        dryRun: false,
        embeddingDims: 4,
        now: new Date('2026-07-30T13:00:00.000Z'),
      });
      expect(applied).toMatchObject({
        dryRun: false,
        plannedMemoryUpdates: 1,
        plannedEpisodeUpdates: 1,
        updatedMemories: 1,
        updatedEpisodes: 1,
        backfill: {
          state: 'complete',
          classifierVersion: MEMORY_SUBJECT_CLASSIFIER_VERSION,
        },
      });

      const repairedStore = await createPostgresMemoryStoreFromPool(pool, 4);
      expect(repairedStore.getStartupMemorySubjectClassificationCoverage?.()).toMatchObject({
        totalMemoryCount: 1,
        currentClassificationCount: 1,
        missingCurrentClassificationCount: 0,
      });
      await expect(repairedStore.getMemorySubjectClassification('late-cutover-memory'))
        .resolves.toMatchObject({
          status: 'current',
          subjectClass: 'single_contact',
          subjectContactIds: ['contact-current'],
        });
      await expect(createSubjectAuthorizedMemoryStore(repairedStore, {
        viewerContactId: 'contact-current',
      }).countActiveMemories()).resolves.toBe(1);
      await expect(createSubjectAuthorizedEpisodicStore(episodicStore, {
        viewerContactId: 'contact-current',
      }).listEpisodes()).resolves.toEqual([
        expect.objectContaining({
          id: 'late-cutover-episode',
          participantContactIds: ['contact-current'],
        }),
      ]);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps private ICP memories isolated across three companion schemas', async () => {
    if (!harness) throw new Error('Postgres integration harness is not available');
    const database = await harness.createDatabase();
    const admin = createPostgresPool(database.databaseUrl, { max: 1, allowExitOnIdle: true });
    const poolA = createPostgresPool(database.databaseUrl, {
      schema: 'companion_a',
      max: 1,
      allowExitOnIdle: true,
    });
    const poolB = createPostgresPool(database.databaseUrl, {
      schema: 'companion_b',
      max: 1,
      allowExitOnIdle: true,
    });
    const poolC = createPostgresPool(database.databaseUrl, {
      schema: 'companion_c',
      max: 1,
      allowExitOnIdle: true,
    });
    try {
      await admin.query('CREATE SCHEMA companion_a');
      await admin.query('CREATE SCHEMA companion_b');
      await admin.query('CREATE SCHEMA companion_c');
      const storeA = await createPostgresMemoryStoreFromPool(poolA, 4);
      const storeB = await createPostgresMemoryStoreFromPool(poolB, 4);
      const storeC = await createPostgresMemoryStoreFromPool(poolC, 4);
      const privateSessionRef = 'private-icp-session-ab';
      await storeA.insertMemory(makeMemory({
        id: 'same-memory-id',
        text: 'alphaprivateunique participant marker',
        sourceRef: `session:${privateSessionRef}`,
        sourceType: 'turn',
        provenance: { sessionId: privateSessionRef, subjectContactId: 'contact-a' },
      }), DEFAULT_EMBEDDING);
      await storeB.insertMemory(makeMemory({
        id: 'same-memory-id',
        text: 'betaprivateunique participant marker',
        sourceRef: `session:${privateSessionRef}`,
        sourceType: 'turn',
        provenance: { sessionId: privateSessionRef, subjectContactId: 'contact-b' },
      }), DEFAULT_EMBEDDING);

      await expect(storeA.getById('same-memory-id')).resolves.toMatchObject({
        text: 'alphaprivateunique participant marker',
      });
      await expect(storeB.getById('same-memory-id')).resolves.toMatchObject({
        text: 'betaprivateunique participant marker',
      });
      await expect(storeC.getById('same-memory-id')).resolves.toBeUndefined();
      await expect(storeA.searchByText('betaprivateunique', 10)).resolves.toEqual([]);
      await expect(storeB.searchByText('alphaprivateunique', 10)).resolves.toEqual([]);
      await expect(storeC.searchByText('alphaprivateunique', 10)).resolves.toEqual([]);
      await expect(Promise.all([
        storeA.countActiveMemories(),
        storeB.countActiveMemories(),
        storeC.countActiveMemories(),
      ])).resolves.toEqual([1, 1, 0]);
      expect((await storeA.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'count'),
        selector: { kind: 'count' },
      })).total).toBe(1);
      expect((await storeB.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'count'),
        selector: { kind: 'count' },
      })).total).toBe(0);
      expect((await storeB.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-b', 'count'),
        selector: { kind: 'count' },
      })).total).toBe(1);
      expect((await storeC.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'count'),
        selector: { kind: 'count' },
      })).total).toBe(0);
    } finally {
      await Promise.all([
        admin.end(),
        poolA.end(),
        poolB.end(),
        poolC.end(),
      ]);
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('invalidates contact subjects transactionally on merge and delete', async () => {
    await withMemoryDatabase(async (pool) => {
      const databaseUrl = pool.options.connectionString;
      if (!databaseUrl) throw new Error('Postgres test pool is missing its connection string');
      const memoryStore = await createPostgresMemoryStoreFromPool(pool, 4);
      const contactStore = await createPostgresContactStore(databaseUrl, undefined, { pool });
      const source = await contactStore.upsert({
        id: '00000000-0000-4000-8000-000000000001',
        displayName: 'Source',
        trustLevel: 'regular',
      });
      const target = await contactStore.upsert({
        id: '00000000-0000-4000-8000-000000000002',
        displayName: 'Target',
        trustLevel: 'regular',
      });
      await memoryStore.insertMemory(makeMemory({
        id: 'merge-subject-memory',
        provenance: { subjectContactId: source.id },
      }), DEFAULT_EMBEDDING);

      expect(await contactStore.mergeContacts(source.id, target.id)).toBe(true);
      expect(await memoryStore.getMemorySubjectClassification('merge-subject-memory')).toMatchObject({
        status: 'invalidated',
      });
      expect((await memoryStore.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization(source.id, 'count'),
        selector: { kind: 'count' },
      })).total).toBe(0);

      await memoryStore.backfillMemorySubjectClassifications({ resetCheckpoint: true });
      // bead psfn-framework-qgqw.6 (adjudication R10.3): a merge now archives the
      // source instead of hard-deleting it, so the merged-away contact survives
      // as a valid historical subject. Its subject memory therefore reclassifies
      // as bound to that (archived) contact — "memories persist as grayed-out
      // history" — rather than becoming an unknown_subject_contact ambiguity that
      // only arose because the old merge destroyed the source row.
      expect(await memoryStore.getMemorySubjectClassification('merge-subject-memory')).toMatchObject({
        subjectClass: 'single_contact',
        status: 'current',
        reasonClass: 'explicit_single_subject',
      });

      await memoryStore.insertMemory(makeMemory({
        id: 'delete-subject-memory',
        provenance: { subjectContactId: target.id },
      }), DEFAULT_EMBEDDING);
      expect(await contactStore.deleteContact(target.id)).toBe(true);
      expect(await memoryStore.getMemorySubjectClassification('delete-subject-memory')).toMatchObject({
        status: 'invalidated',
      });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('counts an access without waiting for a memory that another transaction is changing', async () => {
    await withMemoryDatabase(async (pool) => {
      const memoryStore = await createPostgresMemoryStoreFromPool(pool, 4);
      const memoryIds = ['changing-memory', 'referenced-memory', 'untouched-memory'];
      for (const id of memoryIds) {
        await memoryStore.insertMemory(
          makeMemory({ id, provenance: { subjectContactId: 'contact-a' } }),
          DEFAULT_EMBEDDING,
        );
      }
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        // As a contact merge does, and as the foreign key of a new link does.
        await other.query("UPDATE l2_memories SET contact_id = 'contact-b' WHERE id = 'changing-memory'");
        await other.query("SELECT 1 FROM l2_memories WHERE id = 'referenced-memory' FOR KEY SHARE");

        await expect(memoryStore.recordAuthorizedMemoryAccess({
          authorization: subjectAuthorization('contact-a', 'update'),
          memoryIds,
          accessedAt: 1_700_000_100_000,
        })).resolves.toBe(2);
      } finally {
        await other.query('ROLLBACK');
        other.release();
      }

      expect((await memoryStore.getByIds(memoryIds)).map(({ id, accessCount }) => [id, accessCount])).toEqual([
        ['changing-memory', 0],
        ['referenced-memory', 1],
        ['untouched-memory', 1],
      ]);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it.each(['merge', 'delete'] as const)(
    'reloads the locked SQL row before an access-stat update after contact %s',
    async (operation) => {
      await withMemoryDatabase(async (pool) => {
        const databaseUrl = pool.options.connectionString;
        if (!databaseUrl) throw new Error('Postgres test pool is missing its connection string');
        const memoryStore = await createPostgresMemoryStoreFromPool(pool, 4);
        const contactStore = await createPostgresContactStore(databaseUrl, undefined, { pool });
        const source = await contactStore.upsert({
          id: '00000000-0000-4000-8000-000000000011',
          displayName: 'Access Source',
          trustLevel: 'regular',
        });
        const target = await contactStore.upsert({
          id: '00000000-0000-4000-8000-000000000012',
          displayName: 'Access Target',
          trustLevel: 'regular',
        });
        const memoryId = `access-after-${operation}`;
        await memoryStore.insertMemory(makeMemory({
          id: memoryId,
          contactId: source.id,
          provenance: { subjectContactId: source.id },
        }), DEFAULT_EMBEDDING);

        if (operation === 'merge') {
          expect(await contactStore.mergeContacts(source.id, target.id)).toBe(true);
        } else {
          expect(await contactStore.deleteContact(source.id)).toBe(true);
        }
        await memoryStore.updateMemory(memoryId, { lastAccessed: 1_800_000_000_000, accessCount: 7 });

        const row = await pool.query<{
          contact_id: string | null;
          last_accessed: string;
          access_count: number;
          status: string;
          subject_class: string;
          retired_subject_count: string;
        }>(`
          SELECT memory.contact_id, memory.last_accessed, memory.access_count,
                 classification.status, classification.subject_class,
                 COUNT(subject_contact.contact_id) FILTER (
                   WHERE subject_contact.contact_id = $2
                 ) AS retired_subject_count
          FROM l2_memories memory
          JOIN l2_memory_subject_classifications classification ON classification.memory_id = memory.id
          LEFT JOIN l2_memory_subject_contacts subject_contact ON subject_contact.memory_id = memory.id
          WHERE memory.id = $1
          GROUP BY memory.id, classification.memory_id
        `, [memoryId, source.id]);
        expect(row.rows[0]).toMatchObject({
          contact_id: operation === 'merge' ? target.id : null,
          last_accessed: '1800000000000',
          access_count: 7,
        });
        // bead psfn-framework-qgqw.6 (adjudication R10.3): a merge archives the
        // source rather than hard-deleting it, so the merged-away contact
        // survives as a valid historical subject — its subject memory stays bound
        // to that (archived) contact (single_contact, link retained). The delete
        // verb still destroys the source row, so its subject reclassifies to an
        // unknown-contact ambiguity with the source link retired.
        expect(row.rows[0]).toMatchObject(
          operation === 'merge'
            ? { status: 'current', subject_class: 'single_contact', retired_subject_count: '1' }
            : { status: 'current', subject_class: 'ambiguous', retired_subject_count: '0' },
        );
      });
    },
    INTEGRATION_TIMEOUT_MS,
  );

  it.each(['merge', 'delete'] as const)(
    'serializes subject contact validation against concurrent contact %s',
    async (operation) => {
      await withMemoryDatabase(async (pool) => {
        const databaseUrl = pool.options.connectionString;
        if (!databaseUrl) throw new Error('Postgres test pool is missing its connection string');
        const memoryStore = await createPostgresMemoryStoreFromPool(pool, 4);
        const contactStore = await createPostgresContactStore(databaseUrl, undefined, { pool });
        const source = await contactStore.upsert({
          id: '00000000-0000-4000-8000-000000000021',
          displayName: 'Concurrent Source',
          trustLevel: 'regular',
        });
        const target = await contactStore.upsert({
          id: '00000000-0000-4000-8000-000000000022',
          displayName: 'Concurrent Target',
          trustLevel: 'regular',
        });
        const memory = makeMemory({
          id: `concurrent-${operation}`,
          provenance: { subjectContactId: source.id },
        });
        await memoryStore.insertMemory(memory, DEFAULT_EMBEDDING);
        const revision = await pool.query<{ authorization_revision: string }>(
          'SELECT authorization_revision FROM l2_memories WHERE id = $1',
          [memory.id],
        );
        const classifier = await pool.connect();
        try {
          await classifier.query('BEGIN');
          await persistMemorySubjectProjection(
            classifier,
            memory,
            Number(revision.rows[0]?.authorization_revision),
            DEFAULT_EMBEDDING,
          );
          let settled = false;
          const mutation = (operation === 'merge'
            ? contactStore.mergeContacts(source.id, target.id)
            : contactStore.deleteContact(source.id)).then((value) => {
            settled = true;
            return value;
          });
          await new Promise(resolve => setTimeout(resolve, 50));
          expect(settled).toBe(false);
          await classifier.query('COMMIT');
          expect(await mutation).toBe(true);
        } catch (error) {
          await classifier.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          classifier.release();
        }

        const projection = await pool.query<{ current_projection_count: string }>(`
          SELECT COUNT(*) AS current_projection_count
          FROM l2_memory_subject_classifications classification
          JOIN l2_memories memory ON memory.id = classification.memory_id
          JOIN l2_memory_subject_contacts subject_contact ON subject_contact.memory_id = memory.id
          WHERE memory.id = $1
            AND classification.status = 'current'
            AND classification.memory_revision = memory.authorization_revision
            AND subject_contact.contact_id = $2
        `, [memory.id, source.id]);
        expect(projection.rows[0]?.current_projection_count).toBe('0');
      });
    },
    INTEGRATION_TIMEOUT_MS,
  );

  it('invalidates the subject projection in the same transaction as direct evidence mutation', async () => {
    await withMemoryDatabase(async (pool) => {
      await ensurePostgresSchema(pool, POSTGRES_MEMORY_MIGRATIONS);
      const seededMemory = makeMemory({ id: 'subject-trigger-memory' });
      await seedMemoryRow(pool, seededMemory, [0.9, 0.1, 0.1, 0.1]);
      const digest = 'a'.repeat(64);
      await pool.query(
        'UPDATE l2_memories SET subject_evidence_digest = $2 WHERE id = $1',
        [seededMemory.id, digest],
      );
      await pool.query(`
        INSERT INTO l2_memory_subject_classifications (
          memory_id, subject_class, status, classifier_version, memory_revision,
          evidence_digest, evidence_json, reason_class, classified_at, updated_at
        ) VALUES ($1, 'single_contact', 'current', 1, 1, $2, '["explicit_subject_contact"]',
          'classified', 100, 100)
      `, [seededMemory.id, digest]);

      await pool.query('BEGIN');
      await pool.query('UPDATE l2_memories SET text = $2 WHERE id = $1', [
        seededMemory.id,
        'subject evidence changed',
      ]);
      const inside = await pool.query<{
        authorization_revision: string;
        subject_evidence_digest: string | null;
        status: string;
      }>(`
        SELECT m.authorization_revision, m.subject_evidence_digest, c.status
        FROM l2_memories m
        JOIN l2_memory_subject_classifications c ON c.memory_id = m.id
        WHERE m.id = $1
      `, [seededMemory.id]);
      expect(inside.rows[0]).toEqual({
        authorization_revision: '2',
        subject_evidence_digest: null,
        status: 'invalidated',
      });
      await pool.query('ROLLBACK');

      const rolledBack = await pool.query<{
        authorization_revision: string;
        subject_evidence_digest: string;
        status: string;
      }>(`
        SELECT m.authorization_revision, m.subject_evidence_digest, c.status
        FROM l2_memories m
        JOIN l2_memory_subject_classifications c ON c.memory_id = m.id
        WHERE m.id = $1
      `, [seededMemory.id]);
      expect(rolledBack.rows[0]).toEqual({
        authorization_revision: '1',
        subject_evidence_digest: digest,
        status: 'current',
      });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('initializes the supported schema and hydrates seeded rows from postgres', async () => {
    await withMemoryDatabase(async (pool) => {
      await ensurePostgresSchema(pool, POSTGRES_MEMORY_MIGRATIONS);

      const schemaTables = await pool.query<{ table_name: string }>(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = current_schema()
          AND table_name IN ('l2_memories', 'l2_memory_embeddings')
        ORDER BY table_name
      `);
      expect(schemaTables.rows.map(row => row.table_name)).toEqual(['l2_memories']);

      const embeddingColumn = await pool.query<{ column_name: string; data_type: string; udt_name: string }>(`
        SELECT column_name, data_type, udt_name
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'l2_memories'
          AND column_name = 'embedding'
      `);
      expect(embeddingColumn.rows).toHaveLength(1);
      expect(embeddingColumn.rows[0]).toMatchObject({
        column_name: 'embedding',
        data_type: 'USER-DEFINED',
        udt_name: 'vector',
      });

      const seededMemory = makeMemory({
        id: 'seeded-memory',
        text: 'Seeded memory for postgres hydration',
        sourceRef: 'seed:postgres',
        extractedAt: 1_700_000_100_000,
        lastAccessed: 1_700_000_100_000,
        tags: ['hydration', 'postgres'],
      });
      await seedMemoryRow(pool, seededMemory, [0.9, 0.1, 0.1, 0.1]);

      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      expect(await store.getById(seededMemory.id)).toMatchObject({
        id: seededMemory.id,
        text: seededMemory.text,
        sourceRef: seededMemory.sourceRef,
      });

      const textSearch = await store.searchByText('hydration', 10);
      expect(textSearch).toHaveLength(1);
      expect(textSearch[0]).toMatchObject({
        id: seededMemory.id,
        text: seededMemory.text,
      });

      const embeddingSearch = await store.searchByEmbedding(DEFAULT_EMBEDDING, 0.99, 10, undefined, { authorization: 'bypass-system-internal' });
      expect(embeddingSearch).toHaveLength(1);
      expect(embeddingSearch[0]).toMatchObject({
        id: seededMemory.id,
        text: seededMemory.text,
      });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('persists insert, update, retrieval, and soft delete flows to postgres', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const memory = makeMemory({
        id: 'write-memory',
        text: 'Write path memory for postgres persistence',
        sourceRef: 'api:test:write',
        extractedAt: 1_700_000_200_000,
        lastAccessed: 1_700_000_200_000,
        tags: ['write', 'postgres'],
      });

      await store.insertMemory(memory, DEFAULT_EMBEDDING);

      const inserted = await pool.query<{
        id: string;
        text: string;
        salience: number;
        deleted_at: number | null;
        embedding: string | null;
      }>('SELECT id, text, salience, deleted_at, embedding::text AS embedding FROM l2_memories WHERE id = $1', [memory.id]);
      expect(inserted.rows).toHaveLength(1);
      expect(inserted.rows[0]).toMatchObject({
        id: memory.id,
        text: memory.text,
        deleted_at: null,
      });
      expect(inserted.rows[0]?.embedding).toBe('[0.9,0.1,0.1,0.1]');

      expect(await store.getById(memory.id)).toMatchObject({
        id: memory.id,
        text: memory.text,
      });
      const searchResults = await store.searchByEmbedding(DEFAULT_EMBEDDING, 0.99, 10, undefined, { authorization: 'bypass-system-internal' });
      expect(searchResults).toHaveLength(1);
      expect(searchResults[0]).toMatchObject({
        id: memory.id,
        text: memory.text,
      });

      await store.updateMemory(memory.id, {
        salience: 0.95,
        contactId: 'contact-123',
      });

      const updated = await pool.query<{
        salience: number;
        contact_id: string | null;
      }>('SELECT salience, contact_id FROM l2_memories WHERE id = $1', [memory.id]);
      expect(updated.rows).toHaveLength(1);
      expect(updated.rows[0]).toMatchObject({
        salience: 0.95,
        contact_id: 'contact-123',
      });

      const deleteVersion = await store.softDeleteMemory(memory.id, {
        deleteId: 'delete-version-123',
        deletedBy: 'integration-test',
        reason: 'cleanup',
      });
      expect(deleteVersion).toMatchObject({
        deleteId: 'delete-version-123',
        memoryId: memory.id,
        deletedBy: 'integration-test',
        deleteReason: 'cleanup',
      });

      const deleted = await pool.query<{
        deleted_at: number | null;
        deleted_by: string | null;
        delete_reason: string | null;
      }>('SELECT deleted_at, deleted_by, delete_reason FROM l2_memories WHERE id = $1', [memory.id]);
      expect(deleted.rows).toHaveLength(1);
      expect(deleted.rows[0]?.deleted_at).not.toBeNull();
      expect(Number(deleted.rows[0]?.deleted_at)).toBeGreaterThan(0);
      expect(deleted.rows[0]).toMatchObject({
        deleted_by: 'integration-test',
        delete_reason: 'cleanup',
      });

      const deleteVersionRows = await pool.query<{
        delete_id: string;
        memory_id: string;
        deleted_by: string | null;
        delete_reason: string | null;
      }>('SELECT delete_id, memory_id, deleted_by, delete_reason FROM l2_memory_delete_versions WHERE delete_id = $1', ['delete-version-123']);
      expect(deleteVersionRows.rows).toHaveLength(1);
      expect(deleteVersionRows.rows[0]).toMatchObject({
        delete_id: 'delete-version-123',
        memory_id: memory.id,
        deleted_by: 'integration-test',
        delete_reason: 'cleanup',
      });

      expect(await store.countActiveMemories()).toBe(0);
      expect(await store.getById(memory.id)).toMatchObject({
        id: memory.id,
        deletedBy: 'integration-test',
      });
      expect(await store.searchByEmbedding(DEFAULT_EMBEDDING, 0.99, 10, undefined, { authorization: 'bypass-system-internal' })).toHaveLength(0);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('rejects legacy embedding tables before startup', async () => {
    await withMemoryDatabase(async (pool) => {
      await pool.query(`
        CREATE TABLE l2_memory_embeddings (
          memory_id TEXT PRIMARY KEY,
          embedding DOUBLE PRECISION[] NOT NULL
        )
      `);

      await expect(createPostgresMemoryStoreFromPool(pool, 4)).rejects.toThrow(
        'Unsupported PostgreSQL memory schema detected: l2_memory_embeddings is no longer used',
      );
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('rejects schemas missing l2_memories.embedding before startup', async () => {
    await withMemoryDatabase(async (pool) => {
      await ensurePostgresSchema(pool, POSTGRES_MEMORY_MIGRATIONS);
      await pool.query('ALTER TABLE l2_memories DROP COLUMN embedding');

      await expect(createPostgresMemoryStoreFromPool(pool, 4)).rejects.toThrow(
        'PostgreSQL memory schema is missing l2_memories.embedding',
      );
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('upgrades legacy array embedding schemas during migration', async () => {
    await withMemoryDatabase(async (pool) => {
      await ensurePostgresSchema(pool, POSTGRES_MEMORY_MIGRATIONS);
      await pool.query('ALTER TABLE l2_memories ALTER COLUMN embedding TYPE DOUBLE PRECISION[] USING ARRAY[0.1, 0.2, 0.3, 0.4]');

      const legacyMemory = makeMemory({
        id: 'legacy-array-memory',
        text: 'Legacy array embedding memory',
        sourceRef: 'legacy:array',
        extractedAt: 1_700_000_300_000,
        lastAccessed: 1_700_000_300_000,
        tags: ['legacy', 'array'],
      });
      const legacyInsertSql = [
        'INSERT INTO l2_memories (',
        '  id, text, type, importance, confidence, emotional_valence, formation_vad, salience,',
        '  salience_decay_anchor_at, source_ref, extracted_at, last_accessed, access_count, superseded_by, tags,',
        '  scope_ref_kind, scope_ref_id, scope_ref_label, scope_tags, provenance_refs,',
        '  retention_class, sensitivity, consent_flags, contact_id, deleted_at, deleted_by,',
        '  delete_reason, embedding',
        ') VALUES (',
        '  $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28',
        ')',
      ].join('\n');
      await pool.query(legacyInsertSql, [
        legacyMemory.id,
        legacyMemory.text,
        legacyMemory.type,
        legacyMemory.importance,
        legacyMemory.confidence,
        legacyMemory.emotionalValence,
        encodeJsonValue(legacyMemory.formationVAD),
        legacyMemory.salience,
        legacyMemory.salienceDecayAnchorAt ?? legacyMemory.lastAccessed,
        legacyMemory.sourceRef,
        legacyMemory.extractedAt,
        legacyMemory.lastAccessed,
        legacyMemory.accessCount,
        legacyMemory.supersededBy ?? null,
        encodeJsonValue(legacyMemory.tags),
        legacyMemory.scopeRef?.kind ?? null,
        legacyMemory.scopeRef?.id ?? null,
        legacyMemory.scopeRef?.label ?? null,
        encodeJsonValue(legacyMemory.scopeTags ?? []),
        encodeJsonValue(legacyMemory.provenanceRefs ?? []),
        legacyMemory.retentionClass ?? null,
        legacyMemory.sensitivity,
        encodeJsonValue(legacyMemory.consentFlags ?? {}),
        legacyMemory.contactId ?? null,
        legacyMemory.deletedAt ?? null,
        legacyMemory.deletedBy ?? null,
        legacyMemory.deleteReason ?? null,
        [0.9, 0.1, 0.1, 0.1],
      ]);

      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const embeddingColumnSql = [
        'SELECT data_type, udt_name',
        'FROM information_schema.columns',
        'WHERE table_schema = current_schema()',
        "  AND table_name = 'l2_memories'",
        "  AND column_name = 'embedding'",
      ].join('\n');
      const embeddingColumn = await pool.query<{ data_type: string; udt_name: string }>(embeddingColumnSql);
      expect(embeddingColumn.rows).toHaveLength(1);
      expect(embeddingColumn.rows[0]).toMatchObject({
        data_type: 'USER-DEFINED',
        udt_name: 'vector',
      });

      const embeddingSearch = await store.searchByEmbedding(DEFAULT_EMBEDDING, 0.99, 10, undefined, { authorization: 'bypass-system-internal' });
      expect(embeddingSearch).toHaveLength(1);
      expect(embeddingSearch[0]).toMatchObject({
        id: legacyMemory.id,
        text: legacyMemory.text,
      });
    });
  }, INTEGRATION_TIMEOUT_MS);
  it('fails closed when pgvector extension is unavailable', async () => {
    const plainHarness = await startPostgresTestHarness({ image: DEFAULT_POSTGRES_TEST_IMAGE });
    try {
      const database = await plainHarness.createDatabase();
      const pool = createPostgresPool(database.databaseUrl, {
        applicationName: 'psfn-memory-integration-missing-vector',
        allowExitOnIdle: true,
        max: 1,
      });
      try {
        await expect(createPostgresMemoryStoreFromPool(pool, 4)).rejects.toThrow(/extension .*vector|could not open extension control file/i);
      } finally {
        await pool.end();
      }
    } finally {
      await plainHarness.stop();
    }
  }, INTEGRATION_TIMEOUT_MS);
});

describe('postgres memory store ANN embedding search (a27w.2)', () => {
  const QUERY_VECTOR = new Float32Array([1, 0, 0, 0]);

  function embeddingLiteral(vector: readonly number[]): string {
    return `[${vector.join(',')}]`;
  }

  // Fast direct-SQL seed of unclassified rows whose embeddings crowd the query
  // vector. They are excluded from every subject's authorized set (no current
  // classification) yet dominate the nearest-neighbour horizon, so a filtered ANN
  // scan must look past them to reach authorized rows farther out in the space.
  async function bulkSeedNearMemories(pool: Pool, count: number): Promise<void> {
    await pool.query(`
      INSERT INTO l2_memories (
        id, text, type, importance, confidence, emotional_valence, salience,
        source_ref, source_type, extracted_at, last_accessed, access_count,
        sensitivity, embedding
      )
      SELECT
        'near-' || g, 'near neighbour ' || g, 'semantic', 0.5, 0.5, 0, 0.5,
        'seed:near', 'unknown', 1700000000000, 1700000000000, 0, 'personal',
        ('[1,' || (g::float / 1000000) || ',0,0]')::vector
      FROM generate_series(1, $1) g
    `, [count]);
  }

  // EXPLAIN under the ANN GUCs. enable_sort/enable_seqscan are disabled so the
  // only way to satisfy `ORDER BY embedding <=> q` is an index that provides that
  // ordering — for the vector distance that is exclusively the HNSW ANN index.
  // This deterministically proves the query SHAPE is served by the index (a
  // mismatched ORDER BY expression could not be, and the index name would be
  // absent). At production corpus scale the planner selects the same HNSW scan by
  // cost, which is the sublinear retrieval this bead adds; on the tiny test
  // corpus a plain sort would otherwise win, hence the forced ordered path.
  async function explainPlan(pool: Pool, sql: string, params: readonly unknown[]): Promise<string> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      await client.query('SET LOCAL enable_sort = off');
      await client.query(`SELECT set_config('hnsw.ef_search', '200', true)`);
      await client.query(`SELECT set_config('hnsw.iterative_scan', 'strict_order', true)`);
      const explained = await client.query(`EXPLAIN (FORMAT JSON) ${sql}`, [...params]);
      await client.query('COMMIT');
      return JSON.stringify(explained.rows);
    } finally {
      client.release();
    }
  }

  it('creates the HNSW cosine ANN index for the runtime embedding dimension', async () => {
    await withMemoryDatabase(async (pool) => {
      await createPostgresMemoryStoreFromPool(pool, 4, { awaitAnnIndexBuild: true });
      const index = await pool.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = $1 AND schemaname = current_schema()`,
        [l2EmbeddingAnnIndexName(4)],
      );
      expect(index.rows).toHaveLength(1);
      expect(index.rows[0]?.indexdef).toContain('USING hnsw');
      expect(index.rows[0]?.indexdef).toContain('vector_cosine_ops');
      expect(index.rows[0]?.indexdef).toContain('::vector(4)');
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('EXPLAIN shows raw semantic search using the HNSW ANN index', async () => {
    await withMemoryDatabase(async (pool) => {
      await createPostgresMemoryStoreFromPool(pool, 4, { awaitAnnIndexBuild: true });
      await bulkSeedNearMemories(pool, 500);
      await pool.query('ANALYZE l2_memories');
      const orderExpr = embeddingAnnOrderExpression('embedding', '$1', 4);
      const sql = `
        SELECT id, 1 - (embedding <=> $1::vector) AS similarity
        FROM l2_memories
        WHERE embedding IS NOT NULL
          AND vector_dims(embedding) = 4
          AND superseded_by IS NULL
          AND deleted_at IS NULL
          AND 1 - (embedding <=> $1::vector) >= $2
        ORDER BY ${orderExpr} ASC
        LIMIT $3
      `;
      const plan = await explainPlan(pool, sql, [embeddingLiteral([...QUERY_VECTOR]), -1, 200]);
      expect(plan).toContain(l2EmbeddingAnnIndexName(4));
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('EXPLAIN shows subject-authorized semantic search using the HNSW ANN index', async () => {
    await withMemoryDatabase(async (pool) => {
      await createPostgresMemoryStoreFromPool(pool, 4, { awaitAnnIndexBuild: true });
      await bulkSeedNearMemories(pool, 500);
      await pool.query('ANALYZE l2_memories');
      const embeddingParam = '$1';
      const thresholdParam = '$2';
      const authorization = subjectAuthorization('contact-a', 'embedding');
      const predicate = buildMemorySubjectAuthorizationPredicate(authorization, {
        memoryAlias: 'memory',
        firstParameter: 3,
      });
      const where = [
        'memory.superseded_by IS NULL',
        'memory.deleted_at IS NULL',
        'memory.embedding IS NOT NULL',
        'vector_dims(memory.embedding) = 4',
        `1 - (memory.embedding <=> ${embeddingParam}::vector) >= ${thresholdParam}`,
        predicate.sql,
      ].join('\n AND ');
      const orderExpr = embeddingAnnOrderExpression('memory.embedding', embeddingParam, 4);
      const values: unknown[] = [embeddingLiteral([...QUERY_VECTOR]), -1, ...predicate.values];
      const sql = `
        WITH authorized AS MATERIALIZED (
          SELECT ${MEMORY_SUBJECT_METADATA_SELECT_COLUMNS}, 1 - (memory.embedding <=> ${embeddingParam}::vector) AS similarity
          FROM l2_memories memory
          WHERE ${where}
          ORDER BY ${orderExpr} ASC
          LIMIT $${values.length + 1}
        )
        SELECT page.*, totals.authorized_total
        FROM (SELECT COUNT(*) AS authorized_total FROM authorized) totals
        LEFT JOIN LATERAL (
          SELECT * FROM authorized
          ORDER BY similarity DESC, salience DESC, extracted_at DESC, id DESC
          LIMIT $${values.length + 2}
          OFFSET $${values.length + 3}
        ) page ON TRUE
      `;
      const plan = await explainPlan(pool, sql, [...values, 200, 50, 0]);
      expect(plan).toContain(l2EmbeddingAnnIndexName(4));
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('renames the ANN index per dimension and drops the stale sibling on an embeddingDims change', async () => {
    await withMemoryDatabase(async (pool) => {
      // Build at dims=4 on a fresh (empty) corpus.
      await createPostgresMemoryStoreFromPool(pool, 4, {
        awaitAnnIndexBuild: true,
        subjectBackfill: false,
      });
      const afterFirst = await pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
          WHERE schemaname = current_schema()
            AND tablename = 'l2_memories'
            AND indexname LIKE 'idx_l2_memories_embedding_hnsw_cosine%'`,
      );
      const firstNames = afterFirst.rows.map(row => row.indexname);
      expect(firstNames).toContain(l2EmbeddingAnnIndexName(4));

      // Operator raises the config-owned embeddingDims. Reopen at dims=8.
      await createPostgresMemoryStoreFromPool(pool, 8, {
        awaitAnnIndexBuild: true,
        subjectBackfill: false,
      });
      const afterSecond = await pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
          WHERE schemaname = current_schema()
            AND tablename = 'l2_memories'
            AND indexname LIKE 'idx_l2_memories_embedding_hnsw_cosine%'`,
      );
      const secondNames = afterSecond.rows.map(row => row.indexname);
      // New dimension's index exists...
      expect(secondNames).toContain(l2EmbeddingAnnIndexName(8));
      // ...and the stale dims=4 sibling was dropped, not silently kept.
      expect(secondNames).not.toContain(l2EmbeddingAnnIndexName(4));
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('isolates stale-dimension vectors while indexing and searching the active dimension', async () => {
    await withMemoryDatabase(async (pool) => {
      // Bootstrap the schema (and the valid dims=4 ANN index) on a fresh DB.
      await createPostgresMemoryStoreFromPool(pool, 4, {
        awaitAnnIndexBuild: true,
        subjectBackfill: false,
      });
      // Seed a dimension-4 embedding, then reopen at vector(8). The active index
      // must exclude the stale row instead of failing its cast.
      await pool.query(`
        INSERT INTO l2_memories (
          id, text, type, importance, confidence, emotional_valence, salience,
          source_ref, source_type, extracted_at, last_accessed, access_count,
          sensitivity, embedding
        ) VALUES (
          'degraded-1', 'query-correct probe', 'semantic', 0.5, 0.5, 0, 0.5,
          'seed:degraded', 'unknown', 1700000000000, 1700000000000, 0, 'personal',
          '[1,0,0,0]'::vector
        )
      `);

      const store = await createPostgresMemoryStoreFromPool(pool, 8, {
        awaitAnnIndexBuild: true,
        subjectBackfill: false,
      });
      const built = await pool.query<{ indexname: string; indisvalid: boolean }>(
        `SELECT c.relname AS indexname, i.indisvalid
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indexrelid
           JOIN pg_class t ON t.oid = i.indrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema()
            AND t.relname = 'l2_memories'
            AND c.relname = $1`,
        [l2EmbeddingAnnIndexName(8)],
      );
      expect(built.rows).toEqual([
        expect.objectContaining({ indexname: l2EmbeddingAnnIndexName(8), indisvalid: true }),
      ]);

      await store.insertMemory(
        makeMemory({ id: 'active-dims-8', text: 'active dimension probe' }),
        new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]),
      );
      const ranked = await store.searchByEmbedding(
        new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]),
        -1,
        10,
        undefined,
        { authorization: 'bypass-system-internal' },
      );
      expect(ranked.map(memory => memory.id)).toEqual(['active-dims-8']);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('applies raw scope filters before the bounded ANN candidate limit', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4, {
        awaitAnnIndexBuild: true,
        subjectBackfill: false,
      });
      await pool.query(`
        INSERT INTO l2_memories (
          id, text, type, importance, confidence, emotional_valence, salience,
          source_ref, source_type, extracted_at, last_accessed, access_count,
          scope_ref_kind, scope_ref_id, sensitivity, embedding
        )
        SELECT
          'scope-crowd-' || g, 'near other-scope neighbour ' || g,
          'semantic', 0.5, 0.5, 0, 0.5, 'seed:scope-crowd', 'unknown',
          1700000000000, 1700000000000, 0, 'project', 'beta', 'personal',
          ('[1,' || (g::float / 1000000) || ',0,0]')::vector
        FROM generate_series(1, 250) g
      `);
      await pool.query(`
        INSERT INTO l2_memories (
          id, text, type, importance, confidence, emotional_valence, salience,
          source_ref, source_type, extracted_at, last_accessed, access_count,
          scope_ref_kind, scope_ref_id, sensitivity, embedding
        ) VALUES (
          'scope-target', 'farther matching-scope neighbour',
          'semantic', 0.5, 0.5, 0, 0.5, 'seed:scope-target', 'unknown',
          1700000000000, 1700000000000, 0, 'project', 'alpha', 'personal',
          '[0.7,0.3,0,0]'::vector
        )
      `);
      await pool.query('ANALYZE l2_memories');

      const ranked = await store.searchByEmbedding(
        QUERY_VECTOR,
        -1,
        1,
        { refs: [{ kind: 'project', id: 'alpha' }], mode: 'only' },
        { authorization: 'bypass-system-internal' },
      );
      expect(ranked.map(memory => memory.id)).toEqual(['scope-target']);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('matches a brute-force cosine ranking on a small corpus (result equivalence)', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const corpus: Array<{ id: string; embedding: number[] }> = [
        { id: 'eqv-1', embedding: [1, 0, 0, 0] },
        { id: 'eqv-2', embedding: [0.9, 0.2, 0, 0] },
        { id: 'eqv-3', embedding: [0.6, 0.6, 0, 0] },
        { id: 'eqv-4', embedding: [0.2, 0.9, 0, 0] },
        { id: 'eqv-5', embedding: [0, 1, 0, 0] },
        { id: 'eqv-6', embedding: [0, 0.3, 0.9, 0] },
        { id: 'eqv-7', embedding: [0.1, 0.1, 0.1, 0.95] },
        { id: 'eqv-8', embedding: [0.5, 0, 0.5, 0.5] },
      ];
      for (const row of corpus) {
        await store.insertMemory(
          makeMemory({ id: row.id, text: `equivalence ${row.id}`, sensitivity: 'public' }),
          new Float32Array(row.embedding),
        );
      }
      const query = [1, 0, 0, 0];
      const norm = (v: number[]): number => Math.sqrt(v.reduce((sum, value) => sum + value * value, 0));
      const cosine = (a: number[], b: number[]): number =>
        a.reduce((sum, value, index) => sum + value * b[index]!, 0) / (norm(a) * norm(b));
      const bruteForce = [...corpus]
        .map(row => ({ id: row.id, similarity: cosine(query, row.embedding) }))
        .sort((left, right) => right.similarity - left.similarity)
        .slice(0, 5)
        .map(row => row.id);
      const actual = await store.searchByEmbedding(new Float32Array(query), -1, 5, undefined, { authorization: 'bypass-system-internal' });
      expect(actual.map(memory => memory.id)).toEqual(bruteForce);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('fills the requested raw-search limit from scoped rows when enough scoped matches exist (a27w.3)', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      // 12 in-scope rows clustered tightly around the query, interleaved with 12
      // out-of-scope rows that are the true nearest neighbours. The ANN candidate
      // pool oversamples `limit` so the JS scope post-filter still returns a full
      // page of scoped rows rather than under-returning.
      const scopedRef = { kind: 'project' as const, id: 'alpha' };
      const otherRef = { kind: 'project' as const, id: 'beta' };
      for (let index = 0; index < 12; index += 1) {
        await store.insertMemory(
          makeMemory({
            id: `scope-in-${index}`,
            text: `scoped match ${index}`,
            sensitivity: 'public',
            scopeRef: scopedRef,
          }),
          new Float32Array([1, index * 0.001, 0, 0]),
        );
        await store.insertMemory(
          makeMemory({
            id: `scope-out-${index}`,
            text: `unscoped match ${index}`,
            sensitivity: 'public',
            scopeRef: otherRef,
          }),
          // Even closer to the query than the scoped rows, so a naive top-k would
          // be dominated by these out-of-scope neighbours.
          new Float32Array([1, index * 0.0005, 0, 0]),
        );
      }

      const results = await store.searchByEmbedding(
        new Float32Array([1, 0, 0, 0]),
        -1,
        8,
        { mode: 'only', refs: [scopedRef] },
        { authorization: 'bypass-system-internal' },
      );

      expect(results).toHaveLength(8);
      expect(results.every(memory => memory.scopeRef?.id === 'alpha')).toBe(true);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('returns authorized rows even when the nearest neighbours are all unauthorized (ANN + filter)', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      // 300 unauthorized rows crowd the query vector, well beyond the ANN
      // candidate pool (>= 200). The 5 authorized rows sit far away in embedding
      // space, so a naive top-pool scan would never surface them; the filtered ANN
      // plan (iterative scan on pgvector >= 0.8) must still return exactly them.
      // Invariant (psfn-framework-yje3l): filtered ANN recall is exact up to the
      // limit — pgvector's iterative scan keeps walking index candidates until the
      // authorization filter yields the requested rows, so a completed HNSW index
      // must never miss authorized rows. The store is deliberately built WITHOUT
      // awaitAnnIndexBuild, so each run exercises whichever plan exists at query
      // time (exact scan or HNSW iterative scan); both must satisfy the invariant.
      // The 2026-07 flake was harness tmpfs exhaustion (ENOSPC), fixed by
      // cbc274b59d — an HNSW recall miss was never observed. Soak evidence:
      // 20/20 consecutive green runs of this file on a loaded 32-core machine,
      // 2026-08-11.
      await bulkSeedNearMemories(pool, 300);
      const authorizedIds: string[] = [];
      for (let index = 0; index < 5; index += 1) {
        const id = `far-authorized-${index}`;
        authorizedIds.push(id);
        await store.insertMemory(
          makeMemory({
            id,
            text: `far authorized ${index}`,
            sensitivity: 'public',
            provenance: { subjectContactId: 'contact-a' },
          }),
          new Float32Array([0.1, 1, 0.1, 0.1]),
        );
      }
      const result = await store.queryAuthorizedMemorySubjects({
        authorization: subjectAuthorization('contact-a', 'embedding'),
        selector: {
          kind: 'embedding_search',
          embedding: QUERY_VECTOR,
          threshold: -1,
          limit: 50,
        },
      });
      expect(result.memories.map(memory => memory.id).sort()).toEqual([...authorizedIds].sort());
      expect(result.total).toBe(5);
    });
  }, INTEGRATION_TIMEOUT_MS);
});

// ── Derived-memory admission identity round trip (psfn-framework-ccgdz.3) ──

describe('postgres memory store admission identity integration', () => {
  const ADMISSION_PROVENANCE = {
    channelId: 'api:custody-integration',
    sessionId: 'api:custody-integration',
    turnId: 'turn-custody-1',
    sourceMessageIds: [7],
    derivationRunId: 'run_01JZ00000000000000000000AA',
    sourceAdmissions: [{
      kind: 'intake_envelope',
      refId: 'env_01JZ00000000000000000000AA',
      envelopeId: 'env_01JZ00000000000000000000AA',
      receiptId: 'rcpt_01JZ00000000000000000000AA',
    }],
  } as const;

  it('round-trips sourceAdmissions and derivationRunId through the real provenance column', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const memory = makeMemory({
        id: 'memory-admission-roundtrip',
        provenance: { ...ADMISSION_PROVENANCE },
      });
      await store.insertMemory(memory, DEFAULT_EMBEDDING);

      const loaded = await store.getById(memory.id);
      expect(loaded?.provenance).toEqual(ADMISSION_PROVENANCE);

      const row = (await pool.query<{ provenance_json: Record<string, unknown> }>(
        'SELECT provenance_json FROM l2_memories WHERE id = $1',
        [memory.id],
      )).rows[0];
      expect(row?.provenance_json).toMatchObject({
        derivationRunId: ADMISSION_PROVENANCE.derivationRunId,
        sourceAdmissions: ADMISSION_PROVENANCE.sourceAdmissions,
      });
    });
  });

  it('keeps a legacy row without admission identity legible and does not invent one', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const memory = makeMemory({
        id: 'memory-legacy-no-admission',
        provenance: { channelId: 'api:custody-integration', turnId: 'turn-legacy' },
      });
      await store.insertMemory(memory, DEFAULT_EMBEDDING);
      const loaded = await store.getById(memory.id);
      expect(loaded?.provenance).toEqual({
        channelId: 'api:custody-integration',
        turnId: 'turn-legacy',
      });
      expect(loaded?.provenance?.sourceAdmissions).toBeUndefined();
    });
  });

  it('drops a malformed persisted admission identity rather than reading it as verified', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const memory = makeMemory({
        id: 'memory-malformed-admission',
        provenance: { ...ADMISSION_PROVENANCE },
      });
      await store.insertMemory(memory, DEFAULT_EMBEDDING);
      await pool.query(`
        UPDATE l2_memories
        SET provenance_json = jsonb_set(
          provenance_json::jsonb,
          '{sourceAdmissions}',
          '[{"kind":"intake_envelope","refId":"env_01JZ00000000000000000000AA","receiptId":"not a receipt id"}]'::jsonb
        )::json
        WHERE id = $1
      `, [memory.id]);
      // A fresh store so the assertion reads the mutated ROW, not a warm cache.
      const reader = await createPostgresMemoryStoreFromPool(pool, 4);
      const loaded = await reader.getById(memory.id);
      expect(loaded?.provenance?.sourceAdmissions).toEqual([{
        kind: 'intake_envelope',
        refId: 'env_01JZ00000000000000000000AA',
      }]);
    });
  });

  it('merges a deduplicated write\'s admission identity onto the surviving memory', async () => {
    await withMemoryDatabase(async (pool) => {
      const store = await createPostgresMemoryStoreFromPool(pool, 4);
      const text = 'the partner prefers oat milk in coffee';
      const embedding = new Float32Array([1, 0, 0, 0]);
      const embeddings: EmbeddingProviderPort = {
        dims: 4,
        embed: async () => embedding,
        embedBatch: async (texts) => texts.map(() => embedding),
      };
      const writer = new MemoryWriter(store, embeddings);
      const first = await writer.write({
        text,
        type: 'semantic',
        sensitivity: 'personal',
        provenance: {
          channelId: 'api:custody-integration',
          sourceAdmissions: [{
            kind: 'intake_envelope',
            refId: 'env_01JZ0000000000000000000CLEAN',
            envelopeId: 'env_01JZ0000000000000000000CLEAN',
          }],
        },
      });
      expect(first.action).toBe('created');

      const second = await writer.write({
        text,
        type: 'semantic',
        sensitivity: 'personal',
        provenance: {
          channelId: 'api:custody-integration',
          sourceAdmissions: [{
            kind: 'intake_envelope',
            refId: 'env_01JZ00000000000000000POISON',
            envelopeId: 'env_01JZ00000000000000000POISON',
          }],
        },
      });
      expect(second.action).toBe('deduplicated');

      const loaded = await store.getById(first.memory.id);
      expect(loaded?.provenance?.sourceAdmissions).toEqual([
        expect.objectContaining({ envelopeId: 'env_01JZ0000000000000000000CLEAN' }),
        expect.objectContaining({ envelopeId: 'env_01JZ00000000000000000POISON' }),
      ]);
    });
  });
});
