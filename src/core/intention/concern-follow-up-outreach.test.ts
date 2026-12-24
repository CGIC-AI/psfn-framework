import { describe, expect, it, vi } from 'vitest';
import { runConcernFollowUpOutreachOnce, type ConcernFollowUpOutreachDeps } from './concern-follow-up-outreach.js';
import type { ActiveConcern } from './concerns.js';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-09-23T15:00:00.000Z');

function concern(overrides: Partial<ActiveConcern> = {}): ActiveConcern {
  return {
    id: 'concern-1',
    text: 'Mo had a job interview',
    priority: 'medium',
    source: 'appraisal',
    status: 'active',
    contactId: 'contact-human',
    createdAt: new Date(NOW - 24 * HOUR).toISOString(),
    expiresAt: new Date(NOW + 24 * HOUR).toISOString(),
    nextReviewAt: new Date(NOW - HOUR).toISOString(),
    ...overrides,
  } as ActiveConcern;
}

function deps(
  concerns: ActiveConcern[],
  decision: Awaited<ReturnType<ConcernFollowUpOutreachDeps['consentEvaluator']['evaluate']>>,
  overrides: Partial<ConcernFollowUpOutreachDeps> = {},
) {
  const transitionConcernStatus = vi.fn(async () => concerns[0]!);
  const evaluate = vi.fn(async () => decision);
  return {
    transitionConcernStatus,
    evaluate,
    deps: {
      concerns: { list: async () => concerns, transitionConcernStatus },
      consentEvaluator: { evaluate },
      resolveDeliveryChannel: async () => ({
        channelId: 'dm-primary', channelType: 'discord' as const, contactName: 'Mo', companionTarget: false,
      }),
      deferDelayMs: 3 * HOUR,
      maxPerRun: 1,
      pacing: { isPaced: async () => false, markAsked: vi.fn(async () => undefined) },
      ...overrides,
    } satisfies ConcernFollowUpOutreachDeps,
  };
}

describe('due concern follow-up outreach', () => {
  it('asks only about due concerns with a contact and produces concern-provenance outbound', async () => {
    const harness = deps([
      concern(),
      concern({ id: 'not-due', nextReviewAt: new Date(NOW + HOUR).toISOString() }),
      concern({ id: 'no-contact', contactId: undefined }),
    ], { action: 'message', content: 'How did the interview go?' });
    const result = await runConcernFollowUpOutreachOnce(harness.deps, NOW);
    expect(harness.evaluate).toHaveBeenCalledOnce();
    expect(harness.evaluate).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'contact-human',
      reason: 'You meant to follow up with them about this: Mo had a job interview',
    }));
    expect(result.produced).toEqual([expect.objectContaining({
      concernId: 'concern-1',
      candidate: expect.objectContaining({
        payload: expect.objectContaining({ content: 'How did the interview go?', concernIds: ['concern-1'] }),
      }),
    })]);
    // Held durably before the turn, then cleared once she answered.
    expect(harness.transitionConcernStatus.mock.calls.map(([, input]) => input)).toEqual([
      { status: 'active', nextReviewAt: new Date(NOW + 3 * HOUR).toISOString() },
      { status: 'active', clearNextReview: true },
    ]);
  });

  it('re-queues on later and stops asking when there is no private route', async () => {
    const later = deps([concern()], { action: 'defer' });
    await expect(runConcernFollowUpOutreachOnce(later.deps, NOW)).resolves.toMatchObject({ deferred: ['concern-1'] });
    expect(later.transitionConcernStatus).toHaveBeenCalledOnce();

    const noRoute = deps([concern()], { action: 'decline' }, { resolveDeliveryChannel: async () => null });
    await expect(runConcernFollowUpOutreachOnce(noRoute.deps, NOW)).resolves.toMatchObject({
      blocked: [{ concernId: 'concern-1', reason: 'no_delivery_channel' }],
    });
    expect(noRoute.evaluate).not.toHaveBeenCalled();
  });

  it('asks about a thread for a companion chat only when it was formed in that chat', async () => {
    const chat = 'companion-dm:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const markAsked = vi.fn(async () => undefined);
    const toSibling = {
      resolveDeliveryChannel: async () => ({
        channelId: chat, channelType: 'companion' as const, contactName: 'Sibling', companionTarget: true,
      }),
      pacing: { isPaced: async () => false, markAsked },
    };
    const text = 'Ask Sibling whether the lighthouse ledger worries them too';
    const filed = deps(
      [concern({ contactId: 'contact-sibling', source: 'agent', text })],
      { action: 'message', content: 'Does it worry you?' },
      toSibling,
    );
    await expect(runConcernFollowUpOutreachOnce(filed.deps, NOW)).resolves.toMatchObject({
      asked: 0, produced: [], blocked: [{ concernId: 'concern-1', reason: 'formed_outside_companion_chat' }],
    });
    expect(filed.evaluate).not.toHaveBeenCalled();
    expect(markAsked).not.toHaveBeenCalled();
    // It stops coming due here and stays a live thread everywhere else.
    expect(filed.transitionConcernStatus.mock.calls.map(([, input]) => input))
      .toEqual([{ status: 'active', clearNextReview: true }]);

    const formedThere = deps(
      [concern({ contactId: 'contact-sibling', originIcpRootInitiationId: '99999999-9999-4999-8999-999999999999' })],
      { action: 'decline' },
      toSibling,
    );
    await expect(runConcernFollowUpOutreachOnce(formedThere.deps, NOW)).resolves.toMatchObject({ asked: 1 });
  });

  it('waits out quiet hours without asking', async () => {
    const quiet = deps([concern()], { action: 'decline' }, {
      quietHours: { enabled: true, startLocalTime: '14:00', endLocalTime: '20:00', timeZone: 'UTC' },
    });
    await expect(runConcernFollowUpOutreachOnce(quiet.deps, NOW)).resolves.toMatchObject({ asked: 0 });
    expect(quiet.transitionConcernStatus).not.toHaveBeenCalled();
  });

  it('never asks a contact inside the shared per-contact cooldown', async () => {
    const paced = deps([concern()], { action: 'message', content: 'hi' }, {
      pacing: { isPaced: async () => true, markAsked: vi.fn(async () => undefined) },
    });
    await expect(runConcernFollowUpOutreachOnce(paced.deps, NOW)).resolves.toMatchObject({ asked: 0 });
    expect(paced.evaluate).not.toHaveBeenCalled();

    const markAsked = vi.fn(async () => undefined);
    const fresh = deps([concern()], { action: 'decline' }, { pacing: { isPaced: async () => false, markAsked } });
    await runConcernFollowUpOutreachOnce(fresh.deps, NOW);
    expect(markAsked).toHaveBeenCalledWith('contact-human', NOW);
  });
});
