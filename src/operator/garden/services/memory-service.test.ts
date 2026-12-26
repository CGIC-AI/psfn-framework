import { describe, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import {
  MEMORY_SUBJECT_CLASSIFIER_VERSION,
  type MemorySubjectClassification,
} from '../../../shared/contracts/memory-subject.js';
import type { EmbeddingProviderPort } from '../../../shared/contracts/embedding-provider.js';
import type {
  MemoryAdminPrivacySummary,
  MemoryStorePort,
} from '../../../faculties/memory/memory-store-port.js';
import type { PurrMemory } from '../../../faculties/memory/types.js';
import { AdminMemoryDataService } from './memory-service.js';
import type { FleetGardenRequestContext } from '../garden-request-context.js';

const OPERATOR_SESSION = 'cookie:operator-a';

function makeMemory(id: string, overrides: Partial<PurrMemory> = {}): PurrMemory {
  return {
    id,
    text: `Memory ${id}`,
    type: 'semantic',
    importance: 0.7,
    confidence: 0.9,
    emotionalValence: 0,
    salience: 0.6,
    sourceRef: `api:test:${id}`,
    extractedAt: Date.UTC(2026, 0, 5, 12, 0, 0),
    lastAccessed: Date.UTC(2026, 0, 5, 12, 0, 0),
    accessCount: 0,
    tags: [],
    sensitivity: 'personal',
    ...overrides,
  };
}

function makePrivacySummary(overrides: Partial<MemoryAdminPrivacySummary> = {}): MemoryAdminPrivacySummary {
  return {
    activeMemoryCount: 9,
    highSensitivityCount: 2,
    consentGatedCount: 1,
    contactLinkedCount: 3,
    scopedCount: 4,
    preferenceCount: 5,
    durablePreferenceCount: 2,
    sensitivityCounts: {
      personal: 7,
      confidential: 2,
    },
    ...overrides,
  };
}

describe('AdminMemoryDataService', () => {
  it('patches a companion-room memory when the local session index proves membership', async () => {
    const companionId = '11111111-1111-4111-8111-111111111111';
    const channelId = 'companion-room:kitchen';
    const sessionId = 'room-kitchen-local';
    const memory = makeMemory('room-memory', {
      sourceRef: `${channelId}:extract|source:session|session:${sessionId}|operation:extract`,
      provenance: { channelId, companionId, sessionId },
    });
    const memoryStore = {
      getById: vi.fn(async () => memory),
      updateMemory: vi.fn(async (_id: string, updates: Partial<PurrMemory>) => {
        Object.assign(memory, updates);
      }),
      recordPatchEvent: vi.fn(async () => undefined),
      runInTransaction: vi.fn(async (handler: () => Promise<unknown>) => handler()),
    } as unknown as MemoryStorePort;
    const embeddingService: EmbeddingProviderPort = {
      dims: 3,
      embed: vi.fn(async () => new Float32Array([0.1, 0.2, 0.3])),
      embedBatch: vi.fn(async () => []),
    };
    const service = new AdminMemoryDataService({
      memoryStore,
      embeddingService,
      companionId,
      roomMembershipAuthority: {
        isAuthenticatedMember: input => (
          input.channelId === channelId && input.sessionId === sessionId
        ),
      },
    });

    await expect(service.forSession(OPERATOR_SESSION).patchMemory('room-memory', {
      text: 'Corrected local room memory.',
    })).resolves.toEqual({ ok: true });
    expect(memory.text).toBe('Corrected local room memory.');
  });

  it('delegates Garden list filters, count, ordering, and pagination to the memory store', async () => {
    const memory = makeMemory('page-memory');
    const memoryStore = {
      listAdminMemories: vi.fn(async () => ({
        memories: [memory],
        total: 12,
      })),
      getAdminMemoryPrivacySummary: vi.fn(async () => makePrivacySummary()),
      getAllActiveMemories: vi.fn(async () => {
        throw new Error('Garden list should not scan active memories');
      }),
    } as unknown as MemoryStorePort;
    const service = new AdminMemoryDataService({ memoryStore });

    const result = await service.forSession(OPERATOR_SESSION).listMemories(new URLSearchParams({
      type: 'semantic',
      sensitivity: 'personal',
      retention: 'durable',
      preference: 'true',
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      limit: '10',
      offset: '5',
    }));

    expect(memoryStore.listAdminMemories).toHaveBeenCalledWith({
      type: 'semantic',
      sensitivity: 'personal',
      retentionClass: 'durable',
      preferenceOnly: true,
      startDate: Date.UTC(2026, 0, 1, 0, 0, 0, 0),
      endDate: Date.UTC(2026, 0, 31, 23, 59, 59, 999),
      limit: 10,
      offset: 5,
    });
    expect(memoryStore.getAllActiveMemories).not.toHaveBeenCalled();
    expect(result.memories).toEqual([memory]);
    expect(result.withheldBySubjectAuthorizationCount).toBe(0);
    expect(result.pagination).toMatchObject({
      limit: 10,
      offset: 5,
      total: 12,
      hasPrevious: true,
      hasNext: true,
    });
    expect(result.privacySummary).toMatchObject({
      activeMemoryCount: 9,
      matchingMemoryCount: 12,
      pageMemoryCount: 1,
      highSensitivityCount: 2,
      consentGatedCount: 1,
    });
  });

  it('uses the store privacy aggregate for search without scanning all active memories', async () => {
    const visible = makeMemory('visible-search-result');
    const internal = makeMemory('internal-search-result', {
      sourceRef: 'source:context_feedback|turn:test|score:0.9',
      tags: ['context_feedback'],
    });
    const memoryStore = {
      getAdminMemoryPrivacySummary: vi.fn(async () => makePrivacySummary({ activeMemoryCount: 4 })),
      searchByEmbedding: vi.fn(async () => [
        { ...visible, similarity: 0.95 },
        { ...internal, similarity: 0.94 },
        { ...makeMemory('superseded-search-result', { supersededBy: 'replacement' }), similarity: 0.93 },
        { ...makeMemory('deleted-search-result', { deletedAt: 1, deletedBy: 'test' }), similarity: 0.92 },
      ]),
      getAllActiveMemories: vi.fn(async () => {
        throw new Error('Garden search should not scan active memories');
      }),
    } as unknown as MemoryStorePort;
    const embeddingService: EmbeddingProviderPort = {
      dims: 3,
      embed: vi.fn(async () => new Float32Array([0.1, 0.2, 0.3])),
      embedBatch: vi.fn(async () => []),
    };
    const service = new AdminMemoryDataService({ memoryStore, embeddingService });

    const result = await service.forSession(OPERATOR_SESSION).searchMemories('memory');

    expect(memoryStore.getAdminMemoryPrivacySummary).toHaveBeenCalledTimes(1);
    expect(memoryStore.getAllActiveMemories).not.toHaveBeenCalled();
    expect(embeddingService.embed).toHaveBeenCalledWith('memory', {
      usageProvenance: {
        callType: 'scheduled',
        purpose: 'garden.memory_search',
        originType: 'scheduled',
        originStage: 'garden.memory_search',
        service: 'garden',
        process: 'memory-search',
        runtimeLaneClass: 'maintenance_reflection',
        workloadType: 'operator_memory_search',
        workloadId: 'garden-memory-search',
      },
    });
    expect(result.results.map(memory => memory.id)).toEqual(['visible-search-result']);
    expect(result.diagnostics).toEqual({
      outcome: 'matches',
      currentMatchCount: 1,
      lifecycle: { tombstonedCount: 1, supersededCount: 1 },
      privacyWithheldCount: 0,
      schema: 'available',
    });
    expect(result.privacySummary).toMatchObject({
      activeMemoryCount: 4,
      matchingMemoryCount: 1,
      pageMemoryCount: 1,
    });
  });

  it('distinguishes lifecycle-only, schema-unavailable, and absent Garden search outcomes without bodies', async () => {
    const deleted = makeMemory('deleted-only', { text: 'Protected deleted body', deletedAt: 1 });
    const lifecycleStore = {
      getAdminMemoryPrivacySummary: vi.fn(async () => makePrivacySummary()),
      searchByEmbedding: vi.fn(async () => [{ ...deleted, similarity: 0.99 }]),
    } as unknown as MemoryStorePort;
    const embeddingService: EmbeddingProviderPort = {
      dims: 3,
      embed: vi.fn(async () => new Float32Array([0.1, 0.2, 0.3])),
      embedBatch: vi.fn(async () => []),
    };

    const lifecycle = await new AdminMemoryDataService({
      memoryStore: lifecycleStore,
      embeddingService,
    }).forSession(OPERATOR_SESSION).searchMemories('deleted topic');
    expect(lifecycle.results).toEqual([]);
    expect(lifecycle.diagnostics).toEqual({
      outcome: 'lifecycle_only',
      currentMatchCount: 0,
      lifecycle: { tombstonedCount: 1, supersededCount: 0 },
      privacyWithheldCount: 0,
      schema: 'available',
    });
    expect(JSON.stringify(lifecycle)).not.toContain('Protected deleted body');

    const noEmbedding = await new AdminMemoryDataService({
      memoryStore: lifecycleStore,
    }).forSession(OPERATOR_SESSION).searchMemories('schema status');
    expect(noEmbedding.diagnostics.outcome).toBe('schema_unavailable');
    expect(noEmbedding.diagnostics.schema).toBe('unavailable');

    vi.mocked(lifecycleStore.searchByEmbedding).mockResolvedValue([]);
    const absent = await new AdminMemoryDataService({
      memoryStore: lifecycleStore,
      embeddingService,
    }).forSession(OPERATOR_SESSION).searchMemories('absent topic');
    expect(absent.diagnostics.outcome).toBe('absent');
  });

  it('pages managed-scope memory scans past the store page clamp', async () => {
    // Simulates the Postgres listAdminMemories clamp: at most 2 rows per
    // page here, regardless of the requested limit.
    const clampedPageSize = 2;
    const scoped = Array.from({ length: 5 }, (_, index) => makeMemory(`scoped-${index}`, {
      scopeRef: { kind: 'project', id: 'greenhouse', label: 'Greenhouse' },
      scopeTags: ['project:greenhouse'],
    }));
    const listAdminMemories = vi.fn(async (options: { limit: number; offset: number }) => ({
      memories: scoped.slice(options.offset, options.offset + Math.min(options.limit, clampedPageSize)),
      total: scoped.length,
    }));
    const memoryStore = { listAdminMemories } as unknown as MemoryStorePort;
    const service = new AdminMemoryDataService({ memoryStore });

    const scopes = await service.forSession(OPERATOR_SESSION).listManagedScopes();
    expect(scopes.scopes).toEqual([expect.objectContaining({
      kind: 'project',
      id: 'greenhouse',
      memoryCount: 5,
    })]);
    // Every page request advances the offset by the rows actually returned.
    expect(listAdminMemories.mock.calls.map(call => call[0].offset)).toEqual([0, 2, 4]);

    const detail = await service.forSession(OPERATOR_SESSION).getManagedScopeDetail('project', 'greenhouse');
    expect(detail?.scope.memoryCount).toBe(5);
    expect(detail?.memories).toHaveLength(5);
  });

  it('delegates retention-class bulk updates to the memory store bulk path', async () => {
    const memoryStore = {
      bulkUpdate: vi.fn(async () => 2),
      getById: vi.fn(async () => {
        throw new Error('Garden retention bulk update should not read memories one by one');
      }),
      updateMemory: vi.fn(async () => {
        throw new Error('Garden retention bulk update should not update memories one by one');
      }),
    } as unknown as MemoryStorePort;
    const service = new AdminMemoryDataService({ memoryStore });

    const result = await service.forSession(OPERATOR_SESSION).bulkUpdate(['m1', 'missing', 'm2'], {
      memoryType: 'Relational',
      sensitivity: 'Confidential',
      retentionClass: 'Durable',
    });

    expect(result).toEqual({ ok: true, count: 2 });
    expect(memoryStore.bulkUpdate).toHaveBeenCalledWith(['m1', 'missing', 'm2'], {
      type: 'relational',
      sensitivity: 'confidential',
      retentionClass: 'durable',
    });
    expect(memoryStore.getById).not.toHaveBeenCalled();
    expect(memoryStore.updateMemory).not.toHaveBeenCalled();
  });
});

describe('AdminMemoryDataService high-intimacy body gate', () => {
  const BASE_NOW = Date.UTC(2026, 5, 1, 12, 0, 0);

  function makeGatedService(memories: PurrMemory[], options?: { now?: () => number }) {
    const memoryById = new Map(memories.map(memory => [memory.id, memory]));
    const memoryStore = {
      listAdminMemories: vi.fn(async () => ({
        memories,
        total: memories.length,
      })),
      getAdminMemoryPrivacySummary: vi.fn(async () => makePrivacySummary()),
      searchByEmbedding: vi.fn(async () => memories.map(memory => ({ ...memory, similarity: 0.9 }))),
      getById: vi.fn(async (id: string) => memoryById.get(id) ?? null),
    } as unknown as MemoryStorePort;
    const embeddingService: EmbeddingProviderPort = {
      dims: 3,
      embed: vi.fn(async () => new Float32Array([0.1, 0.2, 0.3])),
      embedBatch: vi.fn(async () => []),
    };
    const appendAuditTimelineEntry = vi.fn();
    const service = new AdminMemoryDataService({
      memoryStore,
      embeddingService,
      appendAuditTimelineEntry,
      ...(options?.now ? { now: options.now } : {}),
    });
    return { service, appendAuditTimelineEntry };
  }

  it('redacts intimate/confidential bodies in list and search by default, keeping metadata honest', async () => {
    const intimate = makeMemory('intimate-1', {
      sensitivity: 'intimate',
      text: 'A very private confession.',
      embedding: new Float32Array([0.5, 0.5, 0.5]),
    });
    const confidential = makeMemory('confidential-1', { sensitivity: 'confidential' });
    const personal = makeMemory('personal-1');
    const { service } = makeGatedService([intimate, confidential, personal]);

    const list = await service.forSession(OPERATOR_SESSION).listMemories();
    expect(list.elevation).toEqual({ elevated: false, ttlMs: 15 * 60 * 1_000 });

    const intimateView = list.memories.find(memory => memory.id === 'intimate-1');
    expect(intimateView?.bodyRedacted).toBe(true);
    expect(intimateView?.text).toBe(
      `[REDACTED intimate memory body — ${intimate.text.length} chars hidden. `
      + 'Reveal this memory or elevate Garden memory body access to view (both are audit-logged).]',
    );
    expect(intimateView?.bodyRedaction).toEqual({
      sensitivity: 'intimate',
      originalLength: intimate.text.length,
      reason: 'high_intimacy_sensitivity',
      revealHint: 'Reveal this memory or elevate Garden memory body access to view (both are audit-logged).',
    });
    // Metadata stays browsable; the body-derived embedding is stripped.
    expect(intimateView).toMatchObject({
      id: 'intimate-1',
      type: 'semantic',
      sensitivity: 'intimate',
      salience: 0.6,
      sourceRef: 'api:test:intimate-1',
      extractedAt: intimate.extractedAt,
    });
    expect(intimateView?.embedding).toBeUndefined();

    expect(list.memories.find(memory => memory.id === 'confidential-1')?.bodyRedacted).toBe(true);
    const personalView = list.memories.find(memory => memory.id === 'personal-1');
    expect(personalView?.bodyRedacted).toBeUndefined();
    expect(personalView?.text).toBe('Memory personal-1');

    const search = await service.forSession(OPERATOR_SESSION).searchMemories('confession');
    expect(search.results.find(memory => memory.id === 'intimate-1')?.bodyRedacted).toBe(true);
    expect(search.results.find(memory => memory.id === 'personal-1')?.bodyRedacted).toBeUndefined();
  });

  it('reveals a single memory body with an audited memory_access event and a TTL-bound grant', async () => {
    let now = BASE_NOW;
    const intimate = makeMemory('intimate-reveal', { sensitivity: 'intimate', text: 'Hidden truth.' });
    const { service, appendAuditTimelineEntry } = makeGatedService([intimate], { now: () => now });

    const redacted = await service.forSession(OPERATOR_SESSION).getMemoryDetail('intimate-reveal');
    expect(redacted?.memory.bodyRedacted).toBe(true);
    expect(appendAuditTimelineEntry).not.toHaveBeenCalled();

    const revealed = await service.forSession(OPERATOR_SESSION).revealMemory('intimate-reveal');
    expect(revealed?.memory.text).toBe('Hidden truth.');
    expect(revealed?.memory.bodyRedacted).toBeUndefined();
    expect(appendAuditTimelineEntry).toHaveBeenCalledWith(
      'memory_access',
      'allowed',
      'Operator revealed intimate memory "intimate-reveal" body (13 chars).',
      ['source=api:test:intimate-reveal'],
    );

    // The per-item grant persists across reads until the TTL expires.
    const stillVisible = await service.forSession(OPERATOR_SESSION).getMemoryDetail('intimate-reveal');
    expect(stillVisible?.memory.bodyRedacted).toBeUndefined();

    now = BASE_NOW + 15 * 60 * 1_000;
    const expired = await service.forSession(OPERATOR_SESSION).getMemoryDetail('intimate-reveal');
    expect(expired?.memory.bodyRedacted).toBe(true);
  });

  it('audits a denied memory_access event when revealing a missing memory', async () => {
    const { service, appendAuditTimelineEntry } = makeGatedService([]);
    expect(await service.forSession(OPERATOR_SESSION).revealMemory('missing')).toBeNull();
    expect(appendAuditTimelineEntry).toHaveBeenCalledWith(
      'memory_access',
      'denied',
      'Memory reveal failed: memory "missing" was not found.',
    );
  });

  it('elevates session body access with audit events and expires the elevation after the TTL', async () => {
    let now = BASE_NOW;
    const confidential = makeMemory('confidential-elevated', { sensitivity: 'confidential' });
    const { service, appendAuditTimelineEntry } = makeGatedService([confidential], { now: () => now });

    const status = service.forSession(OPERATOR_SESSION).elevateBodyAccess();
    expect(status).toEqual({
      elevated: true,
      expiresAt: BASE_NOW + 15 * 60 * 1_000,
      ttlMs: 15 * 60 * 1_000,
    });
    expect(appendAuditTimelineEntry).toHaveBeenCalledWith(
      'memory_access',
      'allowed',
      'Operator elevated Garden memory body access for 15 minutes; intimate/confidential memory bodies are visible.',
      [`expiresAt=${new Date(BASE_NOW + 15 * 60 * 1_000).toISOString()}`],
    );

    const elevatedList = await service.forSession(OPERATOR_SESSION).listMemories();
    expect(elevatedList.elevation.elevated).toBe(true);
    expect(elevatedList.memories[0]?.bodyRedacted).toBeUndefined();
    expect(elevatedList.memories[0]?.text).toBe('Memory confidential-elevated');

    now = BASE_NOW + 15 * 60 * 1_000;
    const expiredList = await service.forSession(OPERATOR_SESSION).listMemories();
    expect(expiredList.elevation).toEqual({ elevated: false, ttlMs: 15 * 60 * 1_000 });
    expect(expiredList.memories[0]?.bodyRedacted).toBe(true);
  });

  it('drops an active elevation immediately with an audit event', async () => {
    const confidential = makeMemory('confidential-dropped', { sensitivity: 'confidential' });
    const { service, appendAuditTimelineEntry } = makeGatedService([confidential]);

    service.forSession(OPERATOR_SESSION).elevateBodyAccess();
    const status = service.forSession(OPERATOR_SESSION).dropBodyElevation();
    expect(status.elevated).toBe(false);
    expect(appendAuditTimelineEntry).toHaveBeenCalledWith(
      'memory_access',
      'allowed',
      'Operator ended Garden memory body access elevation; intimate/confidential memory bodies are redacted again.',
    );

    const list = await service.forSession(OPERATOR_SESSION).listMemories();
    expect(list.memories[0]?.bodyRedacted).toBe(true);
  });


  it('scopes elevation and reveal grants to the requesting admin session', async () => {
    const intimate = makeMemory('intimate-cross-session', { sensitivity: 'intimate', text: 'Only for A.' });
    const { service } = makeGatedService([intimate]);
    const operatorA = service.forSession('cookie:operator-a');
    const operatorB = service.forSession('cookie:operator-b');

    operatorA.elevateBodyAccess();
    expect(operatorA.getBodyElevationStatus().elevated).toBe(true);
    expect(operatorB.getBodyElevationStatus().elevated).toBe(false);

    const listForA = await operatorA.listMemories();
    expect(listForA.memories[0]?.bodyRedacted).toBeUndefined();
    const listForB = await operatorB.listMemories();
    expect(listForB.elevation.elevated).toBe(false);
    expect(listForB.memories[0]?.bodyRedacted).toBe(true);

    // Per-item reveals are session-scoped too.
    operatorA.dropBodyElevation();
    await operatorA.revealMemory('intimate-cross-session');
    expect((await operatorA.getMemoryDetail('intimate-cross-session'))?.memory.bodyRedacted).toBeUndefined();
    expect((await operatorB.getMemoryDetail('intimate-cross-session'))?.memory.bodyRedacted).toBe(true);

    // Dropping B's (empty) elevation never disturbs A's grants.
    operatorB.dropBodyElevation();
    expect((await operatorA.getMemoryDetail('intimate-cross-session'))?.memory.bodyRedacted).toBeUndefined();
  });

  it('fail-closes to redacted bodies and refuses grants without a session identity', async () => {
    const intimate = makeMemory('intimate-anon', { sensitivity: 'intimate' });
    const { service } = makeGatedService([intimate]);
    const anonymous = service.forSession(null);

    expect(anonymous.getBodyElevationStatus().elevated).toBe(false);
    expect(() => anonymous.elevateBodyAccess()).toThrowError(
      'Garden memory body elevation requires an admin session identity',
    );
    await expect(anonymous.revealMemory('intimate-anon')).rejects.toThrowError(
      'Garden memory reveal requires an admin session identity',
    );
    const list = await anonymous.listMemories();
    expect(list.memories[0]?.bodyRedacted).toBe(true);

    // Even with another session elevated, the anonymous view stays redacted.
    service.forSession('cookie:operator-a').elevateBodyAccess();
    const stillRedacted = await anonymous.listMemories();
    expect(stillRedacted.memories[0]?.bodyRedacted).toBe(true);
  });

  it('gates managed scope detail memory bodies behind the same elevation', async () => {
    const intimate = makeMemory('intimate-scoped', {
      sensitivity: 'intimate',
      scopeRef: { kind: 'project', id: 'garden', label: 'Garden' },
      scopeTags: ['project:garden'],
    });
    const memoryStore = {
      listAdminMemories: vi.fn(async () => ({
        memories: [intimate],
        total: 1,
      })),
    } as unknown as MemoryStorePort;
    const service = new AdminMemoryDataService({ memoryStore });

    const detail = await service.forSession(OPERATOR_SESSION).getManagedScopeDetail('project', 'garden');
    expect(detail?.memories[0]?.memory.bodyRedacted).toBe(true);
    expect(detail?.elevation.elevated).toBe(false);

    service.forSession(OPERATOR_SESSION).elevateBodyAccess();
    const elevatedDetail = await service.forSession(OPERATOR_SESSION).getManagedScopeDetail('project', 'garden');
    expect(elevatedDetail?.memories[0]?.memory.bodyRedacted).toBeUndefined();
    expect(elevatedDetail?.memories[0]?.memory.text).toBe('Memory intimate-scoped');
  });
});

describe('AdminMemoryDataService fleet escalation-only elevation signal', () => {
  function fleetContext(
    overrides: Partial<Pick<FleetGardenRequestContext, 'action' | 'resource'>> = {},
  ): FleetGardenRequestContext {
    return Object.freeze({
      kind: 'fleet_principal',
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      decisionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      authorizationEventId: 'event-a',
      resolvedAt: '2030-01-01T00:00:00.000Z',
      versions: Object.freeze({
        authorityGeneration: 1,
        globalAuthEpoch: 1,
        sessionAuthnVersion: 1,
        sessionAuthzVersion: 1,
        bindingVersion: 1,
        grantVersion: 1,
        policyVersion: 1,
      }),
      issuedAt: 1,
      expiresAt: 2,
      actor: Object.freeze({
        kind: 'fleet_principal',
        principalId: 'principal-a',
        provider: 'discord',
        providerSubjectId: 'provider-a',
        contactId: 'contact-a',
        contactBindingId: 'binding-a',
        role: 'owner',
        operatorGrantId: 'grant-a',
        sessionRecordId: 'session-a',
        sessionAssurance: 'oauth',
        accessMode: 'sole_admin',
      }),
      action: overrides.action ?? 'memory.read.self',
      resource: Object.freeze({
        routeId: 'GET /api/admin/memory',
        scope: 'personal_workspace',
        area: 'memory',
        companionId: '11111111-1111-4111-8111-111111111111',
        pathParams: Object.freeze({}),
        query: Object.freeze({}),
        ...(overrides.resource ?? {}),
      }),
      subjectRelation: 'self_or_co_subject',
      authorization: Object.freeze({
        action: 'memory.read.self',
        baseRole: 'member',
        resource: Object.freeze({ scope: 'personal_workspace', area: 'memory' }),
        subjectRelation: 'self_or_co_subject',
        requirements: Object.freeze({
          assurance: 'oauth',
          confirmation: 'none',
          approvals: Object.freeze([]),
        }),
        publicAccess: 'never',
        recoveryAccess: 'forbidden',
      }),
    });
  }

  it('reports a zero elevation TTL on every fleet response so the UI switches to per-reveal escalation', async () => {
    const memoryStore = {
      listAdminMemories: vi.fn(async () => ({
        memories: [],
        total: 0,
      })),
      getAdminMemoryPrivacySummary: vi.fn(async () => makePrivacySummary()),
      getMemorySubjectClassifications: vi.fn(async () => new Map()),
    } as unknown as MemoryStorePort;
    const service = new AdminMemoryDataService({ memoryStore }, undefined, fleetContext());

    // A zero TTL is the one signal the admin-ui uses for escalation-only mode:
    // the gateway requires a per-reveal grant, so a non-zero window here would
    // show the plain (non-escalated) reveal button and the gateway would reject it.
    expect(service.getBodyElevationStatus(null)).toEqual({ elevated: false, ttlMs: 0 });
    const list = await service.listMemories(null);
    expect(list.elevation).toEqual({ elevated: false, ttlMs: 0 });
  });

  it('refuses a list as soon as one memory on it has no classification', async () => {
    const memories = [makeMemory('first'), makeMemory('second')];
    const classifications = new Map(memories.map(({ id }): [string, MemorySubjectClassification] => [id, {
      memoryId: id,
      subjectClass: 'single_contact',
      status: 'current',
      classifierVersion: MEMORY_SUBJECT_CLASSIFIER_VERSION,
      memoryRevision: 1,
      evidenceDigest: 'a'.repeat(64),
      evidence: ['explicit_subject_contact'],
      subjectContactIds: ['contact-a'],
      reasonClass: 'explicit_subject_contact',
      classifiedAt: 1,
      updatedAt: 1,
    }]));
    const memoryStore = fromPartial<MemoryStorePort>({
      listAdminMemories: async () => ({ memories, total: memories.length }),
      getAdminMemoryPrivacySummary: async () => makePrivacySummary(),
      getMemorySubjectClassifications: async () => classifications,
    });
    const service = new AdminMemoryDataService({ memoryStore }, undefined, fleetContext());

    expect((await service.listMemories(null)).memories.map(memory => memory.id)).toEqual(['first', 'second']);
    classifications.delete('second');
    await expect(service.listMemories(null)).rejects.toThrow('Memory subject projection changed');
  });

  it('reports privacy-withheld matches only to an owner diagnostic projection and returns no body', async () => {
    const protectedMemory = makeMemory('privacy-hidden', { text: 'Protected owner-only body' });
    const projectedStore = {
      getAdminMemoryPrivacySummary: vi.fn(async () => makePrivacySummary()),
      searchByEmbedding: vi.fn(async () => []),
      getMemorySubjectClassifications: vi.fn(async () => new Map()),
    } as unknown as MemoryStorePort;
    const fleetMemoryStore = {
      searchByEmbedding: vi.fn(async () => [{ ...protectedMemory, similarity: 0.99 }]),
    } as unknown as MemoryStorePort;
    const embeddingService: EmbeddingProviderPort = {
      dims: 3,
      embed: vi.fn(async () => new Float32Array([0.1, 0.2, 0.3])),
      embedBatch: vi.fn(async () => []),
    };
    const memberContext = fleetContext();
    const ownerContext: FleetGardenRequestContext = Object.freeze({
      ...memberContext,
      actor: Object.freeze({ ...memberContext.actor, role: 'owner' as const }),
    });
    const owner = new AdminMemoryDataService({
      memoryStore: projectedStore,
      fleetMemoryStore,
      embeddingService,
    }, undefined, ownerContext);

    const result = await owner.searchMemories(null, 'protected topic');

    expect(result.results).toEqual([]);
    expect(result.diagnostics).toEqual({
      outcome: 'privacy_withheld',
      currentMatchCount: 0,
      lifecycle: { tombstonedCount: 0, supersededCount: 0 },
      privacyWithheldCount: 1,
      schema: 'available',
    });
    expect(JSON.stringify(result)).not.toContain('Protected owner-only body');
  });

  it('keeps the real body-gate window for the standalone operator session', async () => {
    const memoryStore = {
      listAdminMemories: vi.fn(async () => ({
        memories: [],
        total: 0,
      })),
      getAdminMemoryPrivacySummary: vi.fn(async () => makePrivacySummary()),
    } as unknown as MemoryStorePort;
    const service = new AdminMemoryDataService({ memoryStore });

    expect(service.getBodyElevationStatus(OPERATOR_SESSION).ttlMs).toBe(15 * 60 * 1_000);
    const list = await service.listMemories(OPERATOR_SESSION);
    expect(list.elevation).toEqual({ elevated: false, ttlMs: 15 * 60 * 1_000 });
  });
});
