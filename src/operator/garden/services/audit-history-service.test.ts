import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunChargeEvent } from '../../../shared/contracts/runtime.js';
import type { RunChargeLedgerEntry, RunChargeLedgerQuery } from '../../../shared/telemetry/charge-ledger.js';
import { recordFileIo } from '../../../test-support/recorded-file-io.js';
import {
  AdminAuditHistoryDataService,
  GardenAuditHistoryJsonlStore,
  type AdminAuditHistoryQuery,
  type GatewayAuditHistoryReader,
} from './audit-history-service.js';
import type { FleetGardenRequestContext } from '../garden-request-context.js';
import type { AdminAuditHistoryData } from '../types.js';

const TEST_OPAQUE_ID_KEYRING = {
  activeVersion: 'v1',
  keys: { v1: 'audit-history-test-secret-that-is-not-public' },
};

let tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'psfn-garden-audit-history-'));
  tempDirs.push(dir);
  return dir;
}

function fleetRequestContext(): FleetGardenRequestContext {
  const authorization = Object.freeze({
    action: 'settings.write' as const,
    baseRole: 'admin' as const,
    resource: Object.freeze({ scope: 'personal_workspace' as const, area: 'personal_settings' as const }),
    subjectRelation: 'current_companion' as const,
    requirements: Object.freeze({ assurance: 'oauth' as const, confirmation: 'explicit' as const,
      approvals: Object.freeze([]) }),
    publicAccess: 'never' as const,
    recoveryAccess: 'forbidden' as const,
  });
  return Object.freeze({
    kind: 'fleet_principal', requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    decisionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', authorizationEventId: 'event-a',
    resolvedAt: '2030-01-01T00:00:00.000Z', issuedAt: 1, expiresAt: 2,
    versions: Object.freeze({ authorityGeneration: 2, globalAuthEpoch: 3, sessionAuthnVersion: 5,
      sessionAuthzVersion: 7, bindingVersion: 11, grantVersion: 13, policyVersion: 17 }),
    actor: Object.freeze({ kind: 'fleet_principal', principalId: 'principal-a', provider: 'discord',
      providerSubjectId: '12345678901234567', contactId: 'contact-a', contactBindingId: 'binding-a',
      role: 'admin', operatorGrantId: 'grant-a', sessionRecordId: 'session-a',
      sessionAssurance: 'oauth', accessMode: 'multi_admin' }),
    action: 'settings.write',
    resource: Object.freeze({ routeId: 'PATCH /api/admin/settings', scope: 'personal_workspace',
      area: 'personal_settings', companionId: '11111111-1111-4111-8111-111111111111',
      pathParams: Object.freeze({}), query: Object.freeze({}) }),
    subjectRelation: 'current_companion', authorization,
  });
}

function makeChargeEvent(overrides: Partial<RunChargeEvent> = {}): RunChargeEvent {
  return {
    eventId: randomUUID(),
    timestampMs: 1_700_000_000_300,
    lane: 'interactive',
    surface: 'externalModelConsult',
    amount: 2,
    quota: 10,
    spentAfter: 2,
    remainingAfter: 8,
    lineage: {
      runId: 'run-a',
      rootRunId: 'run-a',
    },
    details: {
      provider: 'openrouter',
      model: 'test/model',
    },
    ...overrides,
  };
}

function gardenAuditLine(entry: { timestamp: number; narrative: string }): string {
  return JSON.stringify({
    schemaVersion: 1,
    recordType: 'garden_audit_history',
    entry: {
      id: `garden-audit-${String(entry.timestamp)}`,
      source: 'garden',
      sourceRecordId: `garden:${String(entry.timestamp)}:${entry.narrative}`,
      actionType: 'settings_change',
      decision: 'allowed',
      details: 'x'.repeat(300),
      ...entry,
    },
  });
}

