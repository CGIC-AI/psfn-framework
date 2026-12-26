import { getCurrentSlotStart } from '../../../core/scheduler/scheduler.js';
import type { RecurringCadence, ScheduledTask } from '../../../core/scheduler/types.js';
import type { ReflectionJournalActivity } from '../../../persistence/journals/reflection-metacognition-journal.js';
import type {
  AdminReflectionMetacognitionJournalApi,
  AdminScheduledTaskView,
  AdminSchedulerApi,
  AdminValuesJournalApi,
} from '../admin-contract.js';

export type AdminJournalStreamId =
  | 'values'
  | 'metacognition'
  | 'daily'
  | 'reflection';

export type AdminJournalRunHealth =
  | 'healthy'
  | 'running'
  | 'missed'
  | 'failed'
  | 'denied'
  | 'paused'
  | 'never_run'
  | 'unavailable';

export interface AdminJournalStreamStatus {
  available: boolean;
  count: number | null;
  latestAt: string | null;
}

export interface AdminJournalTaskStatus {
  taskId: string;
  health: AdminJournalRunHealth;
  state: string | null;
  lastRunAt: string | null;
  lastFinishedAt: string | null;
  lastOutcome: string | null;
  lastErrorAt: string | null;
  lastDeniedReason: string | null;
  attentionRequired: boolean;
}

export interface AdminJournalStatusData {
  generatedAt: string;
  streams: Record<AdminJournalStreamId, AdminJournalStreamStatus>;
  tasks: {
    daily: AdminJournalTaskStatus;
    weekly: AdminJournalTaskStatus;
  };
  attentionCount: number;
}

export interface BuildAdminJournalStatusOptions {
  valuesJournal?: AdminValuesJournalApi | null;
  reflectionMetacognitionJournal?: AdminReflectionMetacognitionJournalApi | null;
  scheduler?: AdminSchedulerApi | null;
  now?: () => number;
}

function isoOrNull(value: number | undefined): string | null {
  return value === undefined || !Number.isFinite(value)
    ? null
    : new Date(value).toISOString();
}

function latestIso(values: readonly string[]): string | null {
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    const timestamp = Date.parse(value);
    if (Number.isFinite(timestamp) && timestamp > latestMs) {
      latestMs = timestamp;
      latest = value;
    }
  }
  return latest;
}

function unavailableStream(): AdminJournalStreamStatus {
  return { available: false, count: null, latestAt: null };
}

function activityStream(activity: ReflectionJournalActivity | undefined): AdminJournalStreamStatus {
  return activity ? { available: true, ...activity } : unavailableStream();
}

function schedulerTasks(scheduler: AdminSchedulerApi | null | undefined): Array<
  AdminScheduledTaskView | ScheduledTask
> {
  if (!scheduler) return [];
  return scheduler.listTasks();
}

function taskMissedCurrentSlot(
  task: AdminScheduledTaskView | ScheduledTask,
  nowMs: number,
): boolean {
  if (task.lastRunAt === undefined) return true;
  const cadence = task.cadence as RecurringCadence | undefined;
  if (cadence && cadence.kind !== 'relative') {
    return task.lastRunAt < getCurrentSlotStart(nowMs, cadence);
  }
  return task.intervalMs > 0 && task.lastRunAt + task.intervalMs < nowMs;
}

function buildTaskStatus(
  tasks: ReadonlyArray<AdminScheduledTaskView | ScheduledTask>,
  taskId: string,
  nowMs: number,
): AdminJournalTaskStatus {
  const task = tasks.find(candidate => candidate.id === taskId);
  let health: AdminJournalRunHealth;
  if (!task) {
    health = 'unavailable';
  } else if (task.state === 'paused') {
    health = 'paused';
  } else if (task.state === 'active') {
    health = 'running';
  } else if (task.lastOutcome === 'failed') {
    health = 'failed';
  } else if (task.lastOutcome === 'denied') {
    health = 'denied';
  } else if (task.lastRunAt === undefined) {
    health = 'never_run';
  } else if (taskMissedCurrentSlot(task, nowMs)) {
    health = 'missed';
  } else {
    health = 'healthy';
  }

  return {
    taskId,
    health,
    state: task?.state ?? null,
    lastRunAt: isoOrNull(task?.lastRunAt),
    lastFinishedAt: isoOrNull(task?.lastFinishedAt),
    lastOutcome: task?.lastOutcome ?? null,
    lastErrorAt: isoOrNull(task?.lastErrorAt),
    lastDeniedReason: task?.lastDeniedReason ?? null,
    attentionRequired: health !== 'healthy' && health !== 'running',
  };
}

function buildReviewStatuses(
  scheduler: AdminSchedulerApi | null | undefined,
  nowMs: number,
): AdminJournalStatusData['tasks'] {
  const tasks = schedulerTasks(scheduler);
  return {
    daily: buildTaskStatus(tasks, 'reflection:daily-review', nowMs),
    weekly: buildTaskStatus(tasks, 'reflection:weekly-review', nowMs),
  };
}

function countReviewsNeedingAttention(tasks: AdminJournalStatusData['tasks']): number {
  return Number(tasks.daily.attentionRequired) + Number(tasks.weekly.attentionRequired);
}

/** The number in the menu. It is asked for constantly, so it opens no journal. */
export function countJournalsNeedingAttention(
  scheduler: AdminSchedulerApi | null | undefined,
  nowMs: number,
): number {
  return countReviewsNeedingAttention(buildReviewStatuses(scheduler, nowMs));
}

export async function buildAdminJournalStatus(
  options: BuildAdminJournalStatusOptions,
): Promise<AdminJournalStatusData> {
  const nowMs = (options.now ?? Date.now)();
  if (!Number.isFinite(nowMs)) throw new Error('Journal status timestamp must be finite');

  const activity = await options.reflectionMetacognitionJournal?.readActivity();
  const valuesEntries = options.valuesJournal?.list();
  const tasks = buildReviewStatuses(options.scheduler, nowMs);

  return {
    generatedAt: new Date(nowMs).toISOString(),
    streams: {
      values: valuesEntries
        ? {
            available: true,
            count: valuesEntries.length,
            latestAt: latestIso(valuesEntries.map(entry => entry.createdAt)),
          }
        : unavailableStream(),
      metacognition: activityStream(activity?.metacognition),
      daily: activityStream(activity?.daily),
      reflection: activityStream(activity?.reflection),
    },
    tasks,
    attentionCount: countReviewsNeedingAttention(tasks),
  };
}
