import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createApprovedPrimaryChannelPolicy,
  ProactiveOutboundDispatcher,
} from '../../../core/intention/proactive-outbound.js';
import {
  createFileOutreachOutboxStore,
  type OutreachOutboxStore,
} from '../../../core/intention/outreach-outbox.js';
import { REFLECTION_SILENT_TOKEN } from '../../../core/scheduler/reflection-policy.js';
import { Scheduler } from '../../../core/scheduler/scheduler.js';
import {
  TEMPORAL_WAKEUP_MORNING_TASK_ID,
  type TemporalWakeupSessionManagerPort,
} from '../../../core/scheduler/temporal-wakeup.js';
import { AdminActionPipeDataService } from '../../../operator/garden/services/action-pipe-service.js';
import { EventBus } from '../../../shared/event-bus.js';
import { ExternalCommunicationRateLimiter } from '../../../system/capabilities/safeguards.js';
import { DEFAULT_TEMPORAL_WAKEUP_CONFIG } from '../../../system/config/scheduler-config.js';
import {
  buildTemporalWakeTurnPrompt,
  registerTemporalWakeupLane,
  type TemporalWakeupLaneDeps,
} from './temporal-wakeup-lane.js';

describe('buildTemporalWakeTurnPrompt', () => {
  it('describes the frame available to the model without claiming it was already persisted', () => {
    const prompt = buildTemporalWakeTurnPrompt('It is Monday morning.');

    expect(prompt).toContain('Here is the current temporal frame for this morning wake turn:');
    expect(prompt).toContain('It is Monday morning.');
    expect(prompt).toContain(REFLECTION_SILENT_TOKEN);
    expect(prompt).not.toContain('just placed');
    expect(prompt).not.toContain('active session');
  });
});

