import { describe, expect, it, vi } from 'vitest';
import { buildAdminJournalStatus, countJournalsNeedingAttention } from './journal-status-service.js';

const NOW_MS = Date.parse('2026-08-10T16:00:00.000Z');

describe('buildAdminJournalStatus', () => {
  it('takes counts and latest times from the reflections table and opens no reflection', async () => {
    const listRecent = vi.fn(() => { throw new Error('a journal was read for its count'); });
    const status = await buildAdminJournalStatus({
      now: () => NOW_MS,
      valuesJournal: {
        list: () => [{ createdAt: '2026-08-09T12:00:00.000Z', reflection: 'private values' }] as never,
      },
      reflectionMetacognitionJournal: {
        listRecent,
        readActivity: async () => ({
          metacognition: { count: 3, latestAt: '2026-08-10T10:00:00.000Z' },
          daily: { count: 2, latestAt: '2026-08-08T10:00:00.000Z' },
          reflection: { count: 1, latestAt: '2026-08-07T11:00:00.000Z' },
        }),
      },
      scheduler: {
        listTasks: () => [
          {
            id: 'reflection:daily-review',
            state: 'idle',
            lastRunAt: Date.parse('2026-08-10T12:00:00.000Z'),
            lastOutcome: 'succeeded',
            cadence: { kind: 'daily', hour: 7, minute: 0, timezone: 'utc' },
          },
          {
            id: 'reflection:weekly-review',
            state: 'idle',
            lastRunAt: Date.parse('2026-08-09T12:00:00.000Z'),
            lastOutcome: 'succeeded',
            cadence: { kind: 'weekly', dayOfWeek: 0, hour: 7, minute: 0, timezone: 'utc' },
          },
        ] as never,
      },
    });

    expect(status.streams).toEqual({
      values: { available: true, count: 1, latestAt: '2026-08-09T12:00:00.000Z' },
      metacognition: { available: true, count: 3, latestAt: '2026-08-10T10:00:00.000Z' },
      daily: { available: true, count: 2, latestAt: '2026-08-08T10:00:00.000Z' },
      reflection: { available: true, count: 1, latestAt: '2026-08-07T11:00:00.000Z' },
    });
    expect(listRecent).not.toHaveBeenCalled();
    expect(JSON.stringify(status)).not.toContain('private');
    expect(status.attentionCount).toBe(0);
  });

  it('makes missed, failed, paused, and unavailable schedules attention-visible', async () => {
    const missed = await buildAdminJournalStatus({
      now: () => NOW_MS,
      scheduler: {
        listTasks: () => [
          {
            id: 'reflection:daily-review',
            state: 'idle',
            lastRunAt: Date.parse('2026-08-08T12:00:00.000Z'),
            lastOutcome: 'succeeded',
            cadence: { kind: 'daily', hour: 7, minute: 0, timezone: 'utc' },
          },
          {
            id: 'reflection:weekly-review',
            state: 'idle',
            lastRunAt: Date.parse('2026-08-10T12:00:00.000Z'),
            lastOutcome: 'failed',
            cadence: { kind: 'weekly', dayOfWeek: 0, hour: 7, minute: 0, timezone: 'utc' },
          },
        ] as never,
      },
    });

    expect(missed.tasks.daily.health).toBe('missed');
    expect(missed.tasks.weekly.health).toBe('failed');
    expect(missed.attentionCount).toBe(2);

    const unavailable = await buildAdminJournalStatus({ now: () => NOW_MS });
    expect(unavailable.tasks.daily.health).toBe('unavailable');
    expect(unavailable.tasks.weekly.health).toBe('unavailable');
    expect(unavailable.streams.daily.count).toBeNull();
  });

  it('reports an in-progress reflection without raising a false missed-run alert', async () => {
    const status = await buildAdminJournalStatus({
      now: () => NOW_MS,
      scheduler: {
        listTasks: () => [
          { id: 'reflection:daily-review', state: 'active' },
          { id: 'reflection:weekly-review', state: 'active' },
        ] as never,
      },
    });

    expect(status.tasks.daily.health).toBe('running');
    expect(status.tasks.weekly.health).toBe('running');
    expect(status.attentionCount).toBe(0);
  });

  it('counts what the menu shows from the scheduler alone', () => {
    const scheduler = {
      listTasks: () => [
        { id: 'reflection:daily-review', state: 'paused' },
        { id: 'reflection:weekly-review', state: 'active' },
      ] as never,
    };

    expect(countJournalsNeedingAttention(scheduler, NOW_MS)).toBe(1);
    expect(countJournalsNeedingAttention(null, NOW_MS)).toBe(2);
  });
});
