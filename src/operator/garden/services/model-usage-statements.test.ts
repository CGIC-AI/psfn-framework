import type { IncomingMessage, ServerResponse } from 'node:http';
import { fromPartial } from '@total-typescript/shoehorn';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { PostgresModelUsageStore } from '../../../persistence/postgres/model-usage-store.js';
import { createCompanionId } from '../../../shared/routing/companion-id.js';
import { resolveFleetModelUsageInternalRequestTarget } from '../../../shared/telemetry/fleet-model-usage-request.js';
import { buildAdminOverviewRoutes } from '../routes/overview-routes.js';
import { AdminAttentionDigestDataService } from './attention-digest-service.js';
import { AdminDashboardDataService } from './dashboard-service.js';
import { SingleCompanionFleetModelUsageService } from './fleet-model-usage-service.js';
import { AdminModelUsageDataService } from './model-usage-service.js';

const COMPANION_ID = createCompanionId('11111111-1111-4111-8111-111111111111');

/** A ledger without a single call that remembers what it was asked. */
function emptyLedger() {
  const statements: string[] = [];
  const pool = fromPartial<Pool>({
    query: async (sql: string) => {
      if (sql.includes('to_regclass')) {
        return { rows: [{ ledger_table: 'model_usage_events', can_select: true }] };
      }
      statements.push(sql);
      return { rows: [] };
    },
  });
  const store = new PostgresModelUsageStore(pool, { companionId: COMPANION_ID }, { access: 'read_only' });
  return { service: new AdminModelUsageDataService(store), statements };
}

async function getModelUsage(service: AdminModelUsageDataService, url: string): Promise<Record<string, unknown>> {
  const route = buildAdminOverviewRoutes(fromPartial({
    config: { companionId: COMPANION_ID },
    modelUsageService: service,
  })).find(candidate => candidate.method === 'GET' && candidate.match('/api/admin/model-usage'));
  const body = await new Promise<string>((resolve) => {
    route?.handle(
      fromPartial<IncomingMessage>({ url, headers: {} }),
      fromPartial<ServerResponse>({
        writeHead: () => fromPartial({}),
        end: (text: string) => { resolve(text); return fromPartial({}); },
      }),
      {},
    );
  });
  return JSON.parse(body) as Record<string, unknown>;
}

const overWholeLedger = (sql: string): boolean => !sql.includes('telemetry_visibility =');

describe('statements a page sends to the usage ledger', () => {
  it('reads totals and buckets of the dashboard in one pass, beside the newest call', async () => {
    const { service, statements } = emptyLedger();
    const dashboard = new AdminDashboardDataService(fromPartial({
      modelUsageService: service,
      eventBus: { on: () => () => undefined },
      getMemoryStatsForRequest: async () => ({ total: 0, avgSalience: 0, byType: {} }),
      sessionStore: { listChannels: () => [] },
      scheduler: { taskCount: 0 },
      shardManager: { getActiveCount: () => 0 },
    }));

    const { stats } = await dashboard.getDashboardData({ costWindow: 'month' });

    expect(stats.modelUsage.freshness.state).toBe('fresh');
    expect(statements).toHaveLength(2);
    expect(statements.filter(overWholeLedger)).toHaveLength(1);
  });

  it.each([
    // Whole ledger and details each look up where an open range starts; nothing precedes it.
    { range: 'all', statements: 13 },
    { range: 'month', statements: 12 },
  ])('answers the accounting page for $range without a second request', async ({ range, statements: expected }) => {
    const { service, statements } = emptyLedger();

    const answer = await getModelUsage(
      service,
      `/api/admin/model-usage?range=${range}&timezone=UTC&bucket=auto&groupBy=model&topN=50&limit=100`,
    );

    expect(answer).toMatchObject({ byChannel: [], byModel: [], groups: [], totals: { calls: 0 } });
    expect(answer).not.toHaveProperty('recentEvents');
    expect(statements).toHaveLength(expected);
    // Totals, buckets, and the previous period or the start of an open range.
    expect(statements.filter(overWholeLedger)).toHaveLength(3);
  });

  it('answers one companion of the cluster page with what that page shows', async () => {
    const fromRoute = emptyLedger();
    const answer = await getModelUsage(
      fromRoute.service,
      resolveFleetModelUsageInternalRequestTarget({ range: 'month', timezone: 'UTC' }, Date.now()),
    );
    expect(answer).not.toHaveProperty('eventPage');
    expect(fromRoute.statements).toHaveLength(4);

    const alone = emptyLedger();
    const page = await new SingleCompanionFleetModelUsageService({
      companionId: COMPANION_ID,
      modelUsage: alone.service,
    }).getFleetModelUsage({ range: 'month', timezone: 'UTC' });
    expect(page.coverage.complete).toBe(true);
    expect(alone.statements).toHaveLength(4);
  });

  it('counts the calls of the day and their failures for the attention digest', async () => {
    const { service, statements } = emptyLedger();
    const digest = await new AdminAttentionDigestDataService(fromPartial({
      companionId: COMPANION_ID,
      modelUsage: service,
    })).getDigest();

    expect(digest.modelCalls).toMatchObject({ state: 'ok', totalCalls: 0, failuresByClassAndOrigin: [] });
    expect(statements).toHaveLength(2);
  });
});
