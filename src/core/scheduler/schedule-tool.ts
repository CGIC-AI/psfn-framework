import { Type, type Static } from '@sinclair/typebox';
import {
  assertViewerMayScheduleInto,
  canViewerSeeScheduledItem,
  canViewerSeeReflectionTemplate,
  canViewerSeeScheduledTask,
  partitionScheduledItemsForViewer,
} from './schedule-visibility.js';
import { createHash } from 'node:crypto';
import { CANONICAL_TOOL_SURFACE_DESCRIPTIONS } from '../agent/tool-surface/descriptions.js';
import type { AgentToolResult } from '../../boundary/pi-agent/index.js';
import type { SubstrateAgentTool } from '../../boundary/pi-agent/index.js';
import { withCapabilityRequirement, type CapabilityRequirement } from '../../system/capabilities/requirements.js';
import { tagToolWithReversibility } from '../../system/capabilities/safeguards.js';
import {
  CARE_REMINDER_CLASSIFICATIONS,
  CARE_REMINDER_KINDS,
  CARE_REMINDER_SCHEDULES,
  type CareReminder,
  type CareReminderClassification,
  type CareReminderKind,
  type CareReminderSchedule,
  type CareReminderStorePort,
} from '../intention/care-reminders.js';
import {
  PENDING_FOLLOW_UP_PRIORITIES,
  PENDING_FOLLOW_UP_TIMINGS,
  PENDING_FOLLOW_UP_WAKE_CONDITIONS,
  type PendingFollowUp,
  type PendingFollowUpPriority,
  type PendingFollowUpTiming,
  type PendingFollowUpWakeCondition,
} from '../intention/pending-follow-ups.js';
import type { PendingFollowUpStorePort } from '../intention/pending-follow-up-store-port.js';
import { createApprovedPrimaryChannelPolicy } from '../intention/proactive-outbound.js';
import type { LongHorizonFollowUpInput } from '../intention/runtime-wiring.js';
import {
  CHANNEL_TYPES,
  type ChannelType,
  type PostTurnActionCandidate,
} from '../../shared/contracts/runtime.js';
import { supportsScheduledContinuity } from '../../shared/contracts/channel-types.js';
import type { MessageSender } from '../../system/lifecycle/notifications.js';
import { textResult, textResultWithError } from '../tools/results.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import type { Scheduler } from './scheduler.js';
import {
  resolveConsolidatedReflectionTemplateId,
  type ReflectionPolicy,
  type ReflectionPolicyStore,
  type ReflectionDeliberationConfig,
  type ReflectionTemplate,
} from './reflection-policy.js';
import type { MemoryWriter } from '../../faculties/memory/writer.js';
import {
  registerScheduledPromptTask,
} from './scheduled-prompts.js';
import type { ScheduledPromptStorePort } from './scheduled-prompt-store-port.js';
import { boundContextSummary, MAX_CONTEXT_SUMMARY_CHARS } from '../intention/context-summary.js';
import type { SessionPrivacyLookup } from '../session/session-viewer-access.js';

const DEFAULT_LIST_LIMIT = 32;
const MAX_LIST_LIMIT = 200;
const MAX_SCHEDULED_TASKS = 50;
const MAX_DELAY_MINUTES = 10080;
const MAX_ABSOLUTE_SCHEDULE_MS = 366 * 24 * 60 * 60_000;
const ISO_DATETIME_WITH_TIMEZONE_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const DISCORD_SNOWFLAKE_PATTERN = /^[1-9]\d{16,19}$/;
const MAX_DISCORD_SNOWFLAKE = 18_446_744_073_709_551_615n;

const SCHEDULE_CONTINUITY_CHANNEL_TYPES = CHANNEL_TYPES.filter(supportsScheduledContinuity);

const SCHEDULE_TOOL_ACTIONS = [
  'list',
  'create_follow_up',
  'activate_follow_up',
  'create_reminder',
  'trigger_reminder',
  'list_templates',
  'update_template',
  'run_template',
  'schedule_prompt',
] as const;

type ScheduleToolAction =
  | 'list'
  | 'create_follow_up'
  | 'activate_follow_up'
  | 'create_reminder'
  | 'trigger_reminder'
  | 'list_templates'
  | 'update_template'
  | 'run_template'
  | 'schedule_prompt';

interface ScheduleTaskAgentLoop {
  handleMessage(message: {
    id: string;
    channelId: string;
    channelType: ChannelType;
    authorId: string;
    authorName: string;
    content: string;
    timestamp: Date;
  }): Promise<{ content: string }>;
  waitForIdle?(): Promise<void>;
}

interface ReflectionRunTemplateResult {
  templateId: string;
  templateName: string;
  reflection: string;
  queued?: boolean;
  deferredAction?: PostTurnActionCandidate;
}

interface ScheduleToolResultDetails {
  isError?: boolean;
  deferredAction?: PostTurnActionCandidate;
}

