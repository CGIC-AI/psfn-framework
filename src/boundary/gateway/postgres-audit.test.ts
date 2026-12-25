import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearDiagnosticLogRingBufferForTests,
  getRecentDiagnosticLogRecords,
} from '../../shared/logger.js';
import {
  createPostgresGatewayAuditStoreFromPool,
  type PostgresGatewayAuditStoreOptions,
} from './postgres-audit.js';

interface QueryResult<Row> {
  rows: Row[];
  rowCount?: number;
}

interface AuditRow {
  id: number;
  timestamp: number;
  method: string;
  decision: string;
  paramsJson: string | null;
  durationMs: number | null;
  error: string | null;
}

class FakeAuditPool {
  private rows: AuditRow[] = [];
  private nextId = 1;
  /** What every session of its own was told, and whether it was closed in the end. */
  readonly sessions: Array<{ statements: string[]; closed: boolean }> = [];

  async connect() {
    const session = { statements: [] as string[], closed: false };
    this.sessions.push(session);
    return {
      on: () => undefined,
      release: (close?: boolean) => { session.closed = close === true; },
      /** Like the driver: gives a statement up after `query_timeout`. */
      query: async (statement: { text: string; values?: unknown[]; query_timeout?: number }) => {
        session.statements.push(statement.text);
        const limit = Promise.withResolvers<never>();
        const timer = setTimeout(
          () => { limit.reject(new Error('Query read timeout')); },
          statement.query_timeout ?? 2 ** 31 - 1,
        );
        try {
          return await Promise.race([this.query(statement.text, statement.values), limit.promise]);
        } finally {
          clearTimeout(timer);
        }
      },
    };
  }

  seed(row: Omit<AuditRow, 'id'>): number {
    const id = this.nextId++;
    this.rows.push({ id, ...row });
    return id;
  }

  async query<Row>(text: string, values: readonly unknown[] = []): Promise<QueryResult<Row>> {
    const normalized = text.replace(/\s+/g, ' ').trim();

    if (normalized.startsWith('SET statement_timeout')) return { rows: [] };

    if (normalized.startsWith('INSERT INTO gateway_audit')) {
      const [timestamp, method, decision, paramsJson, durationMs, error] = values as [
        number,
        string,
        string,
        string | null,
        number | null,
        string | null,
      ];
      const row: AuditRow = {
        id: this.nextId++,
        timestamp,
        method,
        decision,
        paramsJson,
        durationMs,
        error,
      };
      this.rows.push(row);
      return { rows: [{ id: row.id } as Row] };
    }

    if (normalized.startsWith('UPDATE gateway_audit SET duration_ms')) {
      const [durationMs, error, id] = values as [number, string | null, number];
      const row = this.rows.find(entry => entry.id === id);
      if (row) {
        row.durationMs = durationMs;
        row.error = error;
      }
      return { rows: [] };
    }

    if (normalized.startsWith('DELETE FROM gateway_audit WHERE timestamp < $1')) {
      const [threshold] = values as [number];
      this.rows = this.rows.filter(row => row.timestamp >= threshold);
      return { rows: [], rowCount: 0 };
    }

    if (normalized.includes('DELETE FROM gateway_audit') && normalized.includes('ORDER BY timestamp DESC, id DESC OFFSET $1')) {
      const [offset] = values as [number];
      const keep = [...this.rows].sort((left, right) => right.timestamp - left.timestamp || right.id - left.id);
      const kept = keep.slice(0, offset);
      const keptIds = new Set(kept.map(row => row.id));
      const before = this.rows.length;
      this.rows = this.rows.filter(row => keptIds.has(row.id));
      return { rows: [], rowCount: before - this.rows.length };
    }

    if (normalized.includes('DELETE FROM gateway_audit') && normalized.includes('ORDER BY timestamp ASC, id ASC LIMIT $1')) {
      const [limit] = values as [number];
      const ordered = [...this.rows].sort((left, right) => left.timestamp - right.timestamp || left.id - right.id);
      const removeIds = new Set(ordered.slice(0, limit).map(row => row.id));
      const before = this.rows.length;
      this.rows = this.rows.filter(row => !removeIds.has(row.id));
      return { rows: [], rowCount: before - this.rows.length };
    }

    if (normalized.startsWith('SELECT COUNT(*)::INTEGER AS cnt FROM gateway_audit')) {
      return { rows: [{ cnt: this.rows.length } as Row] };
    }

    if (normalized.includes('COALESCE(SUM(') && normalized.includes('FROM gateway_audit')) {
      const bytes = this.rows.reduce((total, row) => (
        total
        + row.method.length
        + row.decision.length
        + (row.paramsJson?.length ?? 0)
        + (row.error?.length ?? 0)
        + 24
      ), 0);
      return { rows: [{ bytes } as Row] };
    }

    if (normalized.includes('FROM gateway_audit') && normalized.includes('WHERE method = $1')) {
      const [method, limit] = values as [string, number];
      const rows = [...this.rows]
        .filter(row => row.method === method)
        .sort((left, right) => right.timestamp - left.timestamp || right.id - left.id)
        .slice(0, limit);
      return { rows: rows.map(row => toQueryRow(row) as Row) };
    }

    if (normalized.includes('FROM gateway_audit') && normalized.includes('WHERE decision != \'ALLOW\'')) {
      const [limit] = values as [number];
      const rows = [...this.rows]
        .filter(row => row.decision !== 'ALLOW')
        .sort((left, right) => right.timestamp - left.timestamp || right.id - left.id)
        .slice(0, limit);
      return { rows: rows.map(row => toQueryRow(row) as Row) };
    }

    if (normalized.includes('FROM gateway_audit') && normalized.includes('ORDER BY timestamp DESC, id DESC')) {
      const [limit] = values as [number];
      const rows = [...this.rows]
        .sort((left, right) => right.timestamp - left.timestamp || right.id - left.id)
        .slice(0, limit);
      return { rows: rows.map(row => toQueryRow(row) as Row) };
    }

    throw new Error(`Unhandled SQL in FakeAuditPool: ${normalized}`);
  }
}

