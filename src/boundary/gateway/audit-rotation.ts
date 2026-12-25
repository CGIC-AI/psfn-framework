import { BACKGROUND_MAINTENANCE_SCHEDULE_SOURCE } from '../../core/scheduler/background-maintenance.js';
import { Scheduler } from '../../core/scheduler/scheduler.js';
import type { EventBus } from '../../shared/event-bus.js';
import type { GatewayAuditStorePort } from './audit-port.js';

/**
 * Rotation scans the whole audit table, so it runs on the background
 * maintenance cadence and once at start, never inside an audited call. It has
 * its own scheduler, as the health detectors do: a tick runs its tasks one
 * after another, and a slow scan must not hold up a backup or a health check.
 */
export function createGatewayAuditRotationScheduler(input: {
  eventBus: EventBus;
  auditStore: Pick<GatewayAuditStorePort, 'enforceRotation'>;
  intervalMs: number;
}): Scheduler {
  const scheduler = new Scheduler(input.eventBus, {
    tickIntervalMs: input.intervalMs,
    heartbeatIntervalMs: input.intervalMs,
  }, {
    healthEventSource: { owner: { kind: 'system' }, process: 'gateway' },
    unrefWakeTimer: true,
  });
  scheduler.register({
    id: 'gateway-audit-rotation',
    name: 'Gateway Audit Rotation',
    description: 'Deletes gateway audit rows past the age, count, and size limits.',
    scheduleSource: BACKGROUND_MAINTENANCE_SCHEDULE_SOURCE,
    type: 'every',
    intervalMs: input.intervalMs,
    state: 'idle',
    handler: () => input.auditStore.enforceRotation(),
  });
  return scheduler;
}