export interface ScheduleToolOptions {
  /** Stored privacy of the conversations that items belong to; without it they all count as private. */
  sessions: SessionPrivacyLookup | undefined;
  scheduler: Scheduler;
  agentLoop: ScheduleTaskAgentLoop;
  sender: MessageSender;
  reflectionPolicyStore: ReflectionPolicyStore;
  syncReflectionTasks: () => void;
  runTemplate: (
    templateId: string,
    options?: { deferIfBusy?: boolean },
  ) => Promise<ReflectionRunTemplateResult>;
  heartbeatChannelId?: string;
  memoryWriter?: Pick<MemoryWriter, 'write'>;
  pendingFollowUpStore?: Pick<
    PendingFollowUpStorePort,
    'enqueue' | 'list' | 'dequeue' | 'peek'
  > | null;
  intentionFollowUpHorizonMs?: number;
  routeLongHorizonFollowUp?: (input: LongHorizonFollowUpInput) => Promise<string>;
  careReminderStore?: Pick<
    CareReminderStorePort,
    'create' | 'list' | 'markTriggered' | 'getById'
  > | null;
  scheduledPromptStore?: Pick<
    ScheduledPromptStorePort,
    'create' | 'listPending' | 'markCompleted'
  > | null;
}

function formatMs(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${(ms / 3_600_000).toFixed(1)}h`;
  return `${(ms / 86_400_000).toFixed(1)}d`;
}

function scheduleToolFollowUpSourceId(input: {
  channelId: string;
  dueAt: string;
  content: string;
}): string {
  return `schedule-tool:${createHash('sha256')
    .update(input.channelId)
    .update('\0')
    .update(input.dueAt)
    .update('\0')
    .update(input.content)
    .digest('hex')}`;
}

function formatDeliberation(config?: ReflectionDeliberationConfig): string {
  if (!config) return 'default';
  const parts: string[] = [];
  if (config.maxRounds !== undefined) parts.push(`rounds=${config.maxRounds}`);
  if (config.maxTotalTokens !== undefined) parts.push(`tokens=${config.maxTotalTokens}`);
  if (config.maxWallTimeMs !== undefined) parts.push(`wall=${config.maxWallTimeMs}ms`);
  if (config.voices !== undefined && config.voices.length > 0) {
    parts.push(`voices=${config.voices.join('+')}`);
  }
  return parts.length > 0 ? parts.join(', ') : 'default';
}

function cloneDeliberation(config: ReflectionDeliberationConfig | undefined): ReflectionDeliberationConfig | undefined {
  if (!config) return undefined;
  return {
    ...(config.maxRounds !== undefined ? { maxRounds: config.maxRounds } : {}),
    ...(config.maxTotalTokens !== undefined ? { maxTotalTokens: config.maxTotalTokens } : {}),
    ...(config.maxWallTimeMs !== undefined ? { maxWallTimeMs: config.maxWallTimeMs } : {}),
    ...(config.voices !== undefined ? { voices: [...config.voices] } : {}),
    ...(config.inputUsdPerMillionTokens !== undefined
      ? { inputUsdPerMillionTokens: config.inputUsdPerMillionTokens }
      : {}),
    ...(config.outputUsdPerMillionTokens !== undefined
      ? { outputUsdPerMillionTokens: config.outputUsdPerMillionTokens }
      : {}),
  };
}

function cloneTemplate(template: ReflectionTemplate): ReflectionTemplate {
  return {
    ...template,
    ...(template.cadence !== undefined ? { cadence: { ...template.cadence } } : {}),
    ...(template.deliberation !== undefined
      ? { deliberation: cloneDeliberation(template.deliberation) }
      : {}),
  };
}

function clonePolicy(policy: ReflectionPolicy): ReflectionPolicy {
  return {
    ...policy,
    templates: policy.templates.map(template => cloneTemplate(template)),
  };
}

function normalizeAction(value: unknown): ScheduleToolAction {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`action is required. Supported actions: ${SCHEDULE_TOOL_ACTIONS.join(', ')}`);
  }
  const normalized = value.trim();
  switch (normalized) {
    case 'list':
    case 'create_follow_up':
    case 'activate_follow_up':
    case 'create_reminder':
    case 'trigger_reminder':
    case 'list_templates':
    case 'update_template':
    case 'run_template':
    case 'schedule_prompt':
      return normalized;
  }
  throw new Error(`action must be one of: ${SCHEDULE_TOOL_ACTIONS.join(', ')}`);
}

function normalizeNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  return trimmed;
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function normalizeIsoTimestamp(value: unknown, fieldName: string): string {
  const normalized = normalizeNonEmptyString(value, fieldName);
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${fieldName} must be a valid ISO timestamp`);
  }
  return new Date(parsed).toISOString();
}

function normalizeOptionalIsoTimestamp(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  return normalizeIsoTimestamp(value, fieldName);
}

function resolveScheduledPromptRunAt(
  params: { delay_minutes?: number; run_at?: string },
  nowMs: number,
): { runAt: number; description: string } {
  const hasDelay = params.delay_minutes !== undefined;
  const hasRunAt = params.run_at !== undefined;
  if (hasDelay === hasRunAt) {
    throw new Error('schedule_prompt requires exactly one of delay_minutes or run_at');
  }

  if (hasDelay) {
    const delayMinutes = params.delay_minutes;
    if (
      typeof delayMinutes !== 'number'
      || !Number.isFinite(delayMinutes)
      || delayMinutes < 1
      || delayMinutes > MAX_DELAY_MINUTES
    ) {
      throw new Error(`delay_minutes must be between 1 and ${MAX_DELAY_MINUTES} (7 days)`);
    }
    return {
      runAt: nowMs + delayMinutes * 60_000,
      description: `in ${delayMinutes}m`,
    };
  }

  const runAtInput = normalizeNonEmptyString(params.run_at, 'run_at');
  if (!ISO_DATETIME_WITH_TIMEZONE_PATTERN.test(runAtInput)) {
    throw new Error('run_at must be an ISO-8601 datetime with explicit timezone (Z or +/-HH:MM)');
  }
  const runAt = Date.parse(runAtInput);
  if (!Number.isFinite(runAt)) {
    throw new Error('run_at must be a valid ISO-8601 datetime');
  }
  if (runAt <= nowMs) {
    throw new Error('run_at must be in the future');
  }
  if (runAt - nowMs > MAX_ABSOLUTE_SCHEDULE_MS) {
    throw new Error('run_at must be no more than 366 days in the future');
  }
  return {
    runAt,
    description: `at ${new Date(runAt).toISOString()}`,
  };
}