describe('the Garden sees where a morning wake message ended (ik47b.8)', () => {
  const PRIMARY_DM = '123456789012345678';
  const OTHER_CHANNEL = '223456789012345678';
  const EVENING = Date.parse('2026-06-10T21:58:00.000Z');
  const MORNING = Date.parse('2026-06-11T08:05:00.000Z');
  const WAKE_TEXT = 'good morning, the kettle is on';
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'psfn-wake-ledger-'));
    vi.stubEnv('TZ', 'UTC');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(MORNING));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  async function runWake(input: {
    channelId: string;
    channelType?: string;
    approvedChannelId?: string;
    quietHours?: TemporalWakeupLaneDeps['quietHours'];
    enqueue?: TemporalWakeupLaneDeps['postTurnActions']['enqueue'];
    send?: () => Promise<void>;
  }): Promise<{ error?: unknown; outreachOutbox: OutreachOutboxStore; records: unknown[] }> {
    const session = {
      sessionId: input.channelId,
      channelId: input.channelId,
      channelType: input.channelType ?? 'discord',
      timestamp: EVENING,
    };
    const sessionManager: TemporalWakeupSessionManagerPort = {
      resolveStartupSessionMetadata: () => session,
      listRecentlyActiveChannels: () => [session],
      getRecentMessages: () => [{
        id: 1, channelId: input.channelId, role: 'user', content: 'goodnight', timestamp: EVENING,
      }],
      appendContextSystemNote: () => {},
    };
    const eventBus = new EventBus();
    const scheduler = new Scheduler(eventBus);
    const outreachOutbox = createFileOutreachOutboxStore(join(dir, 'outreach-outbox.jsonl'));
    registerTemporalWakeupLane({
      scheduler,
      sessionManager,
      config: {
        ...DEFAULT_TEMPORAL_WAKEUP_CONFIG,
        morningWake: { ...DEFAULT_TEMPORAL_WAKEUP_CONFIG.morningWake, timezone: 'utc' },
      },
      quietHours: input.quietHours ?? null,
      eventBus,
      agentLoop: { handleMessage: async () => ({ content: WAKE_TEXT }) },
      llmProvider: { complete: async () => ({ content: '' }) },
      promptRegistry: null,
      proactiveOutbound: input.approvedChannelId
        ? new ProactiveOutboundDispatcher({
          sender: { send: input.send ?? (async () => {}) },
          rateLimiter: new ExternalCommunicationRateLimiter(),
          isApprovedPrimaryChannel: createApprovedPrimaryChannelPolicy(input.approvedChannelId),
          eventBus,
        })
        : null,
      outreachOutbox,
      companionName: 'Example Companion',
      postTurnActions: { enqueue: input.enqueue ?? vi.fn(), registerHandler: vi.fn() },
    } as unknown as TemporalWakeupLaneDeps);

    let error: unknown;
    try {
      await scheduler.getTask(TEMPORAL_WAKEUP_MORNING_TASK_ID)?.handler();
    } catch (caught) {
      error = caught;
    }
    // What the operator's page reads, after a restart of the process.
    const page = new AdminActionPipeDataService(
      { getStatus: () => ({}) } as never,
      createFileOutreachOutboxStore(join(dir, 'outreach-outbox.jsonl')),
    );
    const status = await page.getActionPipeStatus();
    return { error, outreachOutbox, records: status.outreachOutbox?.recentRecords ?? [] };
  }

  it('records a refusal by the approval policy', async () => {
    const { error, records } = await runWake({ channelId: OTHER_CHANNEL, approvedChannelId: PRIMARY_DM });

    expect(String(error)).toContain('channel_not_approved_for_primary');
    expect(records).toEqual([expect.objectContaining({
      phase: 'blocked',
      reason: 'channel_not_approved_for_primary',
      channelId: OTHER_CHANNEL,
      channelType: 'discord',
      contentLength: WAKE_TEXT.length,
    })]);
    expect(JSON.stringify(records)).not.toContain(WAKE_TEXT);
  });

  it('records a message held back by quiet hours', async () => {
    const { records } = await runWake({
      channelId: PRIMARY_DM,
      approvedChannelId: PRIMARY_DM,
      quietHours: { enabled: true, startLocalTime: '00:00', endLocalTime: '09:00', timeZone: 'UTC' },
    });

    expect(records).toEqual([expect.objectContaining({
      phase: 'skipped', reason: 'quiet_hours', channelId: PRIMARY_DM,
    })]);
  });

  it.each([
    ['the approved channel', { channelId: PRIMARY_DM }, true],
    ['another channel', { channelId: OTHER_CHANNEL }, false],
    ['another kind of channel', { channelId: PRIMARY_DM, channelType: 'companion-ui' }, false],
  ])('keeps the wake for the end of quiet hours only where the dispatcher sends: %s', async (_case, target, waits) => {
    const enqueue = vi.fn(() => 'queued' as const);
    const { error, records } = await runWake({
      ...target,
      approvedChannelId: PRIMARY_DM,
      quietHours: { enabled: true, startLocalTime: '00:00', endLocalTime: '09:00', timeZone: 'UTC' },
      enqueue,
    });

    expect(error).toBeUndefined();
    expect(enqueue).toHaveBeenCalledTimes(waits ? 1 : 0);
    expect(records).toEqual(waits
      ? []
      : [expect.objectContaining({ phase: 'skipped', reason: 'quiet_hours' })]);
  });

  it('records a message dropped because no primary channel is configured', async () => {
    const { records } = await runWake({ channelId: PRIMARY_DM });

    expect(records).toEqual([expect.objectContaining({
      phase: 'skipped', reason: 'no_primary_channel', channelId: PRIMARY_DM,
    })]);
  });

  it('records a delivery fault as a failure, not as a policy block', async () => {
    const { error, records } = await runWake({
      channelId: PRIMARY_DM,
      approvedChannelId: PRIMARY_DM,
      send: async () => { throw new Error('transport offline'); },
    });

    expect(String(error)).toContain('transport offline');
    expect(records).toEqual([expect.objectContaining({
      phase: 'failed', error: 'Error: transport offline', channelId: PRIMARY_DM,
    })]);
  });

  it('records a sent wake without touching the outreach budget of other lanes', async () => {
    const { records, outreachOutbox } = await runWake({
      channelId: PRIMARY_DM, approvedChannelId: PRIMARY_DM,
    });

    expect(records).toEqual([expect.objectContaining({
      phase: 'sent', reason: 'temporal_wakeup_morning', channelId: PRIMARY_DM,
    })]);
    expect(outreachOutbox.countSentSince({ sinceMs: 0, reasonPrefix: 'social_desire' })).toBe(0);
  });
});
