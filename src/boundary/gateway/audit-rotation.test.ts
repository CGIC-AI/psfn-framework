import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventBus } from '../../shared/event-bus.js';
import { createGatewayAuditRotationScheduler } from './audit-rotation.js';

afterEach(() => vi.useRealTimers());

describe('gateway audit rotation lane', () => {
  it('does not start a rotation while one is running', async () => {
    vi.useFakeTimers();
    let finish = (): void => undefined;
    const enforceRotation = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const rotation = createGatewayAuditRotationScheduler({
      eventBus: new EventBus(),
      auditStore: { enforceRotation },
      intervalMs: 1_000,
    });
    rotation.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(enforceRotation).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(enforceRotation).toHaveBeenCalledTimes(2);

    finish();
    await rotation.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(enforceRotation).toHaveBeenCalledTimes(2);
  });

  it('does not keep the process alive', () => {
    const moduleUrl = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
      const { EventBus } = await import(${moduleUrl('../../shared/event-bus.ts')});
      const { createGatewayAuditRotationScheduler } = await import(${moduleUrl('./audit-rotation.ts')});
      createGatewayAuditRotationScheduler({
        eventBus: new EventBus(), auditStore: { enforceRotation: async () => {} }, intervalMs: 60_000,
      }).start();
      process.stdout.write('started');
    `], { encoding: 'utf8', timeout: 8_000 });
    expect(child).toMatchObject({ status: 0, signal: null });
    expect(child.stdout).toContain('started');
  });
});