describe('reading the Garden audit file', () => {
  const NOW = Date.parse('2026-09-01T12:00:00.000Z');
  const MINUTE = 60_000;
  const DAY = 24 * 60 * MINUTE;

  function serviceOn(path: string, now = NOW): AdminAuditHistoryDataService {
    return new AdminAuditHistoryDataService({
      gardenStore: new GardenAuditHistoryJsonlStore(path),
      gatewayReader: null,
      chargeLedger: null,
      scopeId: 'companion-a',
      opaqueIdKeyring: TEST_OPAQUE_ID_KEYRING,
      now: () => now,
    });
  }

  /** One line a minute up to now; the narrative carries the minutes it lies back. */
  function writeHistory(path: string, lines: number): void {
    writeFileSync(path, Array.from({ length: lines }, (_, index) => {
      const minutesAgo = lines - 1 - index;
      return `${gardenAuditLine({ timestamp: NOW - minutesAgo * MINUTE, narrative: `${String(minutesAgo)} minutes ago` })}\n`;
    }).join(''));
  }

  const append = (service: AdminAuditHistoryDataService, timestamp: number, narrative: string) => (
    service.appendGardenEntry({ actionType: 'settings_change', decision: 'allowed', narrative, timestamp })
  );

  const narratives = async (
    service: AdminAuditHistoryDataService,
    query: AdminAuditHistoryQuery = {},
  ) => (await service.getAuditHistory({ timeRange: 'all', ...query })).entries.map(entry => entry.narrative);

  it('reads for a page and for one of its lines the same however long the history has become', async () => {
    const path = join(makeTempDir(), 'garden-audit-history.jsonl');
    const bytesRead = async (lines: number): Promise<number[]> => {
      writeHistory(path, lines);
      const service = serviceOn(path);
      let shown: AdminAuditHistoryData | undefined;
      const page = await recordFileIo(async () => { shown = await service.getAuditHistory({ timeRange: 'all' }); });
      expect(shown).toMatchObject({ pagination: { hasNext: true } });
      const line = await recordFileIo(async () => { await service.getAuditHistoryDetail(shown!.entries.at(-1)!.id); });
      return [page.bytesRead, line.bytesRead];
    };

    const small = await bytesRead(500);
    expect(small[0]).toBeGreaterThan(0);
    await expect(bytesRead(20_000)).resolves.toEqual(small);
  });

  it('goes back only to the start of the time range when little happened in it', async () => {
    const path = join(makeTempDir(), 'garden-audit-history.jsonl');
    writeHistory(path, 20_000);
    const service = serviceOn(path);

    const io = await recordFileIo(async () => {
      const page = await service.getAuditHistory({ timeRange: '15m' });
      expect(page.entries.map(entry => entry.narrative)).toEqual(
        Array.from({ length: 16 }, (_, minutes) => `${String(minutes)} minutes ago`),
      );
      expect(page.pagination).toMatchObject({ hasPrevious: false, hasNext: false });
    });

    expect(io.bytesRead).toBeLessThan(statSync(path).size / 10);
  });

  it('shows every line once over all pages, also when many happened at the same moment', async () => {
    const path = join(makeTempDir(), 'garden-audit-history.jsonl');
    const service = serviceOn(path);
    for (let index = 0; index < 47; index += 1) {
      append(service, NOW - 1_000 + Math.floor(index / 9), `line ${String(index)}`);
    }

    const pages: string[][] = [];
    let hasNext = true;
    while (hasNext) {
      const page = await service.getAuditHistory({ limit: 5, offset: pages.length * 5, timeRange: 'all' });
      pages.push(page.entries.map(entry => entry.narrative));
      hasNext = page.pagination.hasNext;
    }

    expect(pages.map(page => page.length)).toEqual([...Array<number>(9).fill(5), 2]);
    expect(pages.flat()).toEqual(await narratives(service, { limit: 100 }));
    expect(new Set(pages.flat()).size).toBe(47);
  });

  it('looks for rare lines no further back than a line can be opened', async () => {
    const path = join(makeTempDir(), 'garden-audit-history.jsonl');
    writeHistory(path, 2_500);
    const service = serviceOn(path);

    await expect(narratives(service, { query: '1999 minutes ago' })).resolves.toEqual(['1999 minutes ago']);
    await expect(narratives(service, { query: '2000 minutes ago' })).resolves.toEqual([]);
  });

  it('sees a line another writer added, and fails on a line it cannot read', async () => {
    const path = join(makeTempDir(), 'garden-audit-history.jsonl');
    writeHistory(path, 2);
    const service = serviceOn(path);
    await expect(narratives(service)).resolves.toEqual(['0 minutes ago', '1 minutes ago']);

    appendFileSync(path, `${gardenAuditLine({ timestamp: NOW, narrative: 'from elsewhere' })}\n`);
    await expect(narratives(service)).resolves.toContain('from elsewhere');

    appendFileSync(path, 'not json\n');
    await expect(service.getAuditHistory({ timeRange: 'all' })).rejects.toThrow('Invalid Garden audit history');
  });

  it('keeps every line for the longest time range and forgets it later, a file at a time', async () => {
    const dir = makeTempDir();
    const path = join(dir, 'garden-audit-history.jsonl');
    const kept = async (day: number): Promise<string[]> => await narratives(serviceOn(path, NOW + day * DAY), { limit: 500 });

    for (let day = 0; day <= 95; day += 1) {
      append(serviceOn(path, NOW + day * DAY), NOW + day * DAY, `day ${String(day)}`);
      const lines = await kept(day);
      // Newest first, without a gap, at least 30 days and never much more than twice that.
      expect(lines).toEqual(Array.from({ length: lines.length }, (_, back) => `day ${String(day - back)}`));
      expect(lines.length).toBeGreaterThanOrEqual(Math.min(day, 30) + 1);
      expect(lines.length).toBeLessThanOrEqual(63);
      expect(readdirSync(dir).length).toBeLessThanOrEqual(2);
    }
  });

  it('looks at the age of the file once a day and reads only its first line for that', async () => {
    const path = join(makeTempDir(), 'garden-audit-history.jsonl');
    writeHistory(path, 20_000);
    const service = serviceOn(path);
    const cost = async (timestamp: number) => (await recordFileIo(() => append(service, timestamp, 'one more'))).bytesRead;

    const firstOfTheDay = await cost(NOW);
    expect(firstOfTheDay).toBeGreaterThan(0);
    expect(firstOfTheDay).toBeLessThan(statSync(path).size / 10);
    await expect(cost(NOW + 1)).resolves.toBe(0);
    await expect(cost(NOW + DAY)).resolves.toBe(firstOfTheDay);
  });

  it('puts a file whose first line cannot be read aside instead of losing the new line', async () => {
    const path = join(makeTempDir(), 'garden-audit-history.jsonl');
    const before = [3, 2, 1].map(ago => gardenAuditLine({ timestamp: NOW - ago, narrative: `${String(ago)} before` }));
    writeFileSync(path, `torn line\n${before.join('\n')}\n`);
    const service = serviceOn(path);

    append(service, NOW, 'after');

    await expect(narratives(service, { limit: 2 })).resolves.toEqual(['after', '1 before']);
  });
});

