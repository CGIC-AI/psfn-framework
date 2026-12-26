import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { scanJsonlFileBackward } from '../../../persistence/jsonl-segments.js';
import {
  appendJsonLine,
  resolveJsonLinesReadLimits,
  type JsonLinesReadLimitSettings,
  type JsonLinesReadLimits,
} from '../../../persistence/jsonl.js';
import type { EventBus } from '../../../shared/event-bus.js';
import { assertNoUnknownKeys } from '../../../shared/utils/types.js';
import type {
  HumanAttentionPressureDecision,
  HumanAttentionPressureEvent,
  HumanAttentionPressureStore,
} from './human-attention-pressure.js';

export interface HumanAttentionPressureLedgerEntry {
  schemaVersion: 1;
  recordType: 'human_attention_pressure_event';
  eventId: string;
  recordedAtMs: number;
  event: HumanAttentionPressureEvent;
}

export interface HumanAttentionPressureLedgerBreakdown {
  key: string;
  eventCount: number;
}

export interface HumanAttentionPressureLedgerData {
  aggregates: {
    eventCount: number;
    boundaryAlertCount: number;
    byDecision: HumanAttentionPressureLedgerBreakdown[];
    byContact: HumanAttentionPressureLedgerBreakdown[];
    byChannel: HumanAttentionPressureLedgerBreakdown[];
  };
  events: HumanAttentionPressureLedgerEntry[];
}

const HUMAN_ATTENTION_EVENT_KEYS = [
  'schemaVersion',
  'timestampMs',
  'localCompanionId',
  'contactId',
  'channelId',
  'trustLevel',
  'relationshipType',
  'channelContext',
  'weight',
  'pressureInWindow',
  'threshold',
  'decision',
  'reason',
  'suppressTurn',
  'sourceMessageId',
  'turnId',
  'cooldownUntilMs',
] as const;

const HUMAN_ATTENTION_ENTRY_KEYS = [
  'schemaVersion',
  'recordType',
  'eventId',
  'recordedAtMs',
  'event',
] as const;

function cloneEvent(event: HumanAttentionPressureEvent): HumanAttentionPressureEvent {
  return {
    schemaVersion: 1,
    timestampMs: event.timestampMs,
    localCompanionId: event.localCompanionId,
    contactId: event.contactId,
    channelId: event.channelId,
    trustLevel: event.trustLevel,
    relationshipType: event.relationshipType,
    channelContext: event.channelContext,
    weight: event.weight,
    pressureInWindow: event.pressureInWindow,
    threshold: event.threshold,
    decision: event.decision,
    reason: event.reason,
    suppressTurn: false,
    sourceMessageId: event.sourceMessageId,
    turnId: event.turnId,
    ...(event.cooldownUntilMs !== undefined
      ? { cooldownUntilMs: event.cooldownUntilMs }
      : {}),
  };
}

function assertEvent(value: unknown, lineNumber: number): asserts value is HumanAttentionPressureEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid human attention ledger entry at line ${lineNumber} from the end: missing event`);
  }
  assertNoUnknownKeys(value as Record<string, unknown>, HUMAN_ATTENTION_EVENT_KEYS, 'event', {
    errorPrefix: `Invalid human attention ledger entry at line ${lineNumber} from the end`,
  });
  const event = value as Partial<HumanAttentionPressureEvent>;
  if (
    event.schemaVersion !== 1
    || typeof event.timestampMs !== 'number'
    || !Number.isFinite(event.timestampMs)
    || typeof event.localCompanionId !== 'string'
    || !event.localCompanionId.trim()
    || typeof event.contactId !== 'string'
    || !event.contactId.trim()
    || typeof event.channelId !== 'string'
    || !event.channelId.trim()
    || !['public', 'regular', 'trusted', 'primary'].includes(event.trustLevel ?? '')
    || !['stranger', 'acquaintance', 'friend', 'family', 'partner', 'ai_companion']
      .includes(event.relationshipType ?? '')
    || !['direct_message', 'direct_mention', 'ambient_group_message']
      .includes(event.channelContext ?? '')
    || typeof event.weight !== 'number'
    || !Number.isFinite(event.weight)
    || event.weight < 0
    || typeof event.pressureInWindow !== 'number'
    || !Number.isFinite(event.pressureInWindow)
    || event.pressureInWindow < 0
    || typeof event.threshold !== 'number'
    || !Number.isFinite(event.threshold)
    || event.threshold <= 0
    || !['clear', 'boundary_alert', 'cooldown'].includes(event.decision ?? '')
    || ![
      'below_threshold',
      'threshold_reached',
      'boundary_cooldown_active',
      'policy_disabled',
    ].includes(event.reason ?? '')
    || event.suppressTurn !== false
    || typeof event.sourceMessageId !== 'string'
    || !event.sourceMessageId.trim()
    || typeof event.turnId !== 'string'
    || !event.turnId.trim()
    || (
      event.cooldownUntilMs !== undefined
      && (typeof event.cooldownUntilMs !== 'number' || !Number.isFinite(event.cooldownUntilMs))
    )
  ) {
    throw new Error(`Invalid human attention ledger entry at line ${lineNumber} from the end: malformed event`);
  }
}

function assertEntry(
  value: unknown,
  lineNumber: number,
): asserts value is HumanAttentionPressureLedgerEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid human attention ledger entry at line ${lineNumber} from the end: expected object`);
  }
  assertNoUnknownKeys(value as Record<string, unknown>, HUMAN_ATTENTION_ENTRY_KEYS, 'entry', {
    errorPrefix: `Invalid human attention ledger entry at line ${lineNumber} from the end`,
  });
  const entry = value as Partial<HumanAttentionPressureLedgerEntry>;
  if (
    entry.schemaVersion !== 1
    || entry.recordType !== 'human_attention_pressure_event'
    || typeof entry.eventId !== 'string'
    || !entry.eventId.trim()
    || typeof entry.recordedAtMs !== 'number'
    || !Number.isFinite(entry.recordedAtMs)
  ) {
    throw new Error(`Invalid human attention ledger entry at line ${lineNumber} from the end: unsupported schema`);
  }
  assertEvent(entry.event, lineNumber);
}

