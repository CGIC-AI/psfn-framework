import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AdminBiographicalReviewService } from '../../../operator/garden/services/biographical-review-service.js';
import { createPostgresPool } from '../../../persistence/postgres.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { recordStatements } from '../../../test-support/recorded-statements.js';
import {
  createDmConversationScope,
  createGroupConversationScope,
} from '../../../core/session/conversation-scope.js';
import { createMemoryStorePort, type MemoryStorePort } from '../memory-store-port.js';
import { createPostgresMemoryStoreFromPool } from '../postgres-store.js';
import type { PurrMemory } from '../types.js';
import { computeSourceSetDigest } from './kernel.js';
import { discoverLiveBiographicalMemoryEvidence } from './live-source-rebuild.js';
import { MemoryBackedBiographicalSourceRevalidator } from './memory-source.js';
import {
  createPostgresBiographicalProfileStore,
  type PostgresBiographicalProfileStore,
} from './postgres-store.js';
import { projectBiographicalContext, type BiographicalProjectionResult } from './projection.js';
import type { BiographicalGrantWriteInput } from './store-port.js';
import type { BiographicalClaimSource, BiographicalSubjectRef } from './types.js';

const INTEGRATION_TIMEOUT_MS = 120_000;
const NOW = new Date('2026-08-10T12:00:00.000Z');
const COMPANION: BiographicalSubjectRef = { kind: 'companion', companionId: 'companion-a', subjectVersion: 1 };
type Contact = Extract<BiographicalSubjectRef, { kind: 'contact' }>;
const AUTHOR: Contact = { kind: 'contact', contactId: 'contact-a', subjectVersion: 1 };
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
  readonly pool: Pool;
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
      pool,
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

/** Live source snapshots of new memories about one contact, in the order of `ids`. */
async function seedSources(
  memoryStore: MemoryStorePort,
  ids: readonly string[],
  { subject, channelId }: { readonly subject: Contact; readonly channelId: string } = {
    subject: AUTHOR,
    channelId: ROOM,
  },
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
      provenance: { subjectContactId: subject.contactId, channelId },
    };
    await memoryStore.insertMemory(memory, EMBEDDING);
  }
  const evidence = await discoverLiveBiographicalMemoryEvidence({
    memoryStore,
    memoryIds: ids,
    subject,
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
    // The six of any turn, then BEGIN, the lock, the second look-up, the INSERT and COMMIT.
    expect(many.length).toBeLessThanOrEqual(11);
    expect(many.filter(statement => /^\s*BEGIN/iu.test(statement))).toHaveLength(1);
  }, INTEGRATION_TIMEOUT_MS);
});

describe('statements of one page of the review panel', () => {
  it('is the same number for 5 and for 50 claims', async () => {
    const statementsOfPage = async (claims: number) => await withStores(async stores => {
      await seedClaims(stores, claims);
      await project(stores, claims);
      const panel = new AdminBiographicalReviewService({ store: stores.store, queryLimit: claims, now: () => NOW });
      stores.statements.length = 0;
      const page = await panel.listClaims();
      expect(page.claims).toHaveLength(claims);
      expect(page.claims.filter(claim => claim.pendingRebuildReasons.length > 0)).toHaveLength(claims * 3 / 5);
      return stores.statements.length;
    });

    expect(await statementsOfPage(50)).toBe(await statementsOfPage(5));
  }, INTEGRATION_TIMEOUT_MS);
});

/** What makes one claim of the fixture special; every other claim has two sound sources and an active grant. */
interface FixtureClaim {
  readonly about?: Contact;
  readonly sources?: (first: BiographicalClaimSource, second: BiographicalClaimSource) => BiographicalClaimSource[];
  /** Happens to the second source once the claim and its grant are stored. */
  readonly then?: (stores: Stores, memoryId: string) => Promise<unknown>;
  readonly grant?: Partial<BiographicalGrantWriteInput> | 'none' | 'revoked' | 'for the changed sources';
  readonly outcome: string;
}