function toQueryRow(row: AuditRow): Record<string, unknown> {
  return {
    id: row.id,
    timestamp: row.timestamp,
    method: row.method,
    decision: row.decision,
    paramsJson: row.paramsJson,
    durationMs: row.durationMs,
    error: row.error,
  };
}

/** A store whose clean-up statements answer as the test says; `cleanUps` counts the runs. */
function storeWithCleanUp(answer: () => Promise<unknown>) {
  const pool = new FakeAuditPool();
  const cleanUps = vi.fn(answer);
  const query = pool.query.bind(pool);
  vi.spyOn(pool, 'query').mockImplementation(async (text, values) => (
    text.includes('WHERE timestamp < $1')
      ? await cleanUps() as never
      : await query(text, values)
  ));
  let now = 1_000_000;
  return {
    store: createPostgresGatewayAuditStoreFromPool(pool as never, undefined, () => now),
    cleanUps,
    sessions: pool.sessions,
    passTime: (ms: number) => { now += ms; },
  };
}

/** A store whose new rows reach the database when the test says so. */
function storeWithInsert(inserted: Promise<void>) {
  const pool = new FakeAuditPool();
  const query = pool.query.bind(pool);
  vi.spyOn(pool, 'query').mockImplementation(async (text, values) => {
    if (text.includes('INSERT INTO')) await inserted;
    return await query(text, values);
  });
  return createPostgresGatewayAuditStoreFromPool(pool as never);
}

const nextTurnOfTheEventLoop = (): Promise<void> => new Promise(resolve => { setImmediate(resolve); });

