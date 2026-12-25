import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '../../shared/event-bus.js';
import { createEligibilityGate } from '../../system/capabilities/eligibility.js';
import {
  resetRuntimeChannelEnvelopeLabels,
  setRuntimeChannelEnvelopeLabels,
} from '../../system/trust/runtime-channel-labels.js';
import type { EligibilityGate } from '../../system/capabilities/eligibility.js';
import { BackgroundMaintenanceRegistry } from './background-maintenance.js';
import { Scheduler } from './scheduler.js';
import type { SessionEntry } from '../session/types.js';
import {
  buildAmbientPresenceNote,
  evaluateAmbientPresenceEligibility,
  registerAmbientPresenceOperation,
} from './ambient-presence.js';

const restWindow = {
  enabled: true,
  startLocalTime: '00:00',
  endLocalTime: '09:00',
  timeZone: 'UTC',
  inactivityThresholdMinutes: 180,
};

function entry(overrides: Partial<SessionEntry> & Pick<SessionEntry, 'role' | 'timestamp'>): SessionEntry {
  return {
    id: overrides.id ?? 1,
    channelId: overrides.channelId ?? 'api:main',
    content: overrides.content ?? 'hello',
    ...overrides,
  };
}

function registerAmbientOperation(options: {
  scheduler: Scheduler;
  sessionManager: Parameters<typeof registerAmbientPresenceOperation>[0]['sessionManager'];
  eligibilityGate?: EligibilityGate;
  intervalMs?: number;
}): void {
  const eligibilityGate = options.eligibilityGate ?? createEligibilityGate(() => ({
    getTier: () => 'autonomous',
    getGrantedTokens: () => new Set(),
    has: () => true,
  }));
  const backgroundMaintenance = new BackgroundMaintenanceRegistry({
    scheduler: options.scheduler,
    eligibilityGate,
    intervalMs: options.intervalMs ?? 3_600_000,
  });
  registerAmbientPresenceOperation({
    backgroundMaintenance,
    sessionManager: options.sessionManager,
    restWindow,
  });
}

describe('evaluateAmbientPresenceEligibility', () => {
  it('allows quiet-time internal notes after a gated overnight idle gap', () => {
    const lastAt = Date.parse('2026-06-10T22:00:00.000Z');
    const nowMs = Date.parse('2026-06-11T06:00:00.000Z');

    const decision = evaluateAmbientPresenceEligibility({
      session: { sessionId: 'api:main', channelId: 'api:main', channelType: 'api', timestamp: lastAt },
      recentEntries: [
        entry({ role: 'user', timestamp: lastAt - 60_000 }),
        entry({ role: 'assistant', timestamp: lastAt }),
      ],
      restWindow,
      nowMs,
    });

    expect(decision).toMatchObject({
      allowed: true,
      reason: 'eligible',
      sessionId: 'api:main',
      idleGapMs: nowMs - lastAt,
      timeTexture: {
        kind: 'overnight',
        reconnectionWarmth: 'medium',
      },
    });
    expect(buildAmbientPresenceNote(decision as Extract<typeof decision, { allowed: true }>))
      .toContain('No outbound message was sent and no LLM call was made.');
  });

  it('blocks notes outside the configured rest window', () => {
    const lastAt = Date.parse('2026-06-10T23:00:00.000Z');
    const decision = evaluateAmbientPresenceEligibility({
      session: { sessionId: 'api:main', channelId: 'api:main', channelType: 'api', timestamp: lastAt },
      recentEntries: [
        entry({ role: 'user', timestamp: lastAt }),
      ],
      restWindow,
      nowMs: Date.parse('2026-06-11T14:00:00.000Z'),
    });

    expect(decision).toMatchObject({
      allowed: false,
      reason: 'outside_rest_window',
    });
  });

  it('blocks repeated notes inside the anti-loop interval', () => {
    const lastAt = Date.parse('2026-06-10T22:00:00.000Z');
    const nowMs = Date.parse('2026-06-11T06:00:00.000Z');

    expect(evaluateAmbientPresenceEligibility({
      session: { sessionId: 'api:main', channelId: 'api:main', channelType: 'api', timestamp: lastAt },
      recentEntries: [
        entry({ role: 'user', timestamp: lastAt }),
      ],
      restWindow,
      nowMs,
      lastAmbientNoteAtMs: nowMs - 60_000,
    })).toMatchObject({
      allowed: false,
      reason: 'anti_loop_recent_note',
    });
  });

  it('blocks public or broadcast session surfaces at the privacy boundary', () => {
    expect(evaluateAmbientPresenceEligibility({
      session: { sessionId: 'twitter:timeline', channelId: 'twitter:timeline', channelType: 'api', timestamp: 1 },
      recentEntries: [entry({ channelId: 'twitter:timeline', role: 'user', timestamp: 1 })],
      nowMs: 10 * 60 * 60_000,
    })).toMatchObject({
      allowed: false,
      reason: 'privacy_boundary',
    });
  });

  it('knows an operator-labelled public channel from any journal chain of it (ik47b.8)', () => {
    setRuntimeChannelEnvelopeLabels({ '123456789012345678': { privacy: 'public' } });
    try {
      expect(evaluateAmbientPresenceEligibility({
        session: {
          sessionId: '123456789012345678#20260610_room_example_222222',
          channelId: '123456789012345678',
          channelType: 'discord',
          timestamp: 1,
        },
        recentEntries: [entry({ role: 'user', timestamp: 1 })],
        nowMs: 10 * 60 * 60_000,
      })).toMatchObject({
        allowed: false,
        reason: 'privacy_boundary',
      });
    } finally {
      resetRuntimeChannelEnvelopeLabels();
    }
  });
});

