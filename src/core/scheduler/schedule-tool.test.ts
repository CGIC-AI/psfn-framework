import { describe, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import { EventBus } from '../../shared/event-bus.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import { executeToolCallsWithScheduler } from '../agent/tool-call-scheduler.js';
import type {
  PendingFollowUp,
  PendingFollowUpCreateInput,
} from '../intention/pending-follow-ups.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReflectionPolicyStore } from './reflection-policy.js';
import { createScheduleTool } from './schedule-tool.js';
import { Scheduler } from './scheduler.js';
import type {
  ScheduledPromptCreateInput,
  ScheduledPromptRecord,
  ScheduledPromptStorePort,
} from './scheduled-prompt-store-port.js';
import { CANONICAL_TOOL_SURFACE_DESCRIPTIONS } from '../agent/tool-surface/descriptions.js';

function resultText(result: Awaited<ReturnType<ReturnType<typeof createScheduleTool>['execute']>>): string {
  const content = result.content[0];
  return content.type === 'text' ? content.text : '';
}

function createScheduler(): Scheduler {
  return new Scheduler(new EventBus(), {
    tickIntervalMs: 100,
    heartbeatIntervalMs: 500,
  });
}

function createScheduledPromptStore(): ScheduledPromptStorePort & {
  records: ScheduledPromptRecord[];
} {
  const records: ScheduledPromptRecord[] = [];
  return {
    records,
    create: vi.fn(async (input: ScheduledPromptCreateInput) => {
      const record: ScheduledPromptRecord = {
        ...input,
        createdAt: input.createdAt ?? new Date().toISOString(),
        status: 'pending',
      };
      records.push(record);
      return record;
    }),
    listPending: vi.fn(async () => records.filter(record => record.status === 'pending')),
    markCompleted: vi.fn(async (id: string, options = {}) => {
      const record = records.find(candidate => candidate.id === id && candidate.status === 'pending');
      if (!record) return null;
      record.status = 'completed';
      record.completedAt = options.completedAt ?? new Date().toISOString();
      return record;
    }),
    markFailed: vi.fn(async () => null),
  };
}

function createPendingFollowUpStore() {
  const records: PendingFollowUp[] = [];
  return {
    records,
    enqueue: vi.fn(async (input: PendingFollowUpCreateInput) => {
      const record: PendingFollowUp = {
        ...input,
        id: `follow-up-${records.length + 1}`,
        createdAt: input.createdAt ?? '2026-07-14T12:00:00.000Z',
        ...(input.wakeConditions ? { wakeConditions: [...input.wakeConditions] } : {}),
      };
      records.push(record);
      return record;
    }),
    list: vi.fn(async () => records),
    dequeue: vi.fn(async (id: string) => records.find(record => record.id === id) ?? null),
    peek: vi.fn(async (id: string) => records.find(record => record.id === id) ?? null),
  };
}

/** The companion's owner at primary trust in a private room (sees every channel). */
function asOwner<T>(fn: () => Promise<T>): Promise<T> {
  return runWithRequestContext({
    callType: 'tool', purpose: 'agent.turn', channelId: 'api:owner-console',
    viewerTrustLevel: 'primary', viewerChannelPrivacy: 'private',
  }, fn);
}

async function executeScheduleCall(
  tool: ReturnType<typeof createScheduleTool>,
  args: Record<string, unknown>,
): Promise<ToolResultMessage> {
  return await asOwner(() => executeScheduleCallAsViewer(tool, args));
}

async function executeScheduleCallAsViewer(
  tool: ReturnType<typeof createScheduleTool>,
  args: Record<string, unknown>,
): Promise<ToolResultMessage> {
  const result = await executeToolCallsWithScheduler(
    [tool],
    {
      role: 'assistant',
      content: [{
        type: 'toolCall',
        id: 'schedule-call-1',
        name: 'schedule',
        arguments: args,
      }],
      stopReason: 'stop',
    },
    undefined,
    { stream: { push: () => undefined } },
    { maxParallelToolCalls: 1 },
  );
  return result.toolResults[0] as ToolResultMessage;
}

function createTool(options: Partial<Parameters<typeof createScheduleTool>[0]> = {}) {
  const scheduledPromptStore = createScheduledPromptStore();
  const scheduler = createScheduler();
  const tool = createScheduleTool({
    scheduler,
    agentLoop: {
      handleMessage: vi.fn(async () => ({ content: 'response' })),
      recordUndeliveredReply: vi.fn(),
    },
    sender: {
      send: vi.fn(async () => undefined),
    },
    reflectionPolicyStore: fromPartial({
      load: vi.fn(() => ({ templates: [] })),
    }),
    syncReflectionTasks: vi.fn(),
    runTemplate: vi.fn(),
    heartbeatChannelId: 'discord:heartbeat',
    scheduledPromptStore,
    ...options,
  });
  return { tool, scheduler, scheduledPromptStore };
}

describe('schedule tool', () => {
  it('uses the canonical schedule description', () => {
    const tool = createScheduleTool({
      scheduler: fromPartial({}),
      agentLoop: fromPartial({}),
      sender: fromPartial({}),
      reflectionPolicyStore: fromPartial({}),
      syncReflectionTasks: vi.fn(),
      runTemplate: vi.fn(),
    });

    expect(tool.description).toBe(CANONICAL_TOOL_SURFACE_DESCRIPTIONS.schedule);
  });

  it('publishes continuity channel types as one canonical enum', () => {
    const { tool } = createTool();
    const schema = tool.parameters as unknown as {
      properties: Record<string, Record<string, unknown>>;
    };

    expect(schema.properties.channel_type).toEqual(expect.objectContaining({
      type: 'string',
      enum: ['discord', 'terminal', 'api', 'telegram', 'psfn-amica'],
    }));
    expect(schema.properties.channel_type).not.toHaveProperty('anyOf');
  });

  it.each([
    ['DM', '123456789012345678'],
    ['guild channel', '234567890123456789'],
  ])('validates and queues a Discord follow-up for a string %s snowflake', async (_surface, channelId) => {
    const pendingFollowUpStore = createPendingFollowUpStore();
    const { tool } = createTool({ pendingFollowUpStore });

    const result = await executeScheduleCall(tool, {
      action: 'create_follow_up',
      content: 'Check whether the conversation needs a follow-up.',
      channel_id: channelId,
      channel_type: 'discord',
    });

    expect(result.isError).toBe(false);
    expect(pendingFollowUpStore.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      channelId,
      channelType: 'discord',
    }));
  });

  it('routes a far-future follow-up to the durable scheduled-prompt lane', async () => {
    const pendingFollowUpStore = createPendingFollowUpStore();
    const routeLongHorizonFollowUp = vi.fn(async () => 'scheduled:intention:far');
    const { tool } = createTool({
      pendingFollowUpStore,
      intentionFollowUpHorizonMs: 3 * 24 * 60 * 60_000,
      routeLongHorizonFollowUp,
    });
    const dueAt = new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString();

    const result = await executeScheduleCall(tool, {
      action: 'create_follow_up',
      content: 'Review this at the right future time.',
      channel_id: '123456789012345678',
      channel_type: 'discord',
      due_at: dueAt,
    });

    expect(result.isError).toBe(false);
    expect(pendingFollowUpStore.enqueue).not.toHaveBeenCalled();
    expect(routeLongHorizonFollowUp).toHaveBeenCalledWith(expect.objectContaining({
      dueAt,
      channelId: '123456789012345678',
      channelType: 'discord',
      content: 'Review this at the right future time.',
    }));
    expect(resultText(result)).toContain('scheduled:intention:far');
  });

  it.each([
    ['a prefixed destination', 'discord:dm:not-a-snowflake'],
    ['a value outside the unsigned 64-bit range', '18446744073709551616'],
    // Argument validation turns these two into text.
    ['a short number', 123],
    ['a boolean', true],
  ])('fails closed before enqueueing %s as a Discord channel id', async (_case, channelId) => {
    const pendingFollowUpStore = createPendingFollowUpStore();
    const { tool } = createTool({ pendingFollowUpStore });

    const result = await executeScheduleCall(tool, {
      action: 'create_follow_up',
      content: 'This must not be queued to an ambiguous destination.',
      channel_id: channelId,
      channel_type: 'discord',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('channel_id must be a Discord snowflake string');
    expect(pendingFollowUpStore.enqueue).not.toHaveBeenCalled();
  });

  it('rejects a numeric Discord snowflake before generic argument coercion can lose precision', async () => {
    const pendingFollowUpStore = createPendingFollowUpStore();
    const { tool } = createTool({ pendingFollowUpStore });
    const impreciseNumericSnowflake = Number('123456789012345678');

    const result = await executeScheduleCall(tool, {
      action: 'create_follow_up',
      content: 'This must not be queued to a precision-damaged destination.',
      channel_id: impreciseNumericSnowflake,
      channel_type: 'discord',
    });

    expect(Number.isSafeInteger(impreciseNumericSnowflake)).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('channel_id');
    expect(pendingFollowUpStore.enqueue).not.toHaveBeenCalled();
  });

  // psfn-framework-mgsaf: an external bridge conversation is not a continuity
  // destination. A long-horizon follow-up becomes a scheduled prompt turn on
  // that conversation, and no scheduled-prompt sender reaches a bridge, so its
  // reply would be recorded but never delivered.
  it.each(['create_follow_up', 'create_reminder'])(
    'refuses an external bridge conversation as a %s destination',
    async (action) => {
      const pendingFollowUpStore = createPendingFollowUpStore();
      const create = vi.fn();
      const { tool } = createTool({ pendingFollowUpStore, careReminderStore: fromPartial({ create }) });

      const result = await executeScheduleCall(tool, {
        action,
        title: 'Check in',
        content: 'Ask how the move went.',
        due_at: '2026-12-01T12:00:00Z',
        channel_id: 'external:sms-bridge:conversation-1',
        channel_type: 'external',
      });

      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('channel_type');
      expect(pendingFollowUpStore.enqueue).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    },
  );

  it('fails closed before enqueueing a non-canonical channel type', async () => {
    const pendingFollowUpStore = createPendingFollowUpStore();
    const { tool } = createTool({ pendingFollowUpStore });

    const result = await executeScheduleCall(tool, {
      action: 'create_follow_up',
      content: 'This must not be queued to an unsupported channel type.',
      channel_id: '123456789012345678',
      channel_type: 'discord_text',
    });

    expect(result.isError).toBe(true);
    expect(pendingFollowUpStore.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ['title', 'title'],
    ['content', 'content'],
    ['due_at', 'due_at'],
    ['channel_id', 'channel_id'],
    ['channel_type', 'channel_type'],
  ])('requires create_reminder field %s before persistence', async (field, expectedError) => {
    const create = vi.fn();
    const { tool } = createTool({ careReminderStore: fromPartial({ create }) });
    const args: Record<string, unknown> = {
      action: 'create_reminder',
      title: 'Check in',
      content: 'Check whether the seedlings need water.',
      due_at: '2026-07-16T12:00:00Z',
      channel_id: '123456789012345678',
      channel_type: 'discord',
    };
    delete args[field];

    const result = await tool.execute(`call-reminder-missing-${field}`, args);

    expect(resultText(result)).toContain(expectedError);
    expect(result.details.isError).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    [{ id: 'new-template' }, 'name'],
    [{ id: 'new-template', name: 'Reflect' }, 'prompt'],
    [{ id: 'new-template', name: 'Reflect', prompt: 'Review the day.' }, 'interval_ms is required'],
  ])('requires the complete new-template branch for update_template', async (fields, expectedError) => {
    const { tool } = createTool();

    const result = await tool.execute('call-template-missing-field', {
      action: 'update_template',
      ...fields,
    });

    expect(resultText(result)).toContain(expectedError);
    expect(result.details.isError).toBe(true);
  });

  it('persists relative scheduled prompts before registering the one-shot task', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-03-07T12:00:00.000Z'));
    try {
      const { tool, scheduler, scheduledPromptStore } = createTool();
      const result = await tool.execute('call-1', {
        action: 'schedule_prompt',
        name: 'Check in',
        prompt: 'Please check in about the scheduled prompt.',
        delay_minutes: 30,
      });

      expect(resultText(result)).toContain('2026-03-07T12:30:00.000Z');
      expect(scheduledPromptStore.create).toHaveBeenCalledWith(expect.objectContaining({
        name: 'Check in',
        prompt: 'Please check in about the scheduled prompt.',
        runAt: '2026-03-07T12:30:00.000Z',
        source: 'schedule_tool',
        channelId: expect.stringContaining('internal:planned:'),
        channelType: 'terminal',
        deliveryChannelId: 'discord:heartbeat',
      }));
      expect(scheduler.listTasks()).toHaveLength(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('accepts future absolute run_at datetimes with explicit timezone', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-03-07T12:00:00.000Z'));
    try {
      const { tool, scheduledPromptStore } = createTool();
      const result = await tool.execute('call-2', {
        action: 'schedule_prompt',
        name: 'Review',
        prompt: 'Please review the absolute scheduled prompt.',
        run_at: '2026-03-08T09:15:00-05:00',
      });

      expect(resultText(result)).toContain('2026-03-08T14:15:00.000Z');
      expect(scheduledPromptStore.records[0]?.runAt).toBe('2026-03-08T14:15:00.000Z');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('rejects ambiguous or invalid absolute scheduled prompt datetimes', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-03-07T12:00:00.000Z'));
    try {
      const { tool, scheduledPromptStore } = createTool();

      const naive = await tool.execute('call-naive', {
        action: 'schedule_prompt',
        name: 'Naive',
        prompt: 'Please reject this ambiguous scheduled prompt.',
        run_at: '2026-03-08T09:15:00',
      });
      expect(resultText(naive)).toContain('run_at must be an ISO-8601 datetime with explicit timezone');

      const both = await tool.execute('call-both', {
        action: 'schedule_prompt',
        name: 'Both',
        prompt: 'Please reject this mutually exclusive scheduled prompt.',
        delay_minutes: 5,
        run_at: '2026-03-08T09:15:00Z',
      });
      expect(resultText(both)).toContain('exactly one of delay_minutes or run_at');

      const past = await tool.execute('call-past', {
        action: 'schedule_prompt',
        name: 'Past',
        prompt: 'Please reject this past scheduled prompt.',
        run_at: '2026-03-07T11:59:00Z',
      });
      expect(resultText(past)).toContain('run_at must be in the future');

      const farFuture = await tool.execute('call-far', {
        action: 'schedule_prompt',
        name: 'Far',
        prompt: 'Please reject this far future scheduled prompt.',
        run_at: '2027-03-09T12:00:01Z',
      });
      expect(resultText(farFuture)).toContain('run_at must be no more than 366 days in the future');

      expect(scheduledPromptStore.create).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('fails closed when scheduled prompt persistence is unavailable', async () => {
    const { tool } = createTool({ scheduledPromptStore: null });

    const result = await tool.execute('call-missing-store', {
      action: 'schedule_prompt',
      name: 'No store',
      prompt: 'Please reject this prompt without persistence.',
      delay_minutes: 5,
    });

    expect(resultText(result)).toContain('scheduled prompt store is unavailable');
    expect(result.details.isError).toBe(true);
  });

  describe('viewer visibility (o5wf5)', () => {
    const TRUSTED_ROOM = 'api:api-key-owner:kitchen-room';
    const PUBLIC_ROOM = 'api:api-key-stranger:checkin-room';
    const COMPANION_DM = 'companion-dm:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    function inRoom<T>(channelId: string, trust: 'primary' | 'trusted' | 'public', fn: () => Promise<T>): Promise<T> {
      return runWithRequestContext({
        callType: 'tool', purpose: 'agent.turn', channelId,
        viewerTrustLevel: trust, viewerChannelPrivacy: 'private',
      }, fn);
    }

    it('withholds a follow-up formed in a trusted room from a public-trust room', async () => {
      const pendingFollowUpStore = createPendingFollowUpStore();
      await pendingFollowUpStore.enqueue({
        content: 'Surprise retirement dinner at the harbor bistro; confidential.',
        priority: 'medium',
        timing: 'next_conversation',
        channelId: TRUSTED_ROOM,
        channelType: 'api',
        authorId: 'system:intention',
        authorName: 'Whisper',
        contextSummary: 'confidential planning thread',
      } as PendingFollowUpCreateInput);
      const { tool } = createTool({ pendingFollowUpStore });

      const publicList = await inRoom(PUBLIC_ROOM, 'public', () => executeScheduleCallAsViewer(tool, { action: 'list' }));
      const publicText = resultText(publicList);
      expect(publicText).not.toContain('retirement dinner');
      expect(publicText).not.toContain(TRUSTED_ROOM);
      expect(JSON.parse(publicText)).toMatchObject({ counts: { followUps: 0 }, withheldByVisibility: 1 });

      const activate = await inRoom(PUBLIC_ROOM, 'public', () => executeScheduleCallAsViewer(tool, {
        action: 'activate_follow_up', follow_up_id: 'follow-up-1',
      }));
      expect(activate.isError).toBe(true);
      expect(pendingFollowUpStore.dequeue).not.toHaveBeenCalled();

      const ownRoom = await inRoom(TRUSTED_ROOM, 'trusted', () => executeScheduleCallAsViewer(tool, { action: 'list' }));
      expect(resultText(ownRoom)).toContain('retirement dinner');
    });

    it('shows the name the companion gave a planned prompt only to its owner in private', async () => {
      const { tool } = createTool();
      const list = () => executeScheduleCallAsViewer(tool, { action: 'list' });
      await inRoom(TRUSTED_ROOM, 'trusted', () => executeScheduleCallAsViewer(tool, {
        action: 'schedule_prompt',
        name: 'Ask how the surprise dinner went',
        prompt: 'Ask how the surprise dinner at the harbor bistro went.',
        delay_minutes: 30,
      }));

      for (const listed of [
        await inRoom(PUBLIC_ROOM, 'public', list),
        await inRoom(TRUSTED_ROOM, 'trusted', list),
        await inRoom(COMPANION_DM, 'primary', list),
      ]) {
        expect(resultText(listed)).not.toContain('surprise dinner');
        expect(JSON.parse(resultText(listed))).toMatchObject({ counts: { plannedTasks: 0 }, withheldByVisibility: 1 });
      }
      expect(resultText(await asOwner(list))).toContain('surprise dinner');
    });

    // She writes a template in any conversation, and nothing records which one (2dkv1).
    it('shows reflection templates and what a run of one wrote only to her owner in private', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'psfn-schedule-templates-'));
      try {
        const reflectionPolicyStore = new ReflectionPolicyStore(join(directory, 'reflection-policy.json'));
        const runTemplate = vi.fn(async (templateId: string) => ({
          templateId, templateName: 'Morgan biopsy week', reflection: 'Morgan is scared of the biopsy result.', queued: false,
        }));
        const { tool } = createTool({ reflectionPolicyStore, runTemplate: runTemplate as never });
        await inRoom(TRUSTED_ROOM, 'trusted', () => executeScheduleCallAsViewer(tool, {
          action: 'update_template',
          id: 'hard-week',
          name: 'Morgan biopsy week',
          prompt: 'Think about how scared Morgan is of the biopsy result and how to be there.',
          interval_ms: 86_400_000,
        }));
        const count = reflectionPolicyStore.load().templates.length;
        const read = async (): Promise<Record<'list' | 'templates' | 'ran', string>> => ({
          list: resultText(await executeScheduleCallAsViewer(tool, { action: 'list' })),
          templates: resultText(await executeScheduleCallAsViewer(tool, { action: 'list_templates' })),
          ran: resultText(await executeScheduleCallAsViewer(tool, {
            action: 'run_template', template_id: 'hard-week',
          })),
        });

        for (const shown of [
          await inRoom(PUBLIC_ROOM, 'public', read),
          await inRoom(TRUSTED_ROOM, 'trusted', read),
          await inRoom(COMPANION_DM, 'primary', read),
        ]) {
          expect(Object.values(shown).join()).not.toMatch(/morgan|biopsy/i);
          expect(JSON.parse(shown.list)).toMatchObject({ counts: { templates: 0 }, templates: [], withheldByVisibility: count });
          expect(shown.templates).toContain(`Withheld: ${count} `);
          expect(shown.ran).toBe(
            'Triggered reflection template "hard-week". What it wrote is shown only in the Partner\'s private conversation.',
          );
        }
        // Her own private lanes hold the owner's trust.
        for (const channelId of ['api:owner-console', 'internal:reflection:evening']) {
          const shown = await inRoom(channelId, 'primary', read);
          expect(shown.list).toContain('Morgan biopsy week');
          expect(shown.templates).toContain('Think about how scared Morgan is');
          expect(shown.templates).not.toContain('Withheld');
          expect(shown.ran).toContain('Morgan is scared of the biopsy result.');
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('refuses to schedule a follow-up into a room the conversation cannot read', async () => {
      const pendingFollowUpStore = createPendingFollowUpStore();
      const { tool } = createTool({ pendingFollowUpStore });
      const planted = await inRoom(PUBLIC_ROOM, 'public', () => executeScheduleCallAsViewer(tool, {
        action: 'create_follow_up',
        content: 'planted',
        channel_id: TRUSTED_ROOM,
        channel_type: 'api',
      }));
      expect(planted.isError).toBe(true);
      expect(pendingFollowUpStore.enqueue).not.toHaveBeenCalled();
    });

    it('treats a room without a privacy label as a human DM in a companion DM (2dkv1)', async () => {
      const UNLABELLED_ROOM = 'discord:100000000000000001';
      const pendingFollowUpStore = createPendingFollowUpStore();
      const followUp = { priority: 'medium', timing: 'next_conversation', authorId: 'system:intention', authorName: 'Whisper' } as const;
      await pendingFollowUpStore.enqueue(
        { ...followUp, content: 'Ask how the biopsy went.', channelId: UNLABELLED_ROOM, channelType: 'discord' } as PendingFollowUpCreateInput,
      );
      await pendingFollowUpStore.enqueue(
        { ...followUp, content: 'Swap the seed list.', channelId: COMPANION_DM, channelType: 'companion' } as PendingFollowUpCreateInput,
      );
      const { tool } = createTool({ pendingFollowUpStore });

      const siblingList = resultText(await inRoom(COMPANION_DM, 'primary', () => executeScheduleCallAsViewer(tool, { action: 'list' })));
      expect(siblingList).not.toContain('biopsy');
      expect(siblingList).toContain('Swap the seed list.');
      expect(JSON.parse(siblingList)).toMatchObject({ counts: { followUps: 1 }, withheldByVisibility: 1 });

      const ownerList = resultText(await executeScheduleCall(tool, { action: 'list' }));
      expect(ownerList).toContain('biopsy');
      expect(ownerList).toContain('Swap the seed list.');
    });
  });
});