/**
 * The entries recorded at or after `sinceMs`, newest first, `yieldRows` at a time. The file is only
 * appended to, so it is read from its end and no further than to the first older entry.
 */
function* readNewestEntries(
  path: string,
  sinceMs: number,
  limits: JsonLinesReadLimits,
): Generator<HumanAttentionPressureLedgerEntry[]> {
  let endOffset = existsSync(path) ? statSync(path).size : 0;
  let lineNumber = 0;
  while (endOffset > 0) {
    const entries: HumanAttentionPressureLedgerEntry[] = [];
    scanJsonlFileBackward(path, { chunkBytes: limits.chunkBytes, endOffset }, (line) => {
      endOffset -= Buffer.byteLength(line) + 1;
      if (line.trim().length === 0) return false;
      lineNumber += 1;
      const entry = parseEntry(line, path, lineNumber);
      if (entry.recordedAtMs < sinceMs) {
        endOffset = 0;
        return true;
      }
      entries.push(entry);
      return entries.length >= limits.yieldRows;
    });
    yield entries;
  }
}

function parseEntry(
  line: string,
  path: string,
  lineNumber: number,
): HumanAttentionPressureLedgerEntry {
  let entry: unknown;
  try {
    entry = JSON.parse(line) as unknown;
  } catch (error) {
    throw new Error(
      `Invalid human attention ledger JSON at line ${lineNumber} from the end of ${path}: ${String(error)}`,
    );
  }
  assertEntry(entry, lineNumber);
  return entry;
}

function countBy(
  events: readonly HumanAttentionPressureEvent[],
  selectKey: (event: HumanAttentionPressureEvent) => string,
): HumanAttentionPressureLedgerBreakdown[] {
  const counts = new Map<string, number>();
  for (const event of events) {
    const key = selectKey(event);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, eventCount]) => ({ key, eventCount }))
    .sort((left, right) => (
      right.eventCount - left.eventCount || left.key.localeCompare(right.key)
    ));
}

function conversationKey(
  scope: Pick<HumanAttentionPressureEvent, 'localCompanionId' | 'contactId' | 'channelId'>,
): string {
  return JSON.stringify([scope.localCompanionId, scope.contactId, scope.channelId]);
}

export interface HumanAttentionPressureLedgerOptions {
  /** How far back the rules look. Twice as much is held; older entries are read when asked for. */
  windowMs?: number;
  /** Owner-file bounded-read budgets (settings.json ledgerRead* keys). */
  readLimitSettings?: JsonLinesReadLimitSettings | null;
}

export class HumanAttentionPressureLedger implements HumanAttentionPressureStore {
  /** Every entry recorded since `heldSinceMs`, by conversation, in the order of the file. */
  private readonly conversations = new Map<string, HumanAttentionPressureLedgerEntry[]>();
  private heldSinceMs = Infinity;
  private readonly windowMs: number;
  private readonly readLimits: JsonLinesReadLimits;
  private readonly detachEventBus: (() => void) | null;

