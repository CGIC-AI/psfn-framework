// The first custody write of a day also starts the clean-up of rows past their
// retention. A turn waits for that write, never for the clean-up.

import type { Pool } from 'pg';
import { fromAny } from '@total-typescript/shoehorn';
import { describe, expect, it, vi } from 'vitest';
import { buildContextSourceManifest } from '../../core/cogsec/disclosure/context-source-manifest.js';
import { buildCustodySnapshot, custodyIdentity } from '../../core/cogsec/disclosure/custody-snapshot.js';
import { beginDisclosureAccumulation } from '../../core/cogsec/disclosure/decision.js';
import {
  egressContentSha256,
  egressDeliveryRef,
  validateEgressDeliveryRecord,
} from '../../core/cogsec/disclosure/egress-delivery-record.js';
import {
  clearDiagnosticLogRingBufferForTests,
  getRecentDiagnosticLogRecords,
} from '../../shared/logger.js';
import { PostgresCustodySnapshotStore } from './custody-snapshot-store.js';
import { PostgresEgressDeliveryRecordStore } from './egress-delivery-record-store.js';

const RETENTION_DAYS = 90;
const NOW_MS = 1_800_000_000_000;
const TURN_ID = '01936f2c-4a1b-7c3d-8e5f-0a1b2c3d4e5f';
const TURN_REF = `turn:${TURN_ID}`;
const attempt = custodyIdentity('tool-call-1');

const WRITES: ReadonlyArray<readonly [string, (pool: Pool) => Promise<unknown>]> = [
  ['a custody snapshot', async pool => (await PostgresCustodySnapshotStore.fromPool(pool, RETENTION_DAYS))
    .record(buildCustodySnapshot({
      lineage: beginDisclosureAccumulation({
        generationContextRef: TURN_REF,
        classifierVersion: 'disclosure/v1',
        classifiedAt: new Date(NOW_MS).toISOString(),
      }),
      turnId: TURN_ID,
      requestId: 'message-1',
    }))],
  ['a context manifest', async pool => (await PostgresCustodySnapshotStore.fromPool(pool, RETENTION_DAYS))
    .recordContextManifest(buildContextSourceManifest({ turnId: TURN_ID, blocks: [] }))],
  ['a delivery record', async pool => (await PostgresEgressDeliveryRecordStore.fromPool(pool, RETENTION_DAYS))
    .record(validateEgressDeliveryRecord({
      schemaVersion: 1,
      deliveryRef: egressDeliveryRef(TURN_REF, attempt),
      generationContextRef: TURN_REF,
      turnId: TURN_ID,
      attempt,
      owner: { kind: 'system' },
      surface: 'tool_egress',
      disposition: 'released',
      enforcementPosture: 'shadow',
      contentSha256: egressContentSha256('The tram is late.'),
      outcome: 'auto_shareable',
      decisionAllowed: true,
      custodySnapshotRef: TURN_REF,
      sourceCount: 0,
      hasUnclassifiedSource: false,
      effectiveSensitivity: 'public',
      recordedAtMs: NOW_MS,
    }))],
];

/** A database in which every row is new and a clean-up answers as the test says. */
function databaseWith(cleanUp: () => Promise<unknown>): Pool {
  return fromAny({
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => undefined }),
    query: async (text: string) => (text.startsWith('DELETE') ? await cleanUp() : { rows: [{}] }),
  });
}

describe.each(WRITES)('%s', (_what, write) => {
  it('is written although the clean-up never ends', async () => {
    const cleanUp = vi.fn(() => new Promise<never>(() => undefined));

    await expect(write(databaseWith(cleanUp))).resolves.toBe('recorded');

    expect(cleanUp).toHaveBeenCalledOnce();
  });

  it('is written although the clean-up fails, and the log says so', async () => {
    clearDiagnosticLogRingBufferForTests();

    await expect(write(databaseWith(async () => { throw new Error('the table is gone'); })))
      .resolves.toBe('recorded');

    await vi.waitFor(() => {
      expect(getRecentDiagnosticLogRecords()).toMatchObject([
        { level: 'error', message: expect.stringContaining('Clean-up') },
      ]);
    });
  });
});
