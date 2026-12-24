// Wiring proof for the passive Blind Reviewer lane: it stays off unless the
// operator turns it on and a durable window is actually reachable, it never
// touches the database while disabled, it opens its window while the process
// may still create tables, and a window that cannot be opened is reported by
// every run without stopping the start.

import { fromPartial } from '@total-typescript/shoehorn';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { wireBlindReviewLane } from './blind-review-lane.js';
import { PostgresCogSecBlindReviewStore } from '../../../persistence/postgres/cogsec-blind-review-store.js';
import {
  PostgresRuntimeReadiness,
  runtimePostgresReadiness,
} from '../../../persistence/postgres/runtime-readiness.js';
import {
  InMemoryBlindReviewStore,
  blindReviewTestConfig,
} from '../../../core/cogsec/blind-review/blind-review.test-support.js';
import type { LLMProviderPort } from '../../../core/agent/contracts.js';
import type { IntakePolicyConfig } from '../../../system/config/intake-policy-config.js';
import type { SchedulerRuntimeConfig } from '../../../system/config/scheduler-config.js';
import type { SessionManager } from '../../../core/session/manager.js';
import type { SessionStore } from '../../../persistence/sessions/store.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';

const DATABASE_URL = 'postgresql://example.invalid:5432/psfn-blind-review';

let root: string;

function logDouble() {
  return { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
}

function deps(overrides: { enabled?: boolean; postgresDatabaseUrl?: string } = {}) {
  const log = logDouble();
  return {
    log,
    input: {
      schedulerConfig: fromPartial<SchedulerRuntimeConfig>({
        blindReviewer: blindReviewTestConfig({ root: { enabled: overrides.enabled ?? true } }),
      }),
      intakePolicy: fromPartial<IntakePolicyConfig>({ mode: 'boundary' }),
      // No sessions: the lane ingests nothing and never reaches a model.
      sessionManager: fromPartial<SessionManager>({
        listRecentSessions: () => [],
        isSessionRetiredOrQuarantined: () => false,
      }),
      sessionStore: fromPartial<SessionStore>({ getRecentSourceTurnRecords: () => [] }),
      llmProvider: fromPartial<LLMProviderPort>({}),
      postgresDatabaseUrl: overrides.postgresDatabaseUrl ?? DATABASE_URL,
      config: fromPartial<SubstrateConfig>({}),
      companionDataDir: root,
      log: fromPartial<Parameters<typeof wireBlindReviewLane>[0]['log']>(log),
    },
  };
}

/** The process-wide ledger is sealed once; each test gets its own. */
function freshReadinessLedger(): PostgresRuntimeReadiness {
  const ledger = new PostgresRuntimeReadiness();
  vi.spyOn(runtimePostgresReadiness, 'start').mockImplementation((...args) => ledger.start(...args));
  return ledger;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'psfn-blind-review-wiring-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('wireBlindReviewLane', () => {
  it('stays off, and opens no database connection, while the owner file disables it', () => {
    const connect = vi.spyOn(PostgresCogSecBlindReviewStore, 'connect');
    const { log, input } = deps({ enabled: false });
    expect(wireBlindReviewLane(input)).toBeNull();
    expect(connect).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('disabled by scheduler.json'));
  });

  it('refuses loudly when it is enabled without a durable window to write to', () => {
    const { log, input } = deps({ postgresDatabaseUrl: '  ' });
    expect(wireBlindReviewLane(input)).toBeNull();
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('NOT wired'));
  });

  it('opens its window during startup, so that the first due run after Ready finds it open', async () => {
    const readiness = freshReadinessLedger();
    // The real store creates its tables on connect, and the runtime refuses that after Ready.
    const connect = vi.spyOn(PostgresCogSecBlindReviewStore, 'connect').mockImplementation(async () => {
      readiness.assertStartupWorkAllowed('ensure schema');
      return fromPartial<PostgresCogSecBlindReviewStore>(new InMemoryBlindReviewStore());
    });
    const lane = wireBlindReviewLane(deps().input);
    await expect(readiness.sealBeforeReady()).resolves.toMatchObject({ phase: 'ready', degraded: [] });
    await expect(lane?.runIfDue()).resolves.toBe(true);
    await expect(lane?.reader.countRows()).resolves.toMatchObject({ total: 0 });
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('honors the owner-file interval as a due-gate over the shared maintenance tick', async () => {
    vi.spyOn(PostgresCogSecBlindReviewStore, 'connect')
      .mockResolvedValue(fromPartial<PostgresCogSecBlindReviewStore>(new InMemoryBlindReviewStore()));
    const { input } = deps();
    const lane = wireBlindReviewLane(input);
    const startedAtMs = 1_700_000_000_000;
    await expect(lane?.runIfDue(startedAtMs)).resolves.toBe(true);
    await expect(lane?.runIfDue(startedAtMs + 60_000)).resolves.toBe(false);
    await expect(lane?.runIfDue(startedAtMs + 4_000_000)).resolves.toBe(true);
  });

  it('does not stop the start when its window cannot be opened, and says so on every run', async () => {
    const readiness = freshReadinessLedger();
    vi.spyOn(PostgresCogSecBlindReviewStore, 'connect').mockRejectedValue(new Error('permission denied for schema'));
    const lane = wireBlindReviewLane(deps().input);
    await expect(readiness.sealBeforeReady()).resolves.toMatchObject({
      phase: 'ready',
      degraded: [{ store: 'cogsec_blind_review', requirement: 'optional', mismatch: 'permission denied for schema' }],
    });
    await expect(lane?.runIfDue()).rejects.toThrow('could not be opened at startup');
    await expect(lane?.runIfDue()).rejects.toThrow('could not be opened at startup');
    await expect(lane?.reader.readState()).rejects.toThrow('could not be opened at startup');
  });
});
