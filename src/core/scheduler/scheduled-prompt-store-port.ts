import type { ChannelType } from '../../shared/contracts/runtime.js';

export type ScheduledPromptSource = 'schedule_tool' | 'intention_appraisal';
export type ScheduledPromptStatus = 'pending' | 'completed' | 'failed';

export interface ScheduledPromptRecord {
  id: string;
  name: string;
  prompt: string;
  runAt: string;
  createdAt: string;
  source: ScheduledPromptSource;
  channelId: string;
  channelType: ChannelType;
  authorId: string;
  authorName: string;
  status: ScheduledPromptStatus;
  deliveryChannelId?: string;
  /** When it was settled, delivered or not. */
  completedAt?: string;
  /** Why its reply was not delivered; set exactly when `status` is `failed`. */
  failureReason?: string;
}

export interface ScheduledPromptCreateInput {
  id: string;
  name: string;
  prompt: string;
  runAt: string;
  createdAt?: string;
  source: ScheduledPromptSource;
  channelId: string;
  channelType: ChannelType;
  authorId: string;
  authorName: string;
  deliveryChannelId?: string;
}

export interface ScheduledPromptListOptions {
  limit?: number;
  source?: ScheduledPromptSource;
}

export interface ScheduledPromptCompletionOptions {
  completedAt?: string;
}

export interface ScheduledPromptFailure {
  failedAt: string;
  failureReason: string;
}

export interface ScheduledPromptStorePort {
  readonly calendar?: import('./calendar.js').CalendarStore;
  create(input: ScheduledPromptCreateInput): Promise<ScheduledPromptRecord>;
  getById(id: string): Promise<ScheduledPromptRecord | null>;
  listPending(options?: ScheduledPromptListOptions): Promise<ScheduledPromptRecord[]>;
  markCompleted(
    id: string,
    options?: ScheduledPromptCompletionOptions,
  ): Promise<ScheduledPromptRecord | null>;
  /** Settles a pending prompt whose channel refused its reply for good, so that no restart runs it again. */
  markFailed(id: string, failure: ScheduledPromptFailure): Promise<ScheduledPromptRecord | null>;
}