describe('registerAmbientPresenceOperation', () => {
  it('rejects recent conversational metadata without reading session entries', async () => {
    const nowMs = Date.parse('2026-06-11T06:00:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(nowMs);
    const scheduler = new Scheduler(new EventBus(), { tickIntervalMs: 100, heartbeatIntervalMs: 500 });
    const getRecentMessages = vi.fn(() => []);
    const getRecentSessionEntries = vi.fn(() => []);
    const appendSystemNote = vi.fn();

    try {
      registerAmbientOperation({
        scheduler,
        sessionManager: {
          resolveStartupSessionMetadata: () => ({
            sessionId: 'api:main',
            channelId: 'api:main',
            channelType: 'api',
            timestamp: nowMs - 30 * 60_000,
            lastRole: 'assistant',
          }),
          getRecentMessages,
          getRecentSessionEntries,
          appendSystemNote,
        },
      });

      const handler = scheduler.getTask('background-maintenance')?.handler;
      if (!handler) throw new Error('ambient presence task was not registered');
      await handler({ signal: new AbortController().signal });

      expect(getRecentMessages).not.toHaveBeenCalled();
      expect(getRecentSessionEntries).not.toHaveBeenCalled();
      expect(appendSystemNote).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not treat a recent system index row as recent conversation', async () => {
    const nowMs = Date.parse('2026-06-11T06:00:00.000Z');
    const lastConversationAt = Date.parse('2026-06-10T22:00:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(nowMs);
    const scheduler = new Scheduler(new EventBus(), { tickIntervalMs: 100, heartbeatIntervalMs: 500 });
    const getRecentMessages = vi.fn(() => [
      entry({ role: 'user', timestamp: lastConversationAt }),
    ]);
    const getRecentSessionEntries = vi.fn(() => []);
    const appendSystemNote = vi.fn();

    try {
      registerAmbientOperation({
        scheduler,
        sessionManager: {
          resolveStartupSessionMetadata: () => ({
            sessionId: 'api:main',
            channelId: 'api:main',
            channelType: 'api',
            timestamp: nowMs - 30 * 60_000,
            lastRole: 'system',
          }),
          getRecentMessages,
          getRecentSessionEntries,
          appendSystemNote,
        },
      });

      const handler = scheduler.getTask('background-maintenance')?.handler;
      if (!handler) throw new Error('ambient presence task was not registered');
      await handler({ signal: new AbortController().signal });

      expect(getRecentMessages).toHaveBeenCalledTimes(1);
      expect(getRecentSessionEntries).toHaveBeenCalledTimes(1);
      expect(appendSystemNote).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('records internal notes without emitting outbound messages and anti-loops on the next tick', async () => {
    let nowMs = Date.parse('2026-06-11T05:59:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const eventBus = new EventBus();
    const sent: unknown[] = [];
    eventBus.on('message.sent', payload => sent.push(payload));
    const scheduler = new Scheduler(eventBus, { tickIntervalMs: 100, heartbeatIntervalMs: 500 });
    const persisted: SessionEntry[] = [];
    const notes: string[] = [];
    const lastAt = Date.parse('2026-06-10T22:00:00.000Z');
    const getRecentMessages = vi.fn(() => [
      entry({ id: 1, role: 'user', timestamp: lastAt - 60_000 }),
      entry({ id: 2, role: 'assistant', timestamp: lastAt }),
    ]);
    const getRecentSessionEntries = vi.fn(() => persisted);

    try {
      registerAmbientOperation({
        scheduler,
        sessionManager: {
          resolveStartupSessionMetadata: () => {
            const latest = persisted.at(-1);
            return {
              sessionId: 'api:main',
              channelId: 'api:main',
              channelType: 'api',
              timestamp: latest?.timestamp ?? lastAt,
              lastRole: latest?.role ?? 'assistant',
            };
          },
          getRecentMessages,
          getRecentSessionEntries,
          appendSystemNote: (_channelId, note, source) => {
            notes.push(note);
            persisted.push(entry({
              id: persisted.length + 10,
              role: 'system',
              timestamp: Date.now(),
              content: note,
              metadata: JSON.stringify({
                sessionLane: {
                  schemaVersion: 1,
                  kind: 'internal',
                  source,
                },
              }),
            }));
          },
        },
        intervalMs: 1_000,
      });

      nowMs += 1_000;
      await scheduler.tick();
      expect(notes).toHaveLength(1);
      expect(sent).toHaveLength(0);
      expect(notes[0]).toContain('No outbound message was sent');
      expect(getRecentMessages).toHaveBeenCalledTimes(1);
      expect(getRecentSessionEntries).toHaveBeenCalledTimes(1);

      getRecentMessages.mockClear();
      getRecentSessionEntries.mockClear();
      nowMs += 1_000;
      await scheduler.tick();
      expect(notes).toHaveLength(1);
      expect(getRecentMessages).not.toHaveBeenCalled();
      expect(getRecentSessionEntries).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('uses scheduler eligibility to block ambient persistence when write budget is denied', async () => {
    let nowMs = Date.parse('2026-06-11T05:59:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const eventBus = new EventBus();
    const gate = createEligibilityGate(() => ({
      getTier: () => 'custom',
      getGrantedTokens: () => new Set(),
      has: () => false,
    }));
    const scheduler = new Scheduler(
      eventBus,
      { tickIntervalMs: 100, heartbeatIntervalMs: 500 },
      { eligibilityGate: gate },
    );
    const appendSystemNote = vi.fn();
    const lastAt = Date.parse('2026-06-10T22:00:00.000Z');

    try {
      registerAmbientOperation({
        scheduler,
        sessionManager: {
          resolveStartupSessionMetadata: () => ({ sessionId: 'api:main', channelId: 'api:main', channelType: 'api', timestamp: lastAt }),
          getRecentMessages: () => [
            entry({ role: 'user', timestamp: lastAt }),
          ],
          appendSystemNote,
        },
        eligibilityGate: gate,
        intervalMs: 1_000,
      });

      nowMs += 1_000;
      await scheduler.tick();

      expect(appendSystemNote).not.toHaveBeenCalled();
      expect(scheduler.getTask('background-maintenance')).toMatchObject({
        lastOutcome: 'succeeded',
      });
    } finally {
      nowSpy.mockRestore();
    }
  });
});