function normalizeChannelType(value: unknown, fieldName: string): ChannelType {
  if (
    typeof value !== 'string'
    || !SCHEDULE_CONTINUITY_CHANNEL_TYPES.some(channelType => channelType === value)
  ) {
    throw new Error(`${fieldName} must be a supported channel type`);
  }
  return value as ChannelType;
}

function normalizeFollowUpChannelId(value: unknown, channelType: ChannelType): string {
  const channelId = normalizeNonEmptyString(value, 'channel_id');
  if (
    channelType === 'discord'
    && (
      !DISCORD_SNOWFLAKE_PATTERN.test(channelId)
      || BigInt(channelId) > MAX_DISCORD_SNOWFLAKE
    )
  ) {
    throw new Error('channel_id must be a Discord snowflake string (17-20 decimal digits)');
  }
  return channelId;
}

function normalizeListLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_LIST_LIMIT;
  }
  const normalized = Math.floor(value);
  if (normalized < 1) return 1;
  return Math.min(normalized, MAX_LIST_LIMIT);
}

function normalizePriority(value: unknown): PendingFollowUpPriority {
  if (value === undefined) return 'medium';
  if (typeof value === 'string' && PENDING_FOLLOW_UP_PRIORITIES.includes(value as PendingFollowUpPriority)) {
    return value as PendingFollowUpPriority;
  }
  throw new Error(`priority must be one of: ${PENDING_FOLLOW_UP_PRIORITIES.join(', ')}`);
}

function normalizeTiming(value: unknown, dueAt: string | undefined): PendingFollowUpTiming {
  if (value === undefined) {
    return dueAt ? 'scheduled' : 'soon';
  }
  if (typeof value === 'string' && PENDING_FOLLOW_UP_TIMINGS.includes(value as PendingFollowUpTiming)) {
    return value as PendingFollowUpTiming;
  }
  throw new Error(`timing must be one of: ${PENDING_FOLLOW_UP_TIMINGS.join(', ')}`);
}

function normalizeWakeConditions(value: unknown): PendingFollowUpWakeCondition[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`wake_conditions must be an array when provided`);
  }
  const normalized = [...new Set(
    value.filter((condition): condition is PendingFollowUpWakeCondition => (
      typeof condition === 'string'
      && PENDING_FOLLOW_UP_WAKE_CONDITIONS.includes(condition as PendingFollowUpWakeCondition)
    )),
  )];
  if (normalized.length === 0) {
    return undefined;
  }
  return normalized;
}

function normalizeReminderKind(value: unknown): CareReminderKind {
  if (value === undefined) return 'self_reminder';
  if (typeof value === 'string' && CARE_REMINDER_KINDS.includes(value as CareReminderKind)) {
    return value as CareReminderKind;
  }
  throw new Error(`kind must be one of: ${CARE_REMINDER_KINDS.join(', ')}`);
}

function normalizeReminderClassification(value: unknown): CareReminderClassification {
  if (value === undefined) return 'self_note';
  if (typeof value === 'string' && CARE_REMINDER_CLASSIFICATIONS.includes(value as CareReminderClassification)) {
    return value as CareReminderClassification;
  }
  throw new Error(`classification must be one of: ${CARE_REMINDER_CLASSIFICATIONS.join(', ')}`);
}

function normalizeReminderSchedule(value: unknown): CareReminderSchedule {
  if (value === undefined) return 'one_time';
  if (typeof value === 'string' && CARE_REMINDER_SCHEDULES.includes(value as CareReminderSchedule)) {
    return value as CareReminderSchedule;
  }
  throw new Error(`reminder_schedule must be one of: ${CARE_REMINDER_SCHEDULES.join(', ')}`);
}

function mapPlannedTask(task: ReturnType<Scheduler['listTasks']>[number]) {
  const runAt = typeof task.runAt === 'number' && Number.isFinite(task.runAt)
    ? new Date(task.runAt).toISOString()
    : null;
  return {
    id: task.id,
    name: task.name,
    type: task.type,
    state: task.state,
    runAt,
    intervalMs: task.intervalMs,
  };
}

function buildCareReminderCheckpointSummary(reminder: CareReminder): string {
  return `${reminder.title} (${reminder.classification}) due ${reminder.dueAt}`;
}

function buildCareReminderWakeReturnSummary(reminder: CareReminder): string {
  return `Return to ${reminder.channelType}:${reminder.channelId} for ${reminder.kind} reminder "${reminder.title}".`;
}

function buildPendingFollowUpCheckpointSummary(followUp: PendingFollowUp): string {
  const due = followUp.dueAt ? ` due ${followUp.dueAt}` : '';
  return `${followUp.priority} ${followUp.timing} follow-up${due}: ${followUp.content}`;
}

