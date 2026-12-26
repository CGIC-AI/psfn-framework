import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wirePostTurnActionRuntime } from '../../app/startup/composition/post-turn-actions.js';
import { SessionStore } from '../../persistence/sessions/store.js';
import { EventBus } from '../../shared/event-bus.js';
import {
  clearDiagnosticLogRingBufferForTests,
  getRecentDiagnosticLogRecords,
  logger,
} from '../../shared/logger.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { DEFAULT_TEMPORAL_WAKEUP_CONFIG } from '../../system/config/scheduler-config.js';
import {
  resetRuntimeChannelEnvelopeLabels,
  setRuntimeChannelEnvelopeLabels,
} from '../../system/trust/runtime-channel-labels.js';
import type { ProactiveQuietHoursConfig } from '../intention/proactive-time-gate.js';
import { SessionManager } from '../session/manager.js';
import { buildSessionMetadataWithSpeakerAttribution } from '../session/speaker-attribution.js';
import { Scheduler } from './scheduler.js';
import { registerTemporalWakeupTasks, TEMPORAL_WAKEUP_MORNING_TASK_ID } from './temporal-wakeup.js';

const DM = 'discord:dm-mira';
const OTHER_DM = 'discord:dm-jonas';
const SATELLITE = 'satellite:kitchen';
const BRIDGE = 'external:bridge';
const ROOM = 'discord:room';
const PUBLIC_ROOM = 'discord:lobby';
const ROOMS = [ROOM, PUBLIC_ROOM];
const MIRA = 'contact-mira';
const JONAS = 'contact-jonas';

/** The wake slot is 08:00; quiet hours cover it, as the shipped defaults do. */
const UNTIL_NINE = quietHours('00:00', '09:00');

function quietHours(startLocalTime: string, endLocalTime: string): ProactiveQuietHoursConfig {
  return { enabled: true, startLocalTime, endLocalTime, timeZone: 'UTC' };
}

function at(time: string): number {
  return Date.parse(`2026-06-11T${time}:00.000Z`);
}

/** The conversations of one test, as the session manager writes and reads them; they outlive a restarted process. */
function makeSessions(dir: string, lastMessageAt = Date.parse('2026-06-10T21:58:00.000Z')) {
  const manager = new SessionManager(
    new SessionStore(join(dir, 'sessions')),
    fromPartial<SubstrateConfig>({ dataDir: dir }),
    new EventBus(),
  );
  const notes = vi.spyOn(manager, 'appendContextSystemNote');
  /** `contactId: null` is a speaker the runtime could not resolve to a contact. */
  const say = (channelId: string, contactId: string | null, timestamp: number): void => {
    const now = Date.now();
    const speaker = contactId ?? 'stranger';
    vi.setSystemTime(timestamp);
    manager.recordUserMessage(channelId, 'hello', speaker, speaker, !ROOMS.includes(channelId), undefined, (
      contactId ? { metadata: buildSessionMetadataWithSpeakerAttribution(undefined, contactId) } : {}
    ));
    vi.setSystemTime(timestamp + 1_000);
    manager.recordAssistantMessage(channelId, 'hello you');
    vi.setSystemTime(now);
  };
  say(DM, MIRA, lastMessageAt);
  return { manager, notes, say };
}