describe('AdminAuditHistoryDataService', () => {
  it('persists immutable request actor, decision, resource, and version attribution', async () => {
    const service = new AdminAuditHistoryDataService({
      gardenStore: new GardenAuditHistoryJsonlStore(join(makeTempDir(), 'garden-audit-history.jsonl')),
      gatewayReader: null,
      chargeLedger: null,
      scopeId: 'companion-a',
      opaqueIdKeyring: TEST_OPAQUE_ID_KEYRING,
      now: () => 1_700_000_000_500,
    });
    service.appendGardenEntry({
      actionType: 'settings_change',
      decision: 'allowed',
      narrative: 'Trusted request changed settings.',
      actor: 'operator',
      requestContext: fleetRequestContext(),
    });

    const data = await service.getAuditHistory({ source: 'garden', timeRange: 'all' });
    expect(data.entries[0]?.requestAttribution).toMatchObject({
      actor: { kind: 'fleet_principal', principalId: 'principal-a', contactId: 'contact-a', role: 'admin' },
      companionId: '11111111-1111-4111-8111-111111111111',
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      decisionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      action: 'settings.write',
      routeId: 'PATCH /api/admin/settings',
      subjectRelation: 'current_companion',
      authorityVersions: { authorityGeneration: 2, sessionAuthzVersion: 7, policyVersion: 17 },
    });
  });

  it('merges persisted Garden audit, gateway audit, and charge ledger history with paging', async () => {
    const dir = makeTempDir();
    const gardenStore = new GardenAuditHistoryJsonlStore(join(dir, 'garden-audit-history.jsonl'));
    const gatewayReader: GatewayAuditHistoryReader = vi.fn(() => ({
      entries: [
        {
          id: 7,
          timestamp: 1_700_000_000_200,
          method: 'fs.write',
          decision: 'DENY',
          paramsJson: '{"path":"/blocked"}',
          durationMs: 4,
          error: 'policy denied',
        },
      ],
      total: 1,
      limit: 2_000,
      offset: 0,
    }));
    const chargeLedger = {
      listEntries: vi.fn(async (_query?: RunChargeLedgerQuery): Promise<RunChargeLedgerEntry[]> => [
        {
          schemaVersion: 1,
          recordType: 'charge_event',
          eventId: 'charge-1',
          recordedAtMs: 1_700_000_000_301,
          event: makeChargeEvent(),
          metadata: {
            provider: 'openrouter',
            model: 'test/model',
          },
        },
      ]),
    };
    const service = new AdminAuditHistoryDataService({
      gardenStore,
      gatewayReader,
      chargeLedger,
      scopeId: 'companion-a',
      opaqueIdKeyring: TEST_OPAQUE_ID_KEYRING,
      now: () => 1_700_000_000_500,
    });

    service.appendGardenEntry({
      actionType: 'settings_change',
      decision: 'allowed',
      narrative: 'Operator updated runtime settings.',
      actor: 'operator',
      timestamp: 1_700_000_000_100,
    });

    const data = await service.getAuditHistory({
      timeRange: 'all',
      limit: 2,
      offset: 0,
    });

    expect(data.pagination).toEqual({
      limit: 2,
      offset: 0,
      hasPrevious: false,
      hasNext: true,
    });
    expect(data.entries.map(entry => entry.source)).toEqual(['charge', 'gateway']);
    expect(data.entries[0]).toMatchObject({
      actionType: 'charge_decision',
      decision: 'allowed',
    });
    expect(data.entries[1]).toMatchObject({
      actionType: 'gateway_policy',
      decision: 'denied',
    });

    const last = await service.getAuditHistory({ timeRange: 'all', limit: 2, offset: 2 });
    expect(last.entries.map(entry => entry.source)).toEqual(['garden']);
    expect(last.pagination).toMatchObject({ hasPrevious: true, hasNext: false });
    expect(chargeLedger.listEntries).toHaveBeenLastCalledWith({ limit: 2_000 });

    // The ledger answers a recent range from memory, but only when it is told the range.
    await service.getAuditHistory({ timeRange: '24h' });
    expect(chargeLedger.listEntries).toHaveBeenLastCalledWith({
      limit: 2_000,
      sinceMs: 1_700_000_000_500 - 24 * 60 * 60 * 1_000,
    });
  });

  it.each(['AUTONOMOUS_TIER_REQUIRED', 'REQUIRES_HUMAN_APPROVAL'] as const)(
    'maps gateway escalation class %s to a pending-approval audit decision',
    async (decision) => {
      const service = new AdminAuditHistoryDataService({
        gardenStore: new GardenAuditHistoryJsonlStore(join(makeTempDir(), 'garden-audit-history.jsonl')),
        gatewayReader: () => ({
          entries: [{
            id: 8,
            timestamp: 1_700_000_000_200,
            method: 'fs.write',
            decision,
            paramsJson: '{"path":"/outside"}',
            durationMs: null,
            error: null,
          }],
          total: 1,
          limit: 2_000,
          offset: 0,
        }),
        chargeLedger: null,
        scopeId: 'companion-a',
        opaqueIdKeyring: TEST_OPAQUE_ID_KEYRING,
        now: () => 1_700_000_000_500,
      });

      const data = await service.getAuditHistory({
        source: 'gateway',
        decision: 'needs_approval',
        timeRange: 'all',
      });

      expect(data.entries).toHaveLength(1);
      expect(data.entries[0]).toMatchObject({
        actionType: 'gateway_policy',
        decision: 'needs_approval',
      });
    },
  );

  it('filters historical audit rows by source, action type, decision, and text', async () => {
    const dir = makeTempDir();
    const service = new AdminAuditHistoryDataService({
      gardenStore: new GardenAuditHistoryJsonlStore(join(dir, 'garden-audit-history.jsonl')),
      gatewayReader: null,
      chargeLedger: null,
      scopeId: 'companion-a',
      opaqueIdKeyring: TEST_OPAQUE_ID_KEYRING,
      now: () => 1_700_000_000_500,
    });

    service.appendGardenEntry({
      actionType: 'confirmation',
      decision: 'denied',
      narrative: 'Operator resolved confirmation abc: denied.',
      actor: 'operator',
      timestamp: 1_700_000_000_200,
    });
    service.appendGardenEntry({
      actionType: 'tool_activation',
      decision: 'allowed',
      narrative: 'Adaptive tool "repo_diff" was activated.',
      actor: 'companion',
      timestamp: 1_700_000_000_100,
    });

    const data = await service.getAuditHistory({
      source: 'garden',
      actionType: 'confirmation',
      decision: 'denied',
      query: 'abc',
      timeRange: 'all',
    });

    expect(data.entries).toHaveLength(1);
    expect(data.entries[0]).toMatchObject({
      actionType: 'confirmation',
      decision: 'denied',
      actor: 'operator',
    });
  });

  it('keeps raw source records out of list payloads and resolves them only by scoped opaque id', async () => {
    const dir = makeTempDir();
    const gatewayReader: GatewayAuditHistoryReader = () => ({
      entries: [{
        id: 7,
        timestamp: 1_700_000_000_200,
        method: 'external.call',
        decision: 'ALLOW',
        paramsJson: '{"authorization":"partner-secret"}',
        durationMs: 4,
        error: 'upstream rejected partner-secret',
      }],
      total: 1,
      limit: 2_000,
      offset: 0,
    });
    const makeService = (
      scopeId: string,
      opaqueIdKeyring = TEST_OPAQUE_ID_KEYRING,
    ) => new AdminAuditHistoryDataService({
      gardenStore: new GardenAuditHistoryJsonlStore(join(dir, `${scopeId}.jsonl`)),
      gatewayReader,
      chargeLedger: null,
      scopeId,
      opaqueIdKeyring,
      now: () => 1_700_000_000_500,
    });
    const service = makeService('companion-a');

    const list = await service.getAuditHistory({ timeRange: 'all' });
    const repeatedList = await makeService('companion-a').getAuditHistory({ timeRange: 'all' });
    const otherCompanion = makeService('companion-b');
    const otherList = await otherCompanion.getAuditHistory({ timeRange: 'all' });

    expect(list.entries).toHaveLength(1);
    expect(list.entries[0]?.id).toMatch(/^audit_[A-Za-z0-9_-]{43}$/);
    expect(list.entries[0]?.id).toBe(repeatedList.entries[0]?.id);
    expect(list.entries[0]?.id).not.toBe(otherList.entries[0]?.id);
    expect(JSON.stringify(list)).not.toContain('partner-secret');
    expect(list.entries[0]?.details).toBe('durationMs=4 error=present');
    expect(list.entries[0]).not.toHaveProperty('raw');
    expect(list.entries[0]).not.toHaveProperty('sourceRecordId');

    const detail = await service.getAuditHistoryDetail(list.entries[0]!.id);
    expect(detail.entry).toEqual(list.entries[0]);
    expect(detail.raw).toMatchObject({
      paramsJson: expect.stringContaining('partner-secret'),
      error: expect.stringContaining('partner-secret'),
    });
    await expect(otherCompanion.getAuditHistoryDetail(list.entries[0]!.id)).rejects.toThrow(/not found/i);

    const otherKey = makeService('companion-a', {
      activeVersion: 'v2',
      keys: { v2: 'different-server-only-secret' },
    });
    const otherKeyList = await otherKey.getAuditHistory({ timeRange: 'all' });
    expect(otherKeyList.entries[0]?.id).not.toBe(list.entries[0]?.id);
    await expect(otherKey.getAuditHistoryDetail(list.entries[0]!.id)).rejects.toThrow(/not found/i);
  });

  it('fails closed without a usable server-side opaque-id key', () => {
    const dir = makeTempDir();
    expect(() => new AdminAuditHistoryDataService({
      gardenStore: new GardenAuditHistoryJsonlStore(join(dir, 'audit.jsonl')),
      gatewayReader: null,
      chargeLedger: null,
      scopeId: 'companion-a',
      opaqueIdKeyring: { activeVersion: 'missing', keys: {} },
    })).toThrow(/opaque.*key/i);
  });

  it('does not permit offline derivation from predictable sequential source ids', async () => {
    const dir = makeTempDir();
    const service = new AdminAuditHistoryDataService({
      gardenStore: new GardenAuditHistoryJsonlStore(join(dir, 'audit.jsonl')),
      gatewayReader: () => ({
        entries: [7, 8].map(id => ({
          id,
          timestamp: id,
          method: 'fs.read',
          decision: 'ALLOW' as const,
          paramsJson: '{}',
          durationMs: 1,
          error: null,
        })),
        total: 2,
        limit: 2_000,
        offset: 0,
      }),
      chargeLedger: null,
      scopeId: 'companion-a',
      opaqueIdKeyring: TEST_OPAQUE_ID_KEYRING,
    });

    const list = await service.getAuditHistory({ timeRange: 'all' });
    const unkeyedOfflineGuess = `audit_${createHash('sha256')
      .update('companion-a')
      .update('\0')
      .update('gateway')
      .update('\0')
      .update('7')
      .digest('base64url')}`;

    expect(new Set(list.entries.map(entry => entry.id)).size).toBe(2);
    expect(list.entries.map(entry => entry.id)).not.toContain(unkeyedOfflineGuess);
  });

  it('does not expose arbitrary gateway reader failures in list-visible source status', async () => {
    const dir = makeTempDir();
    const service = new AdminAuditHistoryDataService({
      gardenStore: new GardenAuditHistoryJsonlStore(join(dir, 'audit.jsonl')),
      gatewayReader: () => {
        throw new Error('postgres password=partner-secret');
      },
      chargeLedger: null,
      scopeId: 'companion-a',
      opaqueIdKeyring: TEST_OPAQUE_ID_KEYRING,
    });

    const list = await service.getAuditHistory({ timeRange: 'all' });

    expect(list.sources.gateway).toEqual({
      available: false,
      message: 'Gateway audit history could not be read.',
    });
    expect(JSON.stringify(list)).not.toContain('partner-secret');
  });

  it('filters only inside the same bounded unfiltered source window used by detail lookup', async () => {
    const dir = makeTempDir();
    const calls: Array<Record<string, unknown>> = [];
    const recentAllowed = Array.from({ length: 2_000 }, (_, index) => ({
      id: index + 1,
      timestamp: 10_000 - index,
      method: 'fs.read',
      decision: 'ALLOW' as const,
      paramsJson: '{}',
      durationMs: 1,
      error: null,
    }));
    const olderDenied = {
      id: 2_001,
      timestamp: 7_999,
      method: 'fs.read',
      decision: 'DENY' as const,
      paramsJson: '{}',
      durationMs: 1,
      error: 'denied',
    };
    const gatewayReader: GatewayAuditHistoryReader = query => {
      calls.push(query as Record<string, unknown>);
      const entries = query.decision === 'DENY'
        ? [olderDenied]
        : recentAllowed.slice(0, query.limit);
      return { entries, total: entries.length, limit: query.limit, offset: 0 };
    };
    const service = new AdminAuditHistoryDataService({
      gardenStore: new GardenAuditHistoryJsonlStore(join(dir, 'audit.jsonl')),
      gatewayReader,
      chargeLedger: null,
      scopeId: 'companion-a',
      opaqueIdKeyring: TEST_OPAQUE_ID_KEYRING,
      now: () => 20_000,
    });

    const list = await service.getAuditHistory({ decision: 'denied', timeRange: 'all' });

    expect(list.entries).toEqual([]);
    expect(calls).toEqual([{ limit: 2_000 }]);
  });
});