function buildPendingFollowUpWakeReturnSummary(followUp: PendingFollowUp): string {
  return `Resume in ${followUp.channelType}:${followUp.channelId} and surface follow-up "${followUp.content}".`;
}

function mapReminder(reminder: CareReminder) {
  return {
    id: reminder.id,
    title: reminder.title,
    content: reminder.content,
    kind: reminder.kind,
    classification: reminder.classification,
    schedule: reminder.schedule,
    status: reminder.status,
    dueAt: reminder.dueAt,
    contactId: reminder.contactId ?? null,
    provenanceSource: reminder.provenanceSource,
    provenanceReason: reminder.provenanceReason,
    checkpointSummary: buildCareReminderCheckpointSummary(reminder),
    wakeReturnSummary: buildCareReminderWakeReturnSummary(reminder),
    activationCount: reminder.activationCount,
  };
}

function mapFollowUp(followUp: PendingFollowUp) {
  return {
    id: followUp.id,
    content: followUp.content,
    priority: followUp.priority,
    timing: followUp.timing,
    createdAt: followUp.createdAt,
    dueAt: followUp.dueAt ?? null,
    channelId: followUp.channelId,
    channelType: followUp.channelType,
    contactId: followUp.contactId ?? null,
    sourceMessageId: followUp.sourceMessageId ?? null,
    contextSummary: followUp.contextSummary ?? null,
    checkpointSummary: buildPendingFollowUpCheckpointSummary(followUp),
    wakeReturnSummary: buildPendingFollowUpWakeReturnSummary(followUp),
    wakeConditions: followUp.wakeConditions ?? [],
    activatedAt: followUp.activatedAt ?? null,
    activationReason: followUp.activationReason ?? null,
  };
}

function resolveScheduleRequirement(params: Record<string, unknown>): CapabilityRequirement {
  const action = typeof params.action === 'string' ? params.action.trim() : 'list';
  switch (action) {
    case '':
    case 'list':
    case 'list_templates':
      return 'identity.read';
    case 'create_follow_up':
    case 'activate_follow_up':
    case 'create_reminder':
    case 'trigger_reminder':
    case 'update_template':
    case 'run_template':
    case 'schedule_prompt':
      return 'identity.write.runtime';
    default:
      return ['identity.read', 'identity.write.runtime'];
  }
}

