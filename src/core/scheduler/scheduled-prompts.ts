import { ChannelSendRefusedError } from '../../shared/channel-send-refused.js';
import { createComponentLogger } from '../../shared/logger.js';
import type { MessageSender } from '../../system/lifecycle/notifications.js';
import { isAgentProcessingPromptError, isPreemptedTurnError } from '../../system/lifecycle/turn-contention.js';
import type { ProactiveOutboundDispatcherOptions } from '../intention/proactive-outbound.js';
import type { Scheduler } from './scheduler.js';
import type {
  ScheduledPromptRecord,
  ScheduledPromptStorePort,
} from './scheduled-prompt-store-port.js';

const log = createComponentLogger('ScheduledPrompts');
const DEFAULT_REHYDRATE_LIMIT = 500;

export interface ScheduledPromptAgentLoop {
  handleMessage(message: {
    id: string;
    channelId: string;
    channelType: ScheduledPromptRecord['channelType'];
    authorId: string;
    authorName: string;
    content: string;
    timestamp: Date;
  }): Promise<{ content: string }>;
  waitForIdle?(): Promise<void>;
  /** Tells her in the conversation that what she just said there reached nobody. */
  recordUndeliveredReply(channelId: string, reason: string): void;
}

export interface ScheduledPromptRuntimeOptions {
  scheduler: Scheduler;
  agentLoop: ScheduledPromptAgentLoop;
  sender: MessageSender;
  scheduledPromptStore: Pick<ScheduledPromptStorePort, 'listPending' | 'markCompleted' | 'markFailed'>;
  /** Permission only. It never names a destination: that comes from the record. */
  isApprovedPrimaryChannel: ProactiveOutboundDispatcherOptions['isApprovedPrimaryChannel'];
  now?: () => number;
}

export interface RegisterScheduledPromptTaskOptions extends ScheduledPromptRuntimeOptions {
  record: ScheduledPromptRecord;
  rehydrated: boolean;
}

function parseRunAt(record: ScheduledPromptRecord): number {
  const runAt = Date.parse(record.runAt);
  if (!Number.isFinite(runAt)) {
    throw new Error(`Scheduled prompt "${record.id}" has invalid runAt "${record.runAt}"`);
  }
  return runAt;
}

function buildPromptContent(
  record: ScheduledPromptRecord,
  rehydrated: boolean,
  deliveredAtMs: number,
): string {
  const runAtMs = parseRunAt(record);
  if (!rehydrated || deliveredAtMs <= runAtMs) {
    return record.prompt;
  }
  return [
    `[Scheduled prompt delivery note: This prompt was scheduled for ${record.runAt} and delivered late after a restart at ${new Date(deliveredAtMs).toISOString()}.]`,
    '',
    record.prompt,
  ].join('\n');
}

/**
 * The record alone decides where its reply goes, so a restart cannot redirect
 * it: the destination it was stored with, or else the conversation it belongs
 * to when autonomous text may be sent there. Any other reply stays recorded in
 * its own conversation and is not sent.
 */
async function resolveDeliveryChannelId(
  options: RegisterScheduledPromptTaskOptions,
): Promise<string | undefined> {
  const { channelId, deliveryChannelId } = options.record;
  if (deliveryChannelId) return deliveryChannelId;
  return await options.isApprovedPrimaryChannel(channelId) ? channelId : undefined;
}

/**
 * The scheduler runs a prompt only once. So a prompt that is refused because she answers somebody else is tried until
 * it has its turn. One that gives way to somebody is tried only once more, because its tools may have acted.
 */
async function answerPrompt(options: RegisterScheduledPromptTaskOptions): Promise<{ content: string }> {
  const { agentLoop, record } = options;
  let hasGivenWay = false;
  for (;;) {
    const deliveredAtMs = options.now?.() ?? Date.now();
    try {
      return await agentLoop.handleMessage({
        id: `planned-${deliveredAtMs}`,
        channelId: record.channelId,
        channelType: record.channelType,
        authorId: record.authorId,
        authorName: record.authorName,
        content: buildPromptContent(record, options.rehydrated, deliveredAtMs),
        timestamp: new Date(deliveredAtMs),
      });
    } catch (error) {
      const givesWay = isPreemptedTurnError(error);
      if (!agentLoop.waitForIdle || !isAgentProcessingPromptError(error) || (givesWay && hasGivenWay)) throw error;
      hasGivenWay ||= givesWay;
      await agentLoop.waitForIdle();
    }
  }
}

/**
 * Her turn already recorded the reply; the note after it says that nobody got it. Asking her again after a restart
 * repeats the whole turn, so a prompt whose channel would refuse it again is settled as failed. Otherwise it stays pending.
 */
async function recordRefusedReply(
  { agentLoop, now, record, scheduledPromptStore }: RegisterScheduledPromptTaskOptions,
  refusal: ChannelSendRefusedError,
): Promise<void> {
  agentLoop.recordUndeliveredReply(record.channelId, refusal.message);
  if (!refusal.permanent) return;
  const failed = await scheduledPromptStore.markFailed(record.id, {
    failedAt: new Date(now?.() ?? Date.now()).toISOString(),
    failureReason: refusal.message,
  });
  if (!failed) {
    throw new Error(`Scheduled prompt "${record.id}" was refused but could not be marked failed`, { cause: refusal });
  }
}

export function registerScheduledPromptTask(options: RegisterScheduledPromptTaskOptions): void {
  const runAt = parseRunAt(options.record);
  options.scheduler.register({
    id: options.record.id,
    name: options.record.name,
    type: 'one-shot',
    intervalMs: 0,
    runAt,
    handler: async () => {
      const response = await answerPrompt(options);
      const deliveryChannelId = await resolveDeliveryChannelId(options);
      if (deliveryChannelId) {
        try {
          await options.sender.send(deliveryChannelId, response.content);
        } catch (error) {
          if (error instanceof ChannelSendRefusedError) await recordRefusedReply(options, error);
          throw error;
        }
      }

      const completed = await options.scheduledPromptStore.markCompleted(options.record.id, {
        completedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
      });
      if (!completed) {
        throw new Error(`Scheduled prompt "${options.record.id}" fired but could not be marked complete`);
      }
    },
    state: 'idle',
  });
}

export async function rehydrateScheduledPromptTasks(
  options: ScheduledPromptRuntimeOptions & { limit?: number },
): Promise<number> {
  const pending = await options.scheduledPromptStore.listPending({
    limit: options.limit ?? DEFAULT_REHYDRATE_LIMIT,
  });
  const now = options.now?.() ?? Date.now();
  for (const record of pending) {
    const runAt = parseRunAt(record);
    if (options.scheduler.getTask(record.id)) {
      throw new Error(`Scheduled prompt "${record.id}" is already registered`);
    }
    if (runAt <= now) {
      log.warn('Rehydrating past-due scheduled prompt; it will fire on the next scheduler tick', {
        id: record.id,
        scheduledFor: record.runAt,
        rehydratedAt: new Date(now).toISOString(),
      });
    }
    registerScheduledPromptTask({
      scheduler: options.scheduler,
      agentLoop: options.agentLoop,
      sender: options.sender,
      scheduledPromptStore: options.scheduledPromptStore,
      record,
      rehydrated: true,
      isApprovedPrimaryChannel: options.isApprovedPrimaryChannel,
      ...(options.now ? { now: options.now } : {}),
    });
  }
  return pending.length;
}
