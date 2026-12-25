import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createPostgresPool } from '../../../persistence/postgres.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { recordStatements } from '../../../test-support/recorded-statements.js';
import { createDmConversationScope } from '../../../core/session/conversation-scope.js';
import { createMemoryStorePort, type MemoryStorePort } from '../memory-store-port.js';
import { createPostgresMemoryStoreFromPool } from '../postgres-store.js';
import type { PurrMemory } from '../types.js';
import { discoverLiveBiographicalMemoryEvidence } from './live-source-rebuild.js';
import { MemoryBackedBiographicalSourceRevalidator } from './memory-source.js';
import {
  createPostgresBiographicalProfileStore,
  type PostgresBiographicalProfileStore,
} from './postgres-store.js';
import { projectBiographicalContext, type BiographicalProjectionResult } from './projection.js';
import type { BiographicalClaimSource, BiographicalSubjectRef } from './types.js';

const INTEGRATION_TIMEOUT_MS = 120_000;
const NOW = new Date('2026-08-10T12:00:00.000Z');
const COMPANION: BiographicalSubjectRef = { kind: 'companion', companionId: 'companion-a', subjectVersion: 1 };
const AUTHOR = { kind: 'contact', contactId: 'contact-a', subjectVersion: 1 } as const;
const ROOM = 'discord:dm:contact-a';
const EMBEDDING = new Float32Array([0.9, 0.1, 0.1, 0.1]);

let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness();
});

afterAll(async () => {
  await harness?.stop();
});

interface Stores {
  readonly memoryStore: MemoryStorePort;
  readonly store: PostgresBiographicalProfileStore;
  /** Every statement sent to the database so far; empty it to start counting. */
  readonly statements: string[];
}

async function withStores<T>(operation: (stores: Stores) => Promise<T>): Promise<T> {
  if (!harness) throw new Error('PostgreSQL integration harness is not available');
  const database = await harness.createDatabase();
  const pool = createPostgresPool(database.databaseUrl, {
    applicationName: 'psfn-biographical-batched-reads',
    allowExitOnIdle: true,
    max: 3,
  });
  const statements = recordStatements(pool);
  try {
    return await operation({
      memoryStore: createMemoryStorePort(
        await createPostgresMemoryStoreFromPool(pool, 4, { awaitAnnIndexBuild: true }),
      ),
      store: await createPostgresBiographicalProfileStore(pool),
      statements,
    });
  } finally {
    await pool.end();
  }
}

/** Live source snapshots of new memories about the author, in the order of `ids`. */
async function seedSources(
  memoryStore: MemoryStorePort,
  ids: readonly string[],
): Promise<BiographicalClaimSource[]> {
  for (const id of ids) {
    const memory: PurrMemory = {
      id,
      text: `Invented fact ${id}`,
      type: 'semantic',
      importance: 0.6,
      confidence: 0.9,
      emotionalValence: 0.1,
      salience: 0.3,
      sourceRef: 'test:biographical-batched-reads',
      extractedAt: NOW.getTime() - 60_000,
      lastAccessed: NOW.getTime() - 60_000,
      accessCount: 0,
      tags: [],
      sensitivity: 'personal',
      consentFlags: {},
      provenance: { subjectContactId: AUTHOR.contactId, channelId: ROOM },
    };
    await memoryStore.insertMemory(memory, EMBEDDING);
  }
  const evidence = await discoverLiveBiographicalMemoryEvidence({
    memoryStore,
    memoryIds: ids,
    subject: AUTHOR,
  });
  return evidence.map(entry => entry.source);
}

/**
 * Own claims and claims of the author by turns, each with two sources. Of every
 * five claims two lose a source, one gets a changed source and two stay sound.
 */
async function seedClaims(stores: Stores, count: number): Promise<void> {
  const ids = Array.from({ length: count }, (_, index) => [`m-${index}-a`, `m-${index}-b`]);
  const sources = new Map((await seedSources(stores.memoryStore, ids.flat()))
    .map(source => [source.ref, source]));
  for (const [index, [first, second]] of ids.entries()) {
    const own = index % 2 === 0;
    await stores.store.writeClaim({
      subject: own ? COMPANION : AUTHOR,
      ...(own
        ? { kind: 'nickname', value: { kind: 'nickname', nickname: `Name ${index}`, scope: 'self' } }
        : {
          kind: 'stable-preference',
          value: {
            kind: 'stable-preference', schemaVersion: 1, domain: 'activity', target: `pastime ${index}`, polarity: 'likes',
          },
        }),
      basis: 'explicit',
      status: 'active',
      confidence: 1,
      sources: [sources.get(`memory:${first}`)!, sources.get(`memory:${second}`)!],
      now: NOW,
    });
    if (index % 5 < 2) await stores.memoryStore.softDeleteMemory(second!);
    if (index % 5 === 2) {
      await stores.memoryStore.updateMemory(second!, { text: 'Another invented fact', embedding: EMBEDDING });
    }
  }
}

async function project(
  { memoryStore, store }: Stores,
  rebuildQueueMaxPending: number,
): Promise<BiographicalProjectionResult> {
  return await projectBiographicalContext({
    store,
    revalidator: new MemoryBackedBiographicalSourceRevalidator(memoryStore),
    rebuildQueueMaxPending,
  }, {
    companionSubject: COMPANION,
    conversationScope: createDmConversationScope({
      channelId: ROOM,
      contact: { contactId: AUTHOR.contactId },
    }),
    currentAuthor: { status: 'verified', subject: AUTHOR, trustLevel: 'primary' },
    now: NOW,
  });
}

/** How often each rebuild status was reported. */
function rebuildStatuses(result: BiographicalProjectionResult): Record<string, number> {
  const tally: Record<string, number> = {};
  for (const { rebuildStatus } of result.withheld) {
    if (rebuildStatus !== undefined) tally[rebuildStatus] = (tally[rebuildStatus] ?? 0) + 1;
  }
  return tally;
}

describe('statements of one biography projection', () => {
  it('is the same small number for 5 and for 200 claims, without a transaction for known rebuilds', async () => {
    const statementsOfTurn = async (claims: number) => await withStores(async stores => {
      await seedClaims(stores, claims);
      const maxPending = 1;
      await project(stores, maxPending);
      stores.statements.length = 0;
      const result = await project(stores, maxPending);
      const broken = claims * 3 / 5;
      expect(result.admittedClaimIds).toHaveLength(claims - broken);
      expect(rebuildStatuses(result)).toEqual({ coalesced: 1, 'capacity-exhausted': broken - 1 });
      return [...stores.statements];
    });

    const few = await statementsOfTurn(5);
    const many = await statementsOfTurn(200);
    expect(many.length).toBe(few.length);
    expect(many.length).toBeLessThanOrEqual(10);
    expect(many.filter(statement => /^\s*(BEGIN|INSERT|SELECT pg_advisory)/iu.test(statement))).toEqual([]);
  }, INTEGRATION_TIMEOUT_MS);

  it('queues the rebuilds of all newly broken claims with the same statements for 5 and for 50 claims', async () => {
    const statementsOfTurn = async (claims: number) => await withStores(async stores => {
      await seedClaims(stores, claims);
      stores.statements.length = 0;
      const result = await project(stores, claims);
      expect(rebuildStatuses(result)).toEqual({ queued: claims * 3 / 5 });
      return [...stores.statements];
    });

    const few = await statementsOfTurn(5);
    const many = await statementsOfTurn(50);
    expect(many.length).toBe(few.length);
    expect(many.filter(statement => /^\s*BEGIN/iu.test(statement))).toHaveLength(1);
  }, INTEGRATION_TIMEOUT_MS);
});