export function createScheduleTool(options: ScheduleToolOptions): SubstrateAgentTool<ScheduleToolResultDetails> {
  const tool = {
    name: 'schedule',
    label: 'schedule',
    description: CANONICAL_TOOL_SURFACE_DESCRIPTIONS.schedule,
    parameters: Type.Object({
      action: Type.Union(
        SCHEDULE_TOOL_ACTIONS.map(action => Type.Literal(action)),
        { description: 'Required schedule action.' },
      ),
      limit: Type.Optional(Type.Integer({
        minimum: 1,
        maximum: MAX_LIST_LIMIT,
        description: 'Maximum number of reminders/follow-ups to return for action=list.',
      })),
      contact_id: Type.Optional(Type.String({ minLength: 1, description: 'Optional contact scope for continuity items.' })),
      include_activated: Type.Optional(Type.Boolean({ description: 'Include already activated follow-ups in action=list.' })),
      include_completed: Type.Optional(Type.Boolean({ description: 'Include completed reminders in action=list.' })),
      include_dismissed: Type.Optional(Type.Boolean({ description: 'Include dismissed reminders in action=list.' })),
      content: Type.Optional(Type.String({ minLength: 1, description: 'Follow-up or reminder content.' })),
      priority: Type.Optional(Type.Union(
        PENDING_FOLLOW_UP_PRIORITIES.map(priority => Type.Literal(priority)),
        { description: 'Follow-up priority. Defaults to medium.' },
      )),
      timing: Type.Optional(Type.Union(
        PENDING_FOLLOW_UP_TIMINGS.map(timing => Type.Literal(timing)),
        { description: 'Follow-up timing. Defaults to scheduled when due_at is set, otherwise soon.' },
      )),
      channel_id: Type.Optional(Type.String({
        minLength: 1,
        description: 'Destination channel id for reminder/follow-up continuity. For a Discord follow-up, pass the raw channel snowflake as a quoted string.',
      })),
      channel_type: Type.Optional(Type.Unsafe<ChannelType>({
        type: 'string',
        enum: [...SCHEDULE_CONTINUITY_CHANNEL_TYPES],
        description: 'Canonical destination channel type for reminder/follow-up continuity. Discord DMs and guild channels use discord, not discord_text.',
      })),
      due_at: Type.Optional(Type.String({ minLength: 1, description: 'ISO timestamp for reminder/follow-up activation.' })),
      source_message_id: Type.Optional(Type.String({ minLength: 1, description: 'Optional source message id for provenance-safe continuity.' })),
      context_summary: Type.Optional(Type.String({
        minLength: 1,
        description: `Optional preserved situation summary for follow-ups (up to ${MAX_CONTEXT_SUMMARY_CHARS} characters; longer text is truncated).`,
      })),
      wake_conditions: Type.Optional(Type.Array(
        Type.Union(PENDING_FOLLOW_UP_WAKE_CONDITIONS.map(condition => Type.Literal(condition))),
        { description: 'Optional follow-up wake conditions.' },
      )),
      follow_up_id: Type.Optional(Type.String({ minLength: 1, description: 'Pending follow-up id for action=activate_follow_up.' })),
      activation_reason: Type.Optional(Type.String({ minLength: 1, description: 'Optional activation reason for action=activate_follow_up.' })),
      title: Type.Optional(Type.String({ minLength: 1, description: 'Reminder title for action=create_reminder.' })),
      kind: Type.Optional(Type.Union(
        CARE_REMINDER_KINDS.map(kind => Type.Literal(kind)),
        { description: 'Reminder kind. Defaults to self_reminder.' },
      )),
      classification: Type.Optional(Type.Union(
        CARE_REMINDER_CLASSIFICATIONS.map(classification => Type.Literal(classification)),
        { description: 'Reminder classification. Defaults to self_note.' },
      )),
      reminder_schedule: Type.Optional(Type.Union(
        CARE_REMINDER_SCHEDULES.map(schedule => Type.Literal(schedule)),
        { description: 'Reminder cadence. Defaults to one_time.' },
      )),
      reason: Type.Optional(Type.String({ minLength: 1, description: 'Optional provenance or policy update reason.' })),
      reminder_id: Type.Optional(Type.String({ minLength: 1, description: 'Reminder id for action=trigger_reminder.' })),
      template_id: Type.Optional(Type.String({ minLength: 1, description: 'Heartbeat template id for template actions.' })),
      defer_if_busy: Type.Optional(Type.Boolean({ description: 'Whether manual template runs should defer while busy. Defaults to true.' })),
      name: Type.Optional(Type.String({ minLength: 1, description: 'Scheduled prompt name for action=schedule_prompt.' })),
      prompt: Type.Optional(Type.String({ minLength: 1, description: 'Scheduled prompt body.' })),
      delay_minutes: Type.Optional(Type.Number({ minimum: 1, maximum: 10080, description: 'Delay before a scheduled prompt fires.' })),
      run_at: Type.Optional(Type.String({
        minLength: 1,
        description: 'Absolute ISO-8601 datetime with explicit timezone for action=schedule_prompt.',
      })),
      id: Type.Optional(Type.String({ minLength: 1, description: 'Template id when action=update_template adds a new template.' })),
      interval_ms: Type.Optional(Type.Number({ description: 'Template interval in ms for action=update_template.' })),
      enabled: Type.Optional(Type.Boolean({ description: 'Template enabled state for action=update_template.' })),
      internal_state_input: Type.Optional(Type.Boolean({ description: 'Template internal-state prompt toggle for action=update_template.' })),
      mode: Type.Optional(Type.Union([
        Type.Literal('standard'),
        Type.Literal('deliberation'),
      ], { description: 'Template execution mode for action=update_template.' })),
      deliberation: Type.Optional(Type.Object({
        maxRounds: Type.Optional(Type.Number()),
        maxTotalTokens: Type.Optional(Type.Number()),
        maxWallTimeMs: Type.Optional(Type.Number()),
        voices: Type.Optional(Type.Array(
          Type.Union([Type.Literal('reasoning'), Type.Literal('background')]),
        )),
        inputUsdPerMillionTokens: Type.Optional(Type.Number()),
        outputUsdPerMillionTokens: Type.Optional(Type.Number()),
      })),
    }),
  };
  type ScheduleToolParams = Static<typeof tool.parameters>;

  const executableTool: SubstrateAgentTool<ScheduleToolResultDetails> = {
    ...tool,
    execute: async (
      _toolCallId: string,
      params: Partial<ScheduleToolParams> = {},
      _signal?: AbortSignal,
    ): Promise<AgentToolResult<ScheduleToolResultDetails>> => {
      let action: ScheduleToolAction;
      try {
        action = normalizeAction(params.action);
      } catch (error) {
        return textResultWithError(`schedule failed: ${toErrorMessage(error)}`, true);
      }

      try {
        switch (action) {
          case 'list': {
            const limit = normalizeListLimit(params.limit);
            const contactId = normalizeOptionalString(params.contact_id);
            // Only items owned by conversations this one may read (o5wf5).
            const reminderPartition = partitionScheduledItemsForViewer(options.sessions, options.careReminderStore
              ? options.careReminderStore.list({
                ...(contactId ? { contactId } : {}),
                includeCompleted: params.include_completed === true,
                includeDismissed: params.include_dismissed === true,
                limit,
              })
              : []);
            const followUpPartition = partitionScheduledItemsForViewer(options.sessions, options.pendingFollowUpStore
              ? await options.pendingFollowUpStore.list({
                ...(contactId ? { contactId } : {}),
                includeActivated: params.include_activated === true,
                limit,
              })
              : []);
            const reminders = reminderPartition.visible.map(mapReminder);
            const followUps = followUpPartition.visible.map(mapFollowUp);
            const allPlannedTasks = options.scheduler.listTasks().filter(task => task.id.startsWith('planned:'));
            const plannedTasks = allPlannedTasks.filter(canViewerSeeScheduledTask).map(mapPlannedTask);
            const reflectionPolicy = options.reflectionPolicyStore.load();
            const templates = reflectionPolicy.templates
              .filter(template => canViewerSeeReflectionTemplate(template.id))
              .map(template => ({
                id: template.id,
                name: template.name,
                enabled: template.enabled,
                intervalMs: template.intervalMs,
                internalStateInput: template.internalStateInput ?? false,
                mode: template.mode ?? 'standard',
              }));
            const withheld = reminderPartition.withheldCount + followUpPartition.withheldCount
              + allPlannedTasks.length - plannedTasks.length
              + reflectionPolicy.templates.length - templates.length;

            return textResult(JSON.stringify({
              action: 'list',
              counts: {
                reminders: reminders.length,
                followUps: followUps.length,
                plannedTasks: plannedTasks.length,
                templates: templates.length,
              },
              ...(withheld > 0
                ? {
                  withheldByVisibility: withheld,
                  withheldNote: 'Some reminders, follow-ups, planned prompts or reflection templates may belong to other conversations and are not shown here.',
                }
                : {}),
              reflectionPolicy: {
                version: reflectionPolicy.version,
                updatedAt: reflectionPolicy.updatedAt,
                updatedBy: reflectionPolicy.updatedBy,
              },
              reminders,
              followUps,
              plannedTasks,
              templates,
            }, null, 2));
          }

          case 'create_follow_up': {
            if (!options.pendingFollowUpStore) {
              throw new Error('Pending follow-up store is unavailable');
            }
            const dueAt = normalizeOptionalIsoTimestamp(params.due_at, 'due_at');
            const channelType = normalizeChannelType(params.channel_type, 'channel_type');
            const channelId = normalizeFollowUpChannelId(params.channel_id, channelType);
            assertViewerMayScheduleInto(options.sessions, channelId);
            const content = normalizeNonEmptyString(params.content, 'content');
            const contactId = normalizeOptionalString(params.contact_id);
            const sourceMessageId = normalizeOptionalString(params.source_message_id);
            const contextSummary = boundContextSummary(params.context_summary);
            if (
              dueAt
              && options.intentionFollowUpHorizonMs !== undefined
              && Date.parse(dueAt) > Date.now() + options.intentionFollowUpHorizonMs
            ) {
              if (!options.routeLongHorizonFollowUp) {
                throw new Error('Long-horizon follow-up scheduler is unavailable');
              }
              const scheduledPromptId = await options.routeLongHorizonFollowUp({
                content,
                reason: 'schedule tool follow-up crossed the active intention horizon',
                dueAt,
                channelId,
                channelType,
                authorId: 'system:intention',
                authorName: 'Whisper',
                ...(contactId ? { contactId } : {}),
                sourceMessageId: sourceMessageId ?? scheduleToolFollowUpSourceId({
                  channelId,
                  dueAt,
                  content,
                }),
                ...(contextSummary ? { contextSummary } : {}),
              });
              return textResult(JSON.stringify({
                action: 'create_follow_up',
                disposition: 'scheduled_prompt',
                scheduledPromptId,
              }, null, 2));
            }
            const created = await options.pendingFollowUpStore.enqueue({
              content,
              priority: normalizePriority(params.priority),
              timing: normalizeTiming(params.timing, dueAt),
              channelId,
              channelType,
              authorId: 'system:intention',
              authorName: 'Whisper',
              ...(dueAt ? { dueAt } : {}),
              ...(contactId ? { contactId } : {}),
              ...(sourceMessageId ? { sourceMessageId } : {}),
              ...(contextSummary ? { contextSummary } : {}),
              ...(normalizeWakeConditions(params.wake_conditions)
                ? { wakeConditions: normalizeWakeConditions(params.wake_conditions) }
                : {}),
            });
            if (!created) {
              return textResultWithError(
                'Pending follow-up was not created because the channel backlog cap is full.',
                true,
              );
            }
            return textResult(JSON.stringify({
              action: 'create_follow_up',
              followUp: mapFollowUp(created),
            }, null, 2));
          }

          case 'activate_follow_up': {
            if (!options.pendingFollowUpStore) {
              throw new Error('Pending follow-up store is unavailable');
            }
            const followUpId = normalizeNonEmptyString(params.follow_up_id, 'follow_up_id');
            const existing = await options.pendingFollowUpStore.peek(followUpId);
            if (!existing || !canViewerSeeScheduledItem(options.sessions, existing)) {
              return textResultWithError(`No pending follow-up found for id: ${followUpId}`, true);
            }
            const activationReason = normalizeOptionalString(params.activation_reason);
            const activated = await options.pendingFollowUpStore.dequeue(
              followUpId,
              activationReason ? { activationReason } : {},
            );
            if (!activated) {
              return textResultWithError(
                `No pending follow-up found for id: ${followUpId}`,
                true,
              );
            }
            return textResult(JSON.stringify({
              action: 'activate_follow_up',
              followUp: mapFollowUp(activated),
            }, null, 2));
          }

          case 'create_reminder': {
            if (!options.careReminderStore) {
              throw new Error('Care reminder store is unavailable');
            }
            const reminderFields = {
              kind: normalizeReminderKind(params.kind),
              classification: normalizeReminderClassification(params.classification),
              title: normalizeNonEmptyString(params.title, 'title'),
              content: normalizeNonEmptyString(params.content, 'content'),
              schedule: normalizeReminderSchedule(params.reminder_schedule),
              dueAt: normalizeIsoTimestamp(params.due_at, 'due_at'),
              channelId: normalizeNonEmptyString(params.channel_id, 'channel_id'),
              channelType: normalizeChannelType(params.channel_type, 'channel_type'),
            };
            assertViewerMayScheduleInto(options.sessions, reminderFields.channelId);
            const created = options.careReminderStore.create({
              ...reminderFields,
              authorId: 'system:intention',
              authorName: 'Whisper',
              provenanceSource: 'companion_appraisal',
              provenanceReason: normalizeOptionalString(params.reason)
                ?? 'Created via schedule tool action=create_reminder.',
              ...(normalizeOptionalString(params.contact_id) ? { contactId: normalizeOptionalString(params.contact_id) } : {}),
              ...(normalizeOptionalString(params.source_message_id)
                ? { sourceMessageId: normalizeOptionalString(params.source_message_id) }
                : {}),
            });
            return textResult(JSON.stringify({
              action: 'create_reminder',
              reminder: mapReminder(created),
            }, null, 2));
          }

          case 'trigger_reminder': {
            if (!options.careReminderStore) {
              throw new Error('Care reminder store is unavailable');
            }
            const reminderId = normalizeNonEmptyString(params.reminder_id, 'reminder_id');
            const reminder = options.careReminderStore.getById(reminderId);
            if (!reminder || !canViewerSeeScheduledItem(options.sessions, reminder)) {
              return textResultWithError(`No active reminder found for id: ${reminderId}`, true);
            }
            const triggered = options.careReminderStore.markTriggered(reminderId);
            if (!triggered) {
              return textResultWithError(`No active reminder found for id: ${reminderId}`, true);
            }
            return textResult(JSON.stringify({
              action: 'trigger_reminder',
              reminder: mapReminder(triggered),
            }, null, 2));
          }

          case 'list_templates': {
            const policy = options.reflectionPolicyStore.load();
            const templates = policy.templates.filter(template => canViewerSeeReflectionTemplate(template.id));
            const withheld = policy.templates.length - templates.length;
            const lines = [
              `Reflection Schedule Policy (v${policy.version}, updated ${policy.updatedAt} by ${policy.updatedBy})`,
              `Templates: ${templates.length}`,
              ...(withheld > 0
                ? [`Withheld: ${withheld} (reflection templates are shown only in the Partner's private conversation)`]
                : []),
              '',
            ];

            for (const template of templates) {
              lines.push(`[${template.enabled ? 'ON' : 'OFF'}] ${template.id} - "${template.name}"`);
              lines.push(`  Interval: ${formatMs(template.intervalMs)}`);
              lines.push(`  Mode: ${template.mode ?? 'standard'}`);
              if (template.mode === 'deliberation') {
                lines.push(`  Deliberation: ${formatDeliberation(template.deliberation)}`);
              }
              lines.push(
                `  Prompt: ${template.prompt.slice(0, 120)}${template.prompt.length > 120 ? '...' : ''}`,
              );
              lines.push('');
            }

            return textResult(lines.join('\n'));
          }

          case 'update_template': {
            const policy = options.reflectionPolicyStore.load();
            const policyBefore = clonePolicy(policy);

            if (params.id) {
              const id = normalizeNonEmptyString(params.id, 'id');
              const name = normalizeNonEmptyString(params.name, 'name');
              const prompt = normalizeNonEmptyString(params.prompt, 'prompt');
              if (params.interval_ms === undefined) {
                return textResultWithError('interval_ms is required when adding a reflection template', true);
              }
              if (policy.templates.length >= options.reflectionPolicyStore.maxTemplates) {
                return textResultWithError(`Max ${options.reflectionPolicyStore.maxTemplates} templates allowed`, true);
              }
              if (policy.templates.some(template => template.id === id)) {
                return textResultWithError(`Template "${id}" already exists`, true);
              }

              const newTemplate: ReflectionTemplate = {
                id,
                name,
                prompt,
                intervalMs: params.interval_ms,
                enabled: params.enabled ?? true,
                ...(params.internal_state_input !== undefined
                  ? { internalStateInput: params.internal_state_input }
                  : {}),
                mode: params.mode ?? 'standard',
                ...(params.deliberation ? { deliberation: cloneDeliberation(params.deliberation) } : {}),
              };
              const errors = options.reflectionPolicyStore.validateNew(newTemplate);
              if (errors.length > 0) {
                return textResultWithError(
                  'Validation errors:\n' + errors.map(error => `  ${error.field}: ${error.message}`).join('\n'),
                  true,
                );
              }

              policy.templates.push(newTemplate);
              policy.version++;
              policy.updatedAt = new Date().toISOString();
              policy.updatedBy = 'agent';
              options.reflectionPolicyStore.save(policy);
              try {
                options.syncReflectionTasks();
              } catch (error) {
                options.reflectionPolicyStore.save(policyBefore);
                throw error;
              }

              return textResult(`Added reflection template "${id}" (${formatMs(params.interval_ms)} interval)`);
            }

            const requestedTemplateId = normalizeNonEmptyString(params.template_id, 'template_id');
            const templateId = resolveConsolidatedReflectionTemplateId(requestedTemplateId);
            const template = policy.templates.find(candidate => candidate.id === templateId);
            if (!template) {
              return textResultWithError(`Template "${requestedTemplateId}" not found`, true);
            }

            const updates: Record<string, unknown> = {};
            if (params.name !== undefined) updates.name = params.name;
            if (params.prompt !== undefined) updates.prompt = params.prompt;
            if (params.interval_ms !== undefined) updates.intervalMs = params.interval_ms;
            if (params.internal_state_input !== undefined) updates.internalStateInput = params.internal_state_input;
            if (params.mode !== undefined) updates.mode = params.mode;
            if (params.deliberation !== undefined) updates.deliberation = params.deliberation;
            if (Object.keys(updates).length > 0) {
              const errors = options.reflectionPolicyStore.validateUpdate(updates);
              if (errors.length > 0) {
                return textResultWithError(
                  'Validation errors:\n' + errors.map(error => `  ${error.field}: ${error.message}`).join('\n'),
                  true,
                );
              }
            }

            if (params.name !== undefined) template.name = params.name;
            if (params.prompt !== undefined) template.prompt = params.prompt;
            if (params.interval_ms !== undefined) template.intervalMs = params.interval_ms;
            if (params.enabled !== undefined) template.enabled = params.enabled;
            if (params.internal_state_input !== undefined) template.internalStateInput = params.internal_state_input;
            if (params.mode !== undefined) template.mode = params.mode;
            if (params.deliberation !== undefined) template.deliberation = cloneDeliberation(params.deliberation);

            policy.version++;
            policy.updatedAt = new Date().toISOString();
            policy.updatedBy = 'agent';
            options.reflectionPolicyStore.save(policy);
            try {
              options.syncReflectionTasks();
            } catch (error) {
              options.reflectionPolicyStore.save(policyBefore);
              throw error;
            }

            return textResult(
              `Updated reflection template "${template.id}" - `
              + `${template.enabled ? 'enabled' : 'disabled'}, `
              + `${formatMs(template.intervalMs)} interval, mode=${template.mode ?? 'standard'}`,
            );
          }

          case 'run_template': {
            const requestedTemplateId = normalizeNonEmptyString(params.template_id, 'template_id');
            const templateId = resolveConsolidatedReflectionTemplateId(requestedTemplateId);
            const policy = options.reflectionPolicyStore.load();
            if (!policy.templates.some(template => template.id === templateId)) {
              return textResultWithError(`Template "${requestedTemplateId}" not found`, true);
            }

            const result = await options.runTemplate(requestedTemplateId, {
              deferIfBusy: params.defer_if_busy ?? true,
            });
            const isVisible = canViewerSeeReflectionTemplate(result.templateId);
            const ranTemplate = isVisible ? `"${result.templateName}" (${result.templateId})` : `"${result.templateId}"`;
            if (result.queued) {
              const queueDetail = result.deferredAction ? 'for post-turn execution.' : 'on the deferred reflection queue.';
              return {
                content: [{
                  type: 'text',
                  text: `Queued manual reflection run ${ranTemplate} ${queueDetail}`,
                }],
                details: {
                  ...(result.deferredAction ? { deferredAction: result.deferredAction } : {}),
                },
              };
            }

            if (!isVisible) {
              return textResult(
                `Triggered reflection template ${ranTemplate}. `
                + 'What it wrote is shown only in the Partner\'s private conversation.',
              );
            }
            const reflection = result.reflection.trim();
            return textResult(
              `Triggered reflection template ${ranTemplate}.\n\n`
              + (reflection || '[empty reflection output]'),
            );
          }

          case 'schedule_prompt': {
            if (!options.scheduledPromptStore) {
              return textResultWithError(
                'scheduled prompt store is unavailable; cannot create restart-surviving scheduled prompts',
                true,
              );
            }

            const name = normalizeNonEmptyString(params.name, 'name');
            const prompt = normalizeNonEmptyString(params.prompt, 'prompt');
            const nowMs = Date.now();
            const scheduled = resolveScheduledPromptRunAt(params, nowMs);
            if (prompt.length < 10) {
              return textResultWithError('prompt must be at least 10 characters', true);
            }

            const allTasks = options.scheduler.listTasks();
            if (allTasks.length >= MAX_SCHEDULED_TASKS) {
              return textResultWithError(`Max ${MAX_SCHEDULED_TASKS} total tasks allowed`, true);
            }

            const taskId = `planned:${nowMs}-${Math.random().toString(36).slice(2, 8)}`;
            const runAtIso = new Date(scheduled.runAt).toISOString();
            const record = await options.scheduledPromptStore.create({
              id: taskId,
              name,
              prompt,
              runAt: runAtIso,
              createdAt: new Date(nowMs).toISOString(),
              source: 'schedule_tool',
              channelId: `internal:planned:${taskId}`,
              channelType: 'terminal',
              authorId: 'scheduler',
              authorName: name,
              ...(options.heartbeatChannelId ? { deliveryChannelId: options.heartbeatChannelId } : {}),
            });
            registerScheduledPromptTask({
              scheduler: options.scheduler,
              agentLoop: options.agentLoop,
              sender: options.sender,
              scheduledPromptStore: options.scheduledPromptStore,
              record,
              rehydrated: false,
              isApprovedPrimaryChannel: createApprovedPrimaryChannelPolicy(options.heartbeatChannelId),
            });

            return textResult(`Scheduled "${name}" to fire at ${runAtIso} (${scheduled.description})`);
          }
        }
      } catch (error) {
        return textResultWithError(`schedule failed for action=${action}: ${toErrorMessage(error)}`, true);
      }
    },
  };

  return tagToolWithReversibility(
    withCapabilityRequirement(executableTool, resolveScheduleRequirement),
    'irreversible',
  );
}