const BEFORE = new Date(NOW.getTime() - 60_000);
const SOURCE_LOST = 'source-invalid, rebuild: missing';
const FIXTURE: Readonly<Record<string, FixtureClaim>> = {
  'grant-active': { outcome: 'admitted' },
  'grant-none': { grant: 'none', outcome: 'no-publication-choice' },
  'grant-expired': { grant: { expiresAt: NOW.toISOString() }, outcome: 'no-publication-choice' },
  'grant-revoked': { grant: 'revoked', outcome: 'no-publication-choice' },
  'grant-not-yet-valid': { grant: { now: new Date(NOW.getTime() + 60_000) }, outcome: 'no-publication-choice' },
  'grant-of-another-claim': { grant: { claimDigest: 'd'.repeat(64) }, outcome: 'no-publication-choice' },
  'grant-for-other-sources': { grant: { sourceSetDigest: 'e'.repeat(64) }, outcome: 'destination-disallowed' },
  'source-about-somebody-else': {
    about: { kind: 'contact', contactId: 'contact-b', subjectVersion: 1 },
    outcome: 'admitted',
  },
  'source-never-stored': {
    sources: (first, second) => [first, { ...second, ref: 'memory:never-stored' }],
    outcome: `${SOURCE_LOST} memory:never-stored`,
  },
  'source-of-another-family': {
    sources: (first, second) => [first, { ...second, ref: 'note:written-elsewhere' }],
    outcome: `${SOURCE_LOST} note:written-elsewhere`,
  },
  'source-deleted': {
    then: async ({ memoryStore }, id) => await memoryStore.softDeleteMemory(id),
    outcome: `${SOURCE_LOST} memory:source-deleted-2`,
  },
  'source-superseded': {
    then: async ({ memoryStore }, id) => await memoryStore.updateMemory(id, { supersededBy: 'grant-active-1' }),
    outcome: `${SOURCE_LOST} memory:source-superseded-2`,
  },
  'source-withdrawn-from-recall': {
    then: async ({ memoryStore }, id) => await memoryStore.updateMemory(id, { consentFlags: { allowRecall: false } }),
    outcome: `${SOURCE_LOST} memory:source-withdrawn-from-recall-2`,
  },
  'source-with-invalidated-subject': {
    then: async ({ pool }, id) => await pool.query(
      `UPDATE l2_memory_subject_classifications SET status = 'invalidated' WHERE memory_id = $1`,
      [id],
    ),
    outcome: `${SOURCE_LOST} memory:source-with-invalidated-subject-2`,
  },
  'source-listed-twice': {
    sources: (first, second) => [first, second, { ...second, revision: '99' }],
    outcome: 'source-drift, rebuild: source-set-drift',
  },
  'source-text-changed': {
    then: async ({ memoryStore }, id) => await memoryStore.updateMemory(id, { text: 'Changed', embedding: EMBEDDING }),
    outcome: 'source-drift, rebuild: source-set-drift',
  },
  'source-text-changed-and-granted-again': {
    then: async ({ memoryStore }, id) => await memoryStore.updateMemory(id, { text: 'Changed', embedding: EMBEDDING }),
    grant: 'for the changed sources',
    outcome: 'admitted',
  },
  'source-more-sensitive': {
    then: async ({ memoryStore }, id) => await memoryStore.updateMemory(id, { sensitivity: 'intimate' }),
    outcome: 'source-drift, rebuild: sensitivity-increased',
  },
  'source-less-sensitive': {
    sources: (first, second) => [first, { ...second, sensitivityAtProjection: 'intimate' }],
    outcome: 'source-drift, rebuild: sensitivity-decreased',
  },
};

