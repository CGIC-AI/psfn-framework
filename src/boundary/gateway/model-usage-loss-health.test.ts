import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hashHealthEventSubject,
  validateHealthEvent,
  type HealthEvent,
  type HealthEventPublisher,
} from '../../shared/contracts/health-event.js';
import { classifyIncidentStatement } from '../../shared/observability/incident-alerts/contracts.js';
import { createModelUsageLossHealthReporter } from './model-usage-loss-health.js';

describe('lost model usage row on the health plane', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('states one critical incident, again while it lasts and never more than once a minute', async () => {
    const events: HealthEvent[] = [];
    const publisher: HealthEventPublisher = {
      async emit(_name, data) {
        events.push(validateHealthEvent(data.event));
      },
    };
    const onPublishError = vi.fn();
    const reportLostRow = createModelUsageLossHealthReporter({ publisher, onPublishError });

    for (let row = 0; row < 100; row += 1) reportLostRow();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(events).toHaveLength(2);
    reportLostRow();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toHaveLength(3);

    expect(new Set(events.map(event => event.correlationId)).size).toBe(1);
    expect(events[0]).toMatchObject({
      owner: { kind: 'system' },
      severity: 'critical',
      code: 'shared_store_write_failed',
      provenance: {
        process: 'gateway',
        component: 'persistence',
        subjectHash: hashHealthEventSubject('shared_store:model_usage_events'),
      },
    });
    expect(classifyIncidentStatement(events[0]!)).toMatchObject({ phase: 'opened' });
    expect(onPublishError).not.toHaveBeenCalled();
  });

  it('hands a failure to raise it to the caller instead of throwing at the booking', async () => {
    const failure = new Error('no health plane');
    const onPublishError = vi.fn();
    const reportLostRow = createModelUsageLossHealthReporter({
      publisher: { emit: async () => { throw failure; } },
      onPublishError,
    });

    expect(reportLostRow).not.toThrow();

    await vi.waitFor(() => expect(onPublishError).toHaveBeenCalledExactlyOnceWith(failure));
  });
});