describe('postgres gateway audit adapter', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('accepts the tenant scope required by a restricted gateway connection', () => {
    const options = {
      schema: 'companion_default',
      role: 'companion_default_runtime',
    } satisfies PostgresGatewayAuditStoreOptions;

    expect(options).toEqual({
      schema: 'companion_default',
      role: 'companion_default_runtime',
    });
  });

  it('logs, completes, and prunes audit entries', async () => {
    const pool = new FakeAuditPool();
    const store = createPostgresGatewayAuditStoreFromPool(pool as never, {
      maxCount: 2,
      maxAgeMs: 1_000,
      maxSizeBytes: 1_000,
    }, () => 1_000);

    const first = await store.append({
      method: 'llm.chat',
      decision: 'ALLOW',
      params: { model: 'test' },
    });
    const second = await store.append({
      method: 'fs.read',
      decision: 'REQUIRES_HUMAN_APPROVAL',
      params: { path: '/etc/passwd' },
    });
    const third = await store.append({
      method: 'discord.send',
      decision: 'ALLOW',
    });
    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);

    await store.complete(second, 150, 'approval denied');
    await store.enforceRotation();

    expect(await store.count()).toBe(2);
    const entries = await store.getRecent(10);
    expect(entries.map(entry => entry.method)).toEqual(['discord.send', 'fs.read']);
    expect(entries[1]).toMatchObject({
      durationMs: 150,
      error: 'approval denied',
    });
  });

  it('answers a call although the clean-up behind it never ends', async () => {
    const { store, cleanUps } = storeWithCleanUp(() => new Promise(() => undefined));

    await expect(store.append({ method: 'fs.read', decision: 'ALLOW' })).resolves.toBe(1);
    await expect(store.recordSummary({ method: 'web.fetch', decision: 'ALLOW' })).resolves.toBe(2);

    await nextTurnOfTheEventLoop();
    expect(cleanUps).toHaveBeenCalledOnce();
  });

  it('cleans up at most once a minute and never twice at the same time', async () => {
    let end = (): void => undefined;
    const { store, cleanUps, passTime } = storeWithCleanUp(
      () => new Promise(resolve => { end = () => resolve({ rows: [], rowCount: 0 }); }),
    );

    await store.append({ method: 'fs.read', decision: 'ALLOW' });
    passTime(60_000);
    await store.append({ method: 'fs.read', decision: 'ALLOW' });
    await nextTurnOfTheEventLoop();
    expect(cleanUps).toHaveBeenCalledOnce();

    end();
    await vi.waitFor(async () => {
      await store.append({ method: 'fs.read', decision: 'ALLOW' });
      expect(cleanUps).toHaveBeenCalledTimes(2);
    });
    end();
    passTime(59_999);
    await new Promise(resolve => setImmediate(resolve));
    await store.append({ method: 'fs.read', decision: 'ALLOW' });
    expect(cleanUps).toHaveBeenCalledTimes(2);
  });

  it('answers a call although the clean-up fails, says so in the log, and tries again later', async () => {
    clearDiagnosticLogRingBufferForTests();
    const { store, cleanUps, passTime } = storeWithCleanUp(
      () => Promise.reject(new Error('the database is busy')),
    );

    await expect(store.append({ method: 'fs.read', decision: 'ALLOW' })).resolves.toBe(1);
    await new Promise(resolve => setImmediate(resolve));
    passTime(60_000);
    await expect(store.append({ method: 'fs.read', decision: 'ALLOW' })).resolves.toBe(2);

    expect(cleanUps).toHaveBeenCalledTimes(2);
    expect(getRecentDiagnosticLogRecords()).toContainEqual(expect.objectContaining({
      level: 'error',
      message: 'Gateway audit clean-up failed',
    }));
  });

  it('gives up on a clean-up that gets no answer, closes its connection and starts the next one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    clearDiagnosticLogRingBufferForTests();
    const { store, cleanUps, sessions, passTime } = storeWithCleanUp(() => new Promise(() => undefined));

    await store.append({ method: 'fs.read', decision: 'ALLOW' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getRecentDiagnosticLogRecords()).toContainEqual(expect.objectContaining({
      level: 'error',
      message: 'Gateway audit clean-up failed',
    }));
    expect(sessions).toEqual([{
      // The server has to give up as well: it does not notice that nobody listens any more.
      statements: ['SET statement_timeout = 60000', 'DELETE FROM gateway_audit WHERE timestamp < $1'],
      closed: true,
    }]);

    passTime(60_000);
    await store.append({ method: 'fs.read', decision: 'ALLOW' });
    await nextTurnOfTheEventLoop();
    expect(cleanUps).toHaveBeenCalledTimes(2);
  });

  it('starts no clean-up while it stops and does not report one that the stop cuts off', async () => {
    clearDiagnosticLogRingBufferForTests();
    let cutOff = (): void => undefined;
    const { store, cleanUps, passTime } = storeWithCleanUp(() => new Promise((_resolve, reject) => {
      cutOff = () => { reject(new Error('Connection terminated')); };
    }));
    await store.append({ method: 'fs.read', decision: 'ALLOW' });
    await nextTurnOfTheEventLoop();

    await store.close(1);
    cutOff();
    await nextTurnOfTheEventLoop();
    passTime(60_000);
    await store.append({ method: 'fs.read', decision: 'ALLOW' });
    await nextTurnOfTheEventLoop();

    expect(cleanUps).toHaveBeenCalledOnce();
    expect(getRecentDiagnosticLogRecords().filter(({ level }) => level === 'error')).toEqual([]);
  });

  it('waits at a stop for the rows that are still being written', async () => {
    const inserted = Promise.withResolvers<void>();
    const store = storeWithInsert(inserted.promise);
    void store.recordSummary({ method: 'web.fetch', decision: 'ALLOW', durationMs: 12 });
    let closed = false;
    const closing = store.close(60_000).then(() => { closed = true; });

    await nextTurnOfTheEventLoop();
    expect(closed).toBe(false);

    inserted.resolve();
    await closing;
    expect(await store.getRecent()).toEqual([expect.objectContaining({ durationMs: 12 })]);
  });

  it('does not wait for ever at a stop and says how many rows it leaves behind', async () => {
    clearDiagnosticLogRingBufferForTests();
    const store = storeWithInsert(new Promise(() => undefined));
    void store.recordSummary({ method: 'web.fetch', decision: 'ALLOW' });

    await store.close(1);

    expect(getRecentDiagnosticLogRecords()).toContainEqual(expect.objectContaining({
      level: 'warn',
      message: 'Gateway audit rows left behind at shutdown',
    }));
  });

  it('exposes explicit rotation enforcement for maintenance paths', async () => {
    const pool = new FakeAuditPool();
    const store = createPostgresGatewayAuditStoreFromPool(pool as never, {
      maxCount: 100,
      maxAgeMs: 1_000,
      maxSizeBytes: 1_000,
    }, () => 1_000);

    pool.seed({
      timestamp: 1_000,
      method: 'old',
      decision: 'ALLOW',
      paramsJson: null,
      durationMs: null,
      error: null,
    });
    pool.seed({
      timestamp: 3_000,
      method: 'fresh',
      decision: 'ALLOW',
      paramsJson: null,
      durationMs: null,
      error: null,
    });

    await store.enforceRotation(3_000);

    expect(await store.count()).toBe(1);
    expect((await store.getRecent(10)).map(entry => entry.method)).toEqual(['fresh']);
  });

  it('creates summary hooks and approval-event queries', async () => {
    const pool = new FakeAuditPool();
    const store = createPostgresGatewayAuditStoreFromPool(pool as never);

    await store.recordSummary({
      method: 'wyoming.session.start',
      decision: 'ALLOW',
      params: { connectionId: 'conn-1' },
      durationMs: 12.8,
    });
    await store.recordSummary({
      method: 'wyoming.policy.violation',
      decision: 'DENY',
      params: { code: 'RATE_LIMIT_EXCEEDED' },
      error: 'Session exceeded event rate',
    });

    const hook = store.createSummaryHook();
    await hook({
      method: 'llm.complete',
      decision: 'ALLOW',
      params: { requestId: 'req-1' },
    });

    const approvalEvents = await store.getApprovalEvents();
    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]?.method).toBe('wyoming.policy.violation');

    const recent = await store.getRecent(3);
    expect(recent.map(entry => entry.method)).toEqual([
      'llm.complete',
      'wyoming.policy.violation',
      'wyoming.session.start',
    ]);
    expect(recent[0]?.paramsJson).toContain('req-1');
  });

  it('normalizes pre-upgrade NEEDS_APPROVAL rows at the persistence boundary', async () => {
    const pool = new FakeAuditPool();
    const store = createPostgresGatewayAuditStoreFromPool(pool as never);
    pool.seed({
      timestamp: 1_000,
      method: 'git.commit',
      decision: 'NEEDS_APPROVAL',
      paramsJson: '{"message":"checkpoint"}',
      durationMs: null,
      error: null,
    });

    expect(await store.getRecent(1)).toEqual([
      expect.objectContaining({
        method: 'git.commit',
        decision: 'AUTONOMOUS_TIER_REQUIRED',
      }),
    ]);
    expect(await store.getApprovalEvents(1)).toEqual([
      expect.objectContaining({ decision: 'AUTONOMOUS_TIER_REQUIRED' }),
    ]);
  });

  it('rejects unknown persisted policy decisions', async () => {
    const pool = new FakeAuditPool();
    const store = createPostgresGatewayAuditStoreFromPool(pool as never);
    pool.seed({
      timestamp: 1_000,
      method: 'future.method',
      decision: 'FUTURE_DECISION',
      paramsJson: null,
      durationMs: null,
      error: null,
    });

    await expect(store.getRecent(1)).rejects.toThrow(
      'Unknown persisted gateway policy decision: FUTURE_DECISION',
    );
  });
});
