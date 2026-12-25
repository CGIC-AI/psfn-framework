import { afterAll, beforeAll, expect, it } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import { createPostgresMemoryStoreFromPool } from '../../../faculties/memory/postgres-store.js';
import type { PurrMemory } from '../../../faculties/memory/types.js';
import { createPostgresPool } from '../../../persistence/postgres.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { countReceivedRows } from '../../../test-support/received-rows.js';
import { recordStatements } from '../../../test-support/recorded-statements.js';
import type { FleetGardenRequestContext } from '../garden-request-context.js';
import { AdminMemoryDataService } from './memory-service.js';
import type { AdminMemorySessionService } from './types/memory.js';

const INTEGRATION_TIMEOUT_MS = 120_000;
const COMPANION_ID = '11111111-1111-4111-8111-111111111111';
const VECTOR = new Float32Array([0.9, 0.1, 0.1, 0.1]);
const FIRST_EXTRACTED_MS = Date.UTC(2031, 0, 1);

let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness();
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  await harness?.stop();
}, INTEGRATION_TIMEOUT_MS);

interface MemoryPages {
  count(request: () => Promise<unknown>): Promise<{ statements: number; rows: number }>;
  add(memory: Partial<PurrMemory>): Promise<void>;
  signedIn(role: FleetGardenRequestContext['actor']['role']): AdminMemorySessionService;
  operator: AdminMemorySessionService;
}

async function withMemoryPages(handler: (pages: MemoryPages) => Promise<void>): Promise<void> {
  if (!harness) throw new Error('PostgreSQL integration harness is not available');
  const { databaseUrl } = await harness.createDatabase();
  const pool = createPostgresPool(databaseUrl, { allowExitOnIdle: true, max: 3 });
  const statements = recordStatements(pool);
  const receivedRows = countReceivedRows(pool);
  try {
    const store = await createPostgresMemoryStoreFromPool(pool, VECTOR.length);
    const service = new AdminMemoryDataService({
      memoryStore: store,
      embeddingService: { dims: VECTOR.length, embed: async () => VECTOR, embedBatch: async () => [] },
      companionId: COMPANION_ID,
    });
    let added = 0;
    await handler({
      count: async (request) => {
        const sent = statements.length;
        const received = receivedRows();
        await request();
        return { statements: statements.length - sent, rows: receivedRows() - received };
      },
      add: async (memory) => {
        added += 1;
        await store.insertMemory({
          id: `memory-${added}`,
          text: `Memory ${added}`,
          type: 'semantic',
          importance: 0.5,
          confidence: 0.9,
          emotionalValence: 0,
          salience: 0.5,
          sourceRef: 'api:test',
          extractedAt: FIRST_EXTRACTED_MS + added,
          lastAccessed: FIRST_EXTRACTED_MS + added,
          accessCount: 0,
          tags: [],
          sensitivity: 'personal',
          provenance: { subjectContactId: 'contact-a' },
          ...memory,
        }, VECTOR);
      },
      signedIn: role => service.forRequest(fromPartial<FleetGardenRequestContext>({
        kind: 'fleet_principal',
        action: 'memory.read.self',
        subjectRelation: 'self_or_co_subject',
        actor: {
          role,
          principalId: 'principal-a',
          contactId: 'contact-a',
          sessionRecordId: 'session-a',
          accessMode: 'sole_admin',
          sessionAssurance: 'oauth',
        },
        versions: {
          authorityGeneration: 1,
          globalAuthEpoch: 1,
          sessionAuthnVersion: 1,
          sessionAuthzVersion: 1,
          bindingVersion: 1,
          grantVersion: 1,
          policyVersion: 1,
        },
        resource: { area: 'memory', companionId: COMPANION_ID },
      })),
      operator: service.forSession('cookie:operator'),
    });
  } finally {
    await pool.end();
  }
}

it('asks as many statements for 60 memories as for 5', async () => {
  await withMemoryPages(async ({ count, add, signedIn, operator }) => {
    const owner = signedIn('owner');
    const read = async () => ({
      list: (await count(() => owner.listMemories(new URLSearchParams({ limit: '50' })))).statements,
      search: (await count(() => owner.searchMemories('memory'))).statements,
      scopes: await count(() => owner.listManagedScopes()),
      operatorScopes: await count(() => operator.listManagedScopes()),
    });

    for (let n = 0; n < 5; n += 1) await add({});
    const few = await read();
    for (let n = 5; n < 60; n += 1) await add({});
    const many = await read();

    expect(many).toEqual(few);
    // One row with the totals: a memory without a scope is not read to find that out.
    expect(many.scopes).toEqual({ statements: 1, rows: 1 });
  });
}, INTEGRATION_TIMEOUT_MS);

it('lists every managed scope a viewer may see, however its tag is spelled', async () => {
  await withMemoryPages(async ({ add, signedIn, operator }) => {
    await add({ scopeRef: { kind: 'project', id: 'alpha', label: 'Alpha' }, scopeTags: ['project:alpha'] });
    await add({ scopeTags: ['PROJECT:Alpha', 'weather'] });
    await add({ scopeTags: [' Project:Beta '] });
    await add({ scopeTags: ['\tproject:beta'] });
    await add({ scopeTags: ['\u00a0project:beta'] });
    await add({ scopeTags: ['north_star:dawn'] });
    await add({ scopeRef: { kind: 'conversation', id: 'alpha' }, scopeTags: ['projects:alpha', 'see project:alpha', 'project:'] });
    await add({ scopeTags: ['project:alpha'], tags: ['context_feedback'] });
    await add({ scopeTags: ['project:alpha'], provenance: { subjectContactId: 'contact-b' } });

    const counts = async (service: AdminMemorySessionService): Promise<Record<string, number>> => Object.fromEntries(
      (await service.listManagedScopes()).scopes.map(scope => [scope.canonicalTag, scope.memoryCount]),
    );
    const all = { 'project:alpha': 3, 'project:beta': 3, 'north_star:dawn': 1 };
    expect(await counts(operator)).toEqual(all);
    expect(await counts(signedIn('owner'))).toEqual(all);
    expect(await counts(signedIn('member'))).toEqual({ ...all, 'project:alpha': 2 });

    const detail = await signedIn('member').getManagedScopeDetail('project', 'alpha');
    expect(detail?.scope).toMatchObject({ label: 'Alpha', memoryCount: 2 });
    expect(detail?.memories.map(item => item.memory.id)).toEqual(['memory-2', 'memory-1']);
  });
}, INTEGRATION_TIMEOUT_MS);