  constructor(
    private readonly path: string,
    eventBus: EventBus | null = null,
    private readonly now: () => number = Date.now,
    options: HumanAttentionPressureLedgerOptions = {},
  ) {
    this.windowMs = options.windowMs ?? 0;
    this.readLimits = resolveJsonLinesReadLimits(options.readLimitSettings);
    this.holdSince(this.now() - 2 * this.windowMs);
    this.detachEventBus = eventBus?.on(
      'agent.human_attention_pressure',
      event => this.recordHumanAttentionPressureEvent(event),
    ) ?? null;
  }

  private holdSince(sinceMs: number): void {
    if (!(sinceMs < this.heldSinceMs)) return;
    const newestFirst = [...readNewestEntries(this.path, sinceMs, this.readLimits)].flat();
    this.conversations.clear();
    for (const entry of newestFirst.reverse()) this.hold(entry);
    this.heldSinceMs = sinceMs;
  }

  private hold(entry: HumanAttentionPressureLedgerEntry): void {
    const key = conversationKey(entry.event);
    const entries = this.conversations.get(key);
    if (entries) entries.push(entry);
    else this.conversations.set(key, [entry]);
  }

  private letGoBefore(sinceMs: number): void {
    // Once per window, not at every message.
    if (sinceMs - this.heldSinceMs <= this.windowMs) return;
    for (const [key, entries] of this.conversations) {
      const held = entries.filter(entry => entry.recordedAtMs >= sinceMs);
      if (held.length > 0) this.conversations.set(key, held);
      else this.conversations.delete(key);
    }
    this.heldSinceMs = sinceMs;
  }

  recordHumanAttentionPressureEvent(event: HumanAttentionPressureEvent): void {
    const entry: HumanAttentionPressureLedgerEntry = {
      schemaVersion: 1,
      recordType: 'human_attention_pressure_event',
      eventId: randomUUID(),
      recordedAtMs: this.now(),
      event: cloneEvent(event),
    };
    appendJsonLine(this.path, entry);
    this.hold(entry);
    this.letGoBefore(entry.recordedAtMs - 2 * this.windowMs);
  }

  findHumanAttentionPressureEvent(input: {
    localCompanionId: string;
    contactId: string;
    channelId: string;
    sourceMessageId: string;
    sourceMessageAtMs: number;
  }): HumanAttentionPressureEvent | null {
    // Nothing is recorded about a message before it is sent. One window more, because the clock of
    // its platform may be ahead of ours.
    this.holdSince(input.sourceMessageAtMs - this.windowMs);
    const entry = this.conversations.get(conversationKey(input))
      ?.find(({ event }) => event.sourceMessageId === input.sourceMessageId);
    return entry ? cloneEvent(entry.event) : null;
  }

  listHumanAttentionPressureEvents(input: {
    localCompanionId: string;
    contactId: string;
    channelId: string;
    sinceMs: number;
  }): HumanAttentionPressureEvent[] {
    this.holdSince(input.sinceMs);
    return (this.conversations.get(conversationKey(input)) ?? [])
      .filter(({ event }) => event.timestampMs >= input.sinceMs)
      .map(({ event }) => cloneEvent(event));
  }

  async getData(input: {
    sinceMs?: number;
    untilMs?: number;
    contactId?: string;
    channelId?: string;
    decision?: HumanAttentionPressureDecision;
    limit?: number;
  } = {}): Promise<HumanAttentionPressureLedgerData> {
    const sinceMs = input.sinceMs ?? -Infinity;
    const entries: HumanAttentionPressureLedgerEntry[] = [];
    for (const newest of readNewestEntries(this.path, sinceMs, this.readLimits)) {
      entries.push(...newest.filter(({ event }) => (
        event.timestampMs >= sinceMs
        && (input.untilMs === undefined || event.timestampMs <= input.untilMs)
        && (!input.contactId || event.contactId === input.contactId)
        && (!input.channelId || event.channelId === input.channelId)
        && (!input.decision || event.decision === input.decision)
      )));
      await yieldToEventLoop();
    }
    const events = entries.map(entry => entry.event);
    const limit = Math.max(1, Math.min(2_000, Math.floor(input.limit ?? 200)));
    return {
      aggregates: {
        eventCount: events.length,
        boundaryAlertCount: events.filter(event => event.decision === 'boundary_alert').length,
        byDecision: countBy(events, event => event.decision),
        byContact: countBy(events, event => event.contactId),
        byChannel: countBy(events, event => event.channelId),
      },
      events: entries.slice(0, limit),
    };
  }

  close(): void {
    this.detachEventBus?.();
  }
}
