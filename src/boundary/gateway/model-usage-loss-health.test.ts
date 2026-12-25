import { describe, expect, it, vi } from 'vitest';
import {
  hashHealthEventSubject,
  validateHealthEvent,
  type HealthEvent,
  type HealthEventPublisher,
} from '../../shared/contracts/health-event.js';
import { classifyIncidentStatement } from '../../shared/observability/incident-alerts/contracts.js';
import { createModelUsageLossHealthReporter } from './model-usage-loss-health.js';

describe('lost model usage row on the health plane', () => {
  it('raises one critical incident of its own, however many rows are lost', async () => {
    const events: HealthEvent[] = [];
    const publisher: HealthEventPublisher = {
      async emit(_name, data) {
        events.push(validateHealthEvent(data.event));
      },
    };
    const onPublishError = vi.fn();
    const reportLostRow = createModelUsageLossHealthReporter({ publisher, onPublishError });

    reportLostRow();
    reportLostRow();

    await vi.waitFor(() => expect(events).toHaveLength(1));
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
