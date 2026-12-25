import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

import { EventBus } from '../../shared/event-bus.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { createGatewayAuditRotationScheduler } from './audit-rotation.js';
import { createPostgresGatewayAuditStore } from './postgres-audit.js';

const MAX_COUNT = 5;
const WAIT = { timeout: 5_000, interval: 20 };

let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness();
});

afterAll(async () => {
  await harness?.stop();
});

describe('gateway audit rotation against PostgreSQL', () => {
  it('rotates at start and periodically, survives a failed rotation, and stops', async () => {
    if (!harness) throw new Error('Postgres test harness is not available');
    const { databaseUrl } = await harness.createDatabase();
    const pool = new Pool({ connectionString: databaseUrl });
    const store = await createPostgresGatewayAuditStore(databaseUrl, { maxCount: MAX_COUNT }, { pool });
    const appendMany = async (prefix: string): Promise<void> => {
      for (let index = 0; index < MAX_COUNT + 3; index += 1) {
        await store.append({ method: `${prefix}.${index}`, decision: 'ALLOW' });
      }
    };
    const eventBus = new EventBus();
    const failures: string[] = [];
    eventBus.on('schedule.task.failed', ({ error }) => { failures.push(error); });
    const rotation = createGatewayAuditRotationScheduler({ eventBus, auditStore: store, intervalMs: 100 });

    try {
      await appendMany('start');
      // Appends leave rotation to the maintenance lane.
      expect(await store.count()).toBe(MAX_COUNT + 3);

      rotation.start();
      await vi.waitFor(async () => { expect(await store.count()).toBe(MAX_COUNT); }, WAIT);
      expect((await store.getRecent(1))[0]?.method).toBe(`start.${MAX_COUNT + 2}`);

      await appendMany('periodic');
      await vi.waitFor(async () => { expect(await store.count()).toBe(MAX_COUNT); }, WAIT);
      expect(failures).toEqual([]);

      await pool.query('ALTER TABLE gateway_audit RENAME TO gateway_audit_away');
      await vi.waitFor(() => { expect(failures[0]).toMatch(/gateway_audit/u); }, WAIT);
      await expect(store.append({ method: 'lost', decision: 'ALLOW' })).rejects.toThrow(/gateway_audit/u);
      await pool.query('ALTER TABLE gateway_audit_away RENAME TO gateway_audit');

      await appendMany('recovered');
      await vi.waitFor(async () => { expect(await store.count()).toBe(MAX_COUNT); }, WAIT);

      await rotation.stop();
      await appendMany('stopped');
      await new Promise(resolve => { setTimeout(resolve, 300); });
      expect(await store.count()).toBe(MAX_COUNT * 2 + 3);
    } finally {
      await rotation.stop();
      await pool.end();
    }
  });

  it('holds the age and size limits after one rotation', async () => {
    if (!harness) throw new Error('Postgres test harness is not available');
    const { databaseUrl } = await harness.createDatabase();
    const pool = new Pool({ connectionString: databaseUrl });
    let nowMs = 1_000;
    const store = await createPostgresGatewayAuditStore(
      databaseUrl,
      { maxAgeMs: 1_000, maxSizeBytes: 10_000 },
      { pool, now: () => nowMs },
    );
    try {
      await store.append({ method: 'expired', decision: 'ALLOW' });
      nowMs = 3_000;
      for (let index = 0; index < 150; index += 1) {
        await store.append({ method: 'fresh', decision: 'ALLOW', params: { note: 'x'.repeat(100) } });
      }

      await store.enforceRotation();

      expect(await store.getByMethod('expired')).toEqual([]);
      // Each fresh row counts 145 bytes, so the newest 68 fit the limit.
      const kept = await store.getByMethod('fresh', 200);
      expect(kept).toHaveLength(68);
      expect(kept[0]?.id).toBe(151);

      // The newest row stays even when it alone is over the limit.
      await store.append({ method: 'oversized', decision: 'ALLOW', params: { note: 'x'.repeat(20_000) } });
      await store.enforceRotation();
      expect((await store.getRecent(10)).map(entry => entry.method)).toEqual(['oversized']);
    } finally {
      await pool.end();
    }
  });
});