describe('answers of one biography projection', () => {
  it('counts a source as missing while its withdrawal is still being written', async () => {
    await withStores(async ({ memoryStore }) => {
      const sources = await seedSources(memoryStore, ['m-1']);
      const withdrawal = memoryStore.updateMemory('m-1', { consentFlags: { allowRecall: false } });
      const outcomes = await new MemoryBackedBiographicalSourceRevalidator(memoryStore).revalidate([sources], NOW);
      await withdrawal;
      expect(outcomes).toEqual([{ status: 'invalid', reason: 'missing', sourceRef: 'memory:m-1' }]);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('judges every claim by its own current sources and its own grants', async () => {
    await withStores(async stores => {
      const { memoryStore, store } = stores;
      const channelId = 'discord:room-a';
      const grantIds = new Map<string, string>();
      for (const [id, { about = AUTHOR, sources, then, grant = {} }] of Object.entries(FIXTURE)) {
        const memoryIds = [`${id}-1`, `${id}-2`];
        const live = async () => (await discoverLiveBiographicalMemoryEvidence({
          memoryStore, memoryIds, subject: about,
        })).map(({ source }) => source);
        const [first, second] = await seedSources(memoryStore, memoryIds, { subject: about, channelId });
        const claim = await store.writeClaim({
          id,
          subject: COMPANION,
          kind: 'nickname',
          value: { kind: 'nickname', nickname: `Name of ${id}`, scope: 'self' },
          basis: 'explicit',
          status: 'active',
          proposedSensitivity: 'personal',
          confidence: 1,
          sources: sources?.(first!, second!) ?? [first!, second!],
          now: BEFORE,
        });
        await then?.(stores, `${id}-2`);
        if (grant === 'none') continue;
        const recorded = await store.recordGrant({
          claimDigest: claim.claimDigest,
          sourceSetDigest: grant === 'for the changed sources'
            ? computeSourceSetDigest(await live())
            : claim.sourceSetDigest,
          grantedSensitivity: 'public',
          authorizingActor: 'operator',
          authorityBasis: 'subject-choice',
          reason: 'invented approval',
          now: BEFORE,
          ...(typeof grant === 'object' ? grant : {}),
        });
        grantIds.set(id, recorded.id);
        if (grant === 'revoked') await store.revokeGrant(recorded.id, { reason: 'withdrawn', now: BEFORE });
      }

      const maxPending = 4;
      const projectRoom = async () => await projectBiographicalContext({
        store,
        revalidator: new MemoryBackedBiographicalSourceRevalidator(memoryStore),
        rebuildQueueMaxPending: maxPending,
      }, {
        companionSubject: COMPANION,
        conversationScope: createGroupConversationScope({
          channelId,
          envelope: {
            channelPrivacy: 'public', audienceScope: 'few', audienceKnowledge: 'all_known', broadcast: false,
          },
        }),
        now: NOW,
      });
      const result = await projectRoom();

      expect(Object.fromEntries([
        ...result.admittedClaimIds.map(id => [id, 'admitted']),
        ...result.withheld.map(({ claimId, reason, rebuildReason, sourceRef }) => [claimId, [
          reason,
          ...(rebuildReason === undefined ? [] : [`, rebuild: ${rebuildReason}`]),
          ...(sourceRef === undefined ? [] : [` ${sourceRef}`]),
        ].join('')]),
      ])).toEqual(Object.fromEntries(Object.entries(FIXTURE).map(([id, { outcome }]) => [id, outcome])));
      expect(result.promptSection.match(/Name of [a-z-]+/gu)?.sort())
        .toEqual(result.admittedClaimIds.map(id => `Name of ${id}`).sort());
      for (const [index, id] of result.admittedClaimIds.entries()) {
        expect(result.disclosureSources[index]).toMatchObject({
          ref: `biographical:${id}`,
          sensitivity: 'public',
          provenanceRefs: [
            `biographical-claim:${id}`, `biographical-grant:${grantIds.get(id)}`, `memory:${id}-1`, `memory:${id}-2`,
          ],
        });
      }

      // The places in the queue go to the broken claims in the order of their claims.
      const broken = result.withheld.filter(entry => entry.rebuildReason !== undefined);
      expect(broken.map(entry => entry.rebuildStatus)).toEqual(
        broken.map((_, index) => (index < maxPending ? 'queued' : 'capacity-exhausted')),
      );
      expect((await store.listRebuilds({ limit: 100 })).map(({ claimId, reason }) => [claimId, reason]).sort())
        .toEqual(broken.slice(0, maxPending).map(({ claimId, rebuildReason }) => [claimId, rebuildReason]).sort());
      const again = await projectRoom();
      expect(again).toEqual({
        ...result,
        withheld: result.withheld.map(entry => (
          entry.rebuildStatus === 'queued' ? { ...entry, rebuildStatus: 'coalesced' } : entry
        )),
      });
    });
  }, INTEGRATION_TIMEOUT_MS);
});