describe('morning wake whose slot lies in quiet hours', () => {
  let dir: string;
  let sessions: ReturnType<typeof makeSessions>;

  beforeEach(() => {
    vi.stubEnv('TZ', 'UTC');
    vi.useFakeTimers();
    vi.setSystemTime(at('07:00'));
    dir = mkdtempSync(join(tmpdir(), 'psfn-quiet-wake-'));
    setRuntimeChannelEnvelopeLabels({ [PUBLIC_ROOM]: { privacy: 'public' } });
    sessions = makeSessions(dir);
    clearDiagnosticLogRingBufferForTests();
  });

  afterEach(() => {
    resetRuntimeChannelEnvelopeLabels();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  /** One process lifetime over the same conversations and the same queue file. */
  function startProcess(input: {
    quietHours?: ProactiveQuietHoursConfig;
    recipientTimeZone?: string;
    durableQueue?: 'none' | 'full' | 'unwritable';
    outwardPath?: boolean;
    waitForIdle?: () => Promise<void>;
  } = {}) {
    const eventBus = new EventBus();
    const scheduler = new Scheduler(eventBus, { tickIntervalMs: 60_000, heartbeatIntervalMs: 1_800_000 });
    const queueDir = join(dir, 'queue');
    // A file where the folder belongs.
    if (input.durableQueue === 'unwritable') writeFileSync(queueDir, '');
    const actions = wirePostTurnActionRuntime({
      eventBus,
      scheduler,
      agentLoop: { waitForIdle: input.waitForIdle ?? (async () => undefined) },
      persistencePath: join(queueDir, 'post-turn-actions.json'),
    });
    const failures: string[] = [];
    eventBus.on('schedule.task.failed', event => { failures.push(event.error); });
    const summarizeCatchUp = vi.fn(async () => 'they planned the garden');
    const invokeWakeTurn = vi.fn(async (_turn: { channelId: string; note: string }) => 'good morning');
    const dispatchOutbound = vi.fn(async (_message: { channelId: string; content: string }) => (
      { outcome: 'sent' as const }
    ));
    const recordOutcome = vi.fn();
    registerTemporalWakeupTasks({
      scheduler,
      sessionManager: sessions.manager,
      config: {
        ...DEFAULT_TEMPORAL_WAKEUP_CONFIG,
        morningWake: { ...DEFAULT_TEMPORAL_WAKEUP_CONFIG.morningWake, localTime: '08:00', timezone: 'utc' },
      },
      quietHours: input.quietHours ?? UNTIL_NINE,
      summarizeCatchUp,
      invokeWakeTurn,
      outreachOutbox: { append: recordOutcome },
      ...(input.recipientTimeZone ? { resolveContactTimeZone: async () => input.recipientTimeZone! } : {}),
      ...(input.durableQueue === 'none' ? {} : {
        postTurnActions: input.durableQueue === 'full'
          ? { ...actions, enqueue: () => 'dropped_budget' as const }
          : actions,
      }),
      ...(input.outwardPath === false ? {} : {
        dispatchOutbound,
        canDispatchTo: async ({ channelId }) => channelId === DM,
      }),
    });
    return {
      failures,
      summarizeCatchUp,
      invokeWakeTurn,
      dispatchOutbound,
      recordOutcome,
      queuedFor: () => actions.listQueued().map(entry => entry.nextRunAt),
      async tickAt(time: string): Promise<void> {
        vi.setSystemTime(at(time));
        await scheduler.tick();
      },
      /** The slot comes round a second time on the same day. */
      async runSlotAgain(): Promise<void> {
        await scheduler.getTask(TEMPORAL_WAKEUP_MORNING_TASK_ID)!.handler();
      },
    };
  }

  function warnings(): string[] {
    return getRecentDiagnosticLogRecords()
      .filter(record => record.component === 'TemporalWakeup')
      .map(record => `${record.level}: ${record.message}`);
  }

  it('runs as a whole when quiet hours end, and only once', async () => {
    const info = vi.spyOn(logger, 'info');
    const run = startProcess();

    await run.tickAt('08:00');

    expect(run.summarizeCatchUp).not.toHaveBeenCalled();
    expect(run.invokeWakeTurn).not.toHaveBeenCalled();
    expect(sessions.notes).not.toHaveBeenCalled();
    expect(run.queuedFor()).toEqual([at('09:00')]);
    expect(info.mock.calls.filter(([message]) => String(message).startsWith('Morning wake moved'))).toEqual([[
      expect.any(String),
      {
        sessionId: DM,
        from: '2026-06-11T08:00:00.000Z',
        to: '2026-06-11T09:00:00.000Z',
      },
    ]]);

    await run.tickAt('08:30');
    await run.runSlotAgain();
    expect(run.invokeWakeTurn).not.toHaveBeenCalled();
    expect(run.queuedFor()).toEqual([at('09:00')]);

    await run.tickAt('09:00');
    expect(run.invokeWakeTurn).toHaveBeenCalledTimes(1);
    expect(run.invokeWakeTurn.mock.calls[0]?.[0].note).toContain('09:00 (UTC)');
    expect(run.dispatchOutbound.mock.calls).toEqual([
      [expect.objectContaining({ channelId: DM, content: 'good morning' })],
    ]);
    expect(run.recordOutcome.mock.calls).toEqual([[expect.objectContaining({ phase: 'sent' })]]);
    expect(sessions.notes).toHaveBeenCalledTimes(1);

    await run.tickAt('09:01');
    await run.runSlotAgain();
    expect(run.invokeWakeTurn).toHaveBeenCalledTimes(1);
    expect(run.queuedFor()).toEqual([]);
    expect(run.failures).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it('survives a restart before quiet hours end without a second message', async () => {
    const first = startProcess();
    await first.tickAt('08:00');
    expect(first.queuedFor()).toEqual([at('09:00')]);

    vi.setSystemTime(at('08:20'));
    const second = startProcess();
    await second.tickAt('08:21');
    expect(second.invokeWakeTurn).not.toHaveBeenCalled();

    await second.tickAt('09:00');
    await second.tickAt('09:30');
    expect(second.dispatchOutbound).toHaveBeenCalledTimes(1);

    vi.setSystemTime(at('09:40'));
    const third = startProcess();
    await third.tickAt('09:41');
    await third.runSlotAgain();
    expect(third.invokeWakeTurn).not.toHaveBeenCalled();
    expect(first.dispatchOutbound).not.toHaveBeenCalled();
  });

  it.each([
    ['shortly before the message would go out', '09:00', () => sessions.say(DM, MIRA, at('08:40'))],
    ['and has been silent for hours again', '12:00', () => sessions.say(DM, MIRA, at('08:10'))],
    ['on another channel', '09:00', () => sessions.say(SATELLITE, MIRA, at('08:10'))],
    ['in a room that no wake may enter', '09:00', () => sessions.say(PUBLIC_ROOM, MIRA, at('08:20'))],
    ['over a bridge, which no wake can use', '12:00', () => sessions.say(BRIDGE, MIRA, at('11:59'))],
    ['in a room where others have been talking since', '12:00', () => {
      sessions.say(ROOM, MIRA, at('08:20'));
      for (let line = 0; line < 40; line += 1) sessions.say(ROOM, JONAS, at('08:21') + line * 2_000);
    }],
  ])('sends nothing when the person has written meanwhile %s', async (_case, end, writes) => {
    sessions.say(SATELLITE, MIRA, Date.parse('2026-06-10T18:00:00.000Z'));
    sessions.say(OTHER_DM, JONAS, Date.parse('2026-06-10T18:00:00.000Z'));
    const run = startProcess({ quietHours: quietHours('00:00', end) });
    await run.tickAt('08:00');
    expect(run.queuedFor()).toEqual([at(end)]);

    writes();
    await run.tickAt(end);

    expect(run.queuedFor()).toEqual([]);
    expect(run.summarizeCatchUp).not.toHaveBeenCalled();
    expect(run.invokeWakeTurn).not.toHaveBeenCalled();
    expect(run.dispatchOutbound).not.toHaveBeenCalled();
    expect(sessions.notes).not.toHaveBeenCalled();
    expect(run.failures).toEqual([]);
  });

  it('sends nothing and says that it is not sure when an unknown speaker has written one to one', async () => {
    const run = startProcess();
    await run.tickAt('08:00');

    const info = vi.spyOn(logger, 'info');
    sessions.say(SATELLITE, null, at('08:10'));
    await run.tickAt('09:00');

    expect(run.invokeWakeTurn).not.toHaveBeenCalled();
    expect(info.mock.calls.filter(([message]) => message === 'Morning wake skipped')).toContainEqual([
      expect.any(String),
      { reason: 'partner_maybe_active', sessionId: DM },
    ]);
  });

  it('says that it ends when the last conversation is too long ago by then', async () => {
    sessions = makeSessions(join(dir, 'older'), Date.parse('2026-06-08T21:58:00.000Z'));
    const run = startProcess({ quietHours: quietHours('00:00', '22:00') });
    await run.tickAt('08:00');
    expect(run.queuedFor()).toEqual([at('22:00')]);

    const info = vi.spyOn(logger, 'info');
    await run.tickAt('22:00');
    expect(run.invokeWakeTurn).not.toHaveBeenCalled();
    expect(info.mock.calls.map(([message]) => message)).toContainEqual(
      expect.stringContaining('no active model-turn candidate'),
    );
  });

  it('gives way for good to a person who writes while the greeting is being written', async () => {
    const run = startProcess();
    await run.tickAt('08:00');
    run.invokeWakeTurn.mockImplementationOnce(async () => {
      sessions.say(DM, MIRA, at('09:00'));
      throw Object.assign(
        new Error('Agent is already processing another prompt. Background run preempted by a foreground turn.'),
        { name: 'AgentRunPreemptedError' },
      );
    });
    await run.tickAt('09:00');
    expect(run.queuedFor()).toHaveLength(1);

    await run.tickAt('11:00');
    expect(run.queuedFor()).toEqual([]);
    expect(run.invokeWakeTurn).toHaveBeenCalledTimes(1);
    expect(run.dispatchOutbound).not.toHaveBeenCalled();
    expect(run.failures).toEqual([]);
  });

  it('waits for a running conversation to pause without a model call of its own', async () => {
    let paused = false;
    let pause = (): void => undefined;
    const run = startProcess({
      waitForIdle: () => new Promise<void>(resolve => {
        pause = () => { paused = true; resolve(); };
      }),
    });
    run.invokeWakeTurn.mockImplementation(async () => {
      if (!paused) throw new Error('Agent is already processing another prompt.');
      return 'good morning';
    });
    await run.tickAt('08:00');

    const ticks: Array<Promise<void>> = [];
    for (const time of ['09:00', '09:01', '09:02']) {
      ticks.push(run.tickAt(time));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(run.summarizeCatchUp).not.toHaveBeenCalled();

    pause();
    await Promise.all(ticks);
    expect(run.summarizeCatchUp).toHaveBeenCalledTimes(1);
    expect(run.invokeWakeTurn).toHaveBeenCalledTimes(1);
    expect(run.dispatchOutbound).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['somebody else has written one to one', OTHER_DM, JONAS, at('08:10')],
    ['somebody else has written in a room', ROOM, JONAS, at('08:10')],
    ['an unknown speaker has written in a room', ROOM, null, at('08:10')],
    ['a room fell silent only just before the slot', ROOM, JONAS, at('07:50')],
  ])('still greets the person when %s', async (_case, channelId, contactId, timestamp) => {
    sessions.say(OTHER_DM, JONAS, Date.parse('2026-06-10T12:00:00.000Z'));
    const run = startProcess({ quietHours: quietHours('00:00', '12:00') });
    if (timestamp < at('08:00')) sessions.say(channelId, contactId, timestamp);
    await run.tickAt('08:00');
    expect(run.queuedFor()).toEqual([at('12:00')]);

    if (timestamp > at('08:00')) sessions.say(channelId, contactId, timestamp);
    await run.tickAt('12:00');

    expect(run.dispatchOutbound.mock.calls).toEqual([[expect.objectContaining({ channelId: DM })]]);
    expect(run.failures).toEqual([]);
  });

  it('follows the quiet hours of the recipient, not of the server', async () => {
    // 08:00 UTC is 01:00 in Los Angeles; quiet hours end there at 02:00.
    const run = startProcess({
      quietHours: quietHours('22:00', '02:00'),
      recipientTimeZone: 'America/Los_Angeles',
    });
    await run.tickAt('08:00');
    expect(run.invokeWakeTurn).not.toHaveBeenCalled();
    expect(run.queuedFor()).toEqual([at('09:00')]);

    await run.tickAt('09:00');
    expect(run.dispatchOutbound).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['quiet hours end only on the next day', { quietHours: quietHours('07:00', '02:00') }],
    ['there is no durable queue', { durableQueue: 'none' as const }],
    ['the durable queue does not take the wake', { durableQueue: 'full' as const }],
    ['the durable queue cannot be written', { durableQueue: 'unwritable' as const }],
  ])('wakes inwardly at its slot and says why the text stays unsent when %s', async (_case, options) => {
    const run = startProcess(options);
    await run.tickAt('08:00');

    expect(run.queuedFor()).toEqual([]);
    expect(run.invokeWakeTurn).toHaveBeenCalledTimes(1);
    expect(sessions.notes).toHaveBeenCalledTimes(1);
    expect(run.dispatchOutbound).not.toHaveBeenCalled();
    expect(run.recordOutcome.mock.calls).toEqual([
      [expect.objectContaining({ phase: 'skipped', reason: 'quiet_hours' })],
    ]);
    expect(warnings()).toEqual([expect.stringMatching(/^warn: .*[Qq]uiet hours cover the wake-up time/u)]);
    expect(run.failures).toEqual([]);

    await run.tickAt('09:00');
    expect(run.invokeWakeTurn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the companion UI', 'companion-ui:mira'],
    ['a room', ROOM],
  ])('wakes inwardly at its slot when the last conversation was in %s, where no message can go', async (
    _case, channelId,
  ) => {
    sessions.say(channelId, MIRA, Date.parse('2026-06-10T22:40:00.000Z'));
    const run = startProcess();
    await run.tickAt('08:00');

    expect(run.queuedFor()).toEqual([]);
    expect(run.invokeWakeTurn).toHaveBeenCalledTimes(1);
    expect(sessions.notes.mock.calls.map(([target]) => target)).toEqual([channelId]);
    expect(run.dispatchOutbound).not.toHaveBeenCalled();
    expect(run.failures).toEqual([]);
    expect(warnings()).toEqual([expect.stringMatching(/quiet hours cover the wake-up time/iu)]);
  });

  it('wakes inwardly at its slot when there is no outward path to wait for', async () => {
    const run = startProcess({ outwardPath: false });
    await run.tickAt('08:00');

    expect(run.queuedFor()).toEqual([]);
    expect(run.invokeWakeTurn).toHaveBeenCalledTimes(1);
    expect(sessions.notes).toHaveBeenCalledTimes(1);
  });

  it('does not move a second time when quiet hours were extended meanwhile', async () => {
    const before = startProcess();
    await before.tickAt('08:00');

    vi.setSystemTime(at('08:20'));
    const after = startProcess({ quietHours: quietHours('00:00', '10:00') });
    await after.tickAt('09:00');

    expect(after.queuedFor()).toEqual([]);
    expect(after.invokeWakeTurn).toHaveBeenCalledTimes(1);
    expect(sessions.notes).toHaveBeenCalledTimes(1);
    expect(after.dispatchOutbound).not.toHaveBeenCalled();
    expect(warnings()).toEqual([expect.stringMatching(/quiet hours cover the wake-up time/iu)]);
  });
});
