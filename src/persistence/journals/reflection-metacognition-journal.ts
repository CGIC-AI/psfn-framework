import { existsSync } from 'node:fs';
import { appendJsonLine, readJsonLines } from '../jsonl.js';
import { scanJsonlFileBackward } from '../jsonl-segments.js';
import { createComponentLogger } from '../../shared/logger.js';
import type { ValuesMetacognitiveFlag } from '../../faculties/values/narrative-context-types.js';
import {
  normalizeNarrativeMetacognitiveFlags,
  normalizeNarrativeSnapshotRef,
} from '../../faculties/values/narrative-context-normalization.js';
import {
  normalizeValuesDeliberationMetadata,
  type ValuesDeliberationMetadata,
} from '../../faculties/values/store.js';
import type { ReflectionExecutionSource } from './reflection-substrate.js';

const log = createComponentLogger('ReflectionMetacognitionJournal');
const ERROR_PREFIX = 'Reflection metacognition journal';
/** How many of the newest entries are looked up when rows may be missing. */
const MISSING_ROWS_BATCH = 20;
const MISSING_ROWS_CHUNK_BYTES = 64 * 1024;

export type ReflectionMetacognitionEntryKind = 'reflection_run' | 'reflection_mutation';

type JsonPrimitive = string | number | boolean | null;
export type ReflectionMutationSnapshot = JsonPrimitive | ReflectionMutationSnapshot[] | {
  [key: string]: ReflectionMutationSnapshot;
};

export interface ReflectionJournalActivity {
  count: number;
  latestAt: string | null;
}

/** A run is filed in up to three journals; a mutation in the metacognition journal only. */
export type ReflectionActivity = Record<
  'metacognition' | 'daily' | 'reflection',
  ReflectionJournalActivity
>;

/** What the next reflection is told about an earlier run. */
export interface RecentReflectionRun {
  /** The run's id in the journal that was asked for. */
  id: string;
  templateId: string;
  channelId: string;
  mode: 'agent' | 'deliberation';
  executionSource: ReflectionExecutionSource;
  createdAt: string;
  reflection: string;
}

export interface ReflectionMetacognitionMirrorStore {
  mirrorEntry(entry: ReflectionMetacognitionJournalEntry): Promise<void>;
  /** Which of these entries the table holds. */
  findMirroredIds(ids: readonly string[]): Promise<Set<string>>;
  readActivity(): Promise<ReflectionActivity>;
  /** The newest runs filed in that journal, newest first. */
  listRecentRuns(journal: 'daily' | 'reflection', limit: number): Promise<RecentReflectionRun[]>;
  /** When each template last ran, by template id. */
  readLastRunTimes(): Promise<Map<string, number>>;
}

export interface ReflectionMetacognitionJournalListOptions {
  limit?: number;
}

interface ReflectionMetacognitionEntryBaseInput {
  occurredAt?: string;
  initiatorSurface: string;
  initiatedBy: string;
  reason?: string;
  templateId?: string;
  templateName?: string;
  executionSource?: ReflectionExecutionSource;
  channelId?: string;
  sendToDiscordEffective?: boolean;
  mode?: 'agent' | 'deliberation';
  internalStateSnapshotRef?: string;
  metacognitiveFlags?: ValuesMetacognitiveFlag[];
  reflectionJournalEntryId?: string;
  dailyJournalEntryId?: string;
  processId?: string;
  prompt?: string;
  reflection?: string;
  deliberation?: ValuesDeliberationMetadata;
  substrateBoundary?: string;
  substrateProvenanceRefs?: string[];
}

export interface ReflectionRunMetacognitionEntryInput extends ReflectionMetacognitionEntryBaseInput {
  kind: 'reflection_run';
  templateId: string;
  templateName: string;
  executionSource: ReflectionExecutionSource;
  channelId: string;
  mode: 'agent' | 'deliberation';
  prompt: string;
  reflection: string;
}

export interface ReflectionMutationMetacognitionEntryInput extends ReflectionMetacognitionEntryBaseInput {
  kind: 'reflection_mutation';
  mutationBefore?: ReflectionMutationSnapshot;
  mutationAfter?: ReflectionMutationSnapshot;
}

export type ReflectionMetacognitionJournalEntryInput =
  | ReflectionRunMetacognitionEntryInput
  | ReflectionMutationMetacognitionEntryInput;

export interface ReflectionMetacognitionJournalEntry {
  id: string;
  kind: ReflectionMetacognitionEntryKind;
  occurredAt: string;
  initiatorSurface: string;
  initiatedBy: string;
  reason?: string;
  templateId?: string;
  templateName?: string;
  executionSource?: ReflectionExecutionSource;
  channelId?: string;
  sendToDiscordEffective?: boolean;
  mode?: 'agent' | 'deliberation';
  internalStateSnapshotRef?: string;
  metacognitiveFlags?: ValuesMetacognitiveFlag[];
  reflectionJournalEntryId?: string;
  dailyJournalEntryId?: string;
  processId?: string;
  mutationBefore?: ReflectionMutationSnapshot;
  mutationAfter?: ReflectionMutationSnapshot;
  prompt?: string;
  reflection?: string;
  deliberation?: ValuesDeliberationMetadata;
  substrateBoundary?: string;
  substrateProvenanceRefs?: string[];
}

function normalizeRequiredString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeOptionalString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return normalizeRequiredString(value, fieldName);
}

function normalizeOccurredAt(value: unknown, now: () => number): string {
  if (value === undefined || value === null) {
    return new Date(now()).toISOString();
  }
  const occurredAt = normalizeRequiredString(value, 'occurredAt');
  if (Number.isNaN(Date.parse(occurredAt))) {
    throw new Error('occurredAt must be an ISO-8601 timestamp');
  }
  return occurredAt;
}

function normalizeRequiredBoolean(value: unknown, fieldName: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`${fieldName} must be a boolean`);
  }
  return value;
}

function cloneMutationSnapshot(value: unknown, fieldName: string): ReflectionMutationSnapshot {
  if (value === null) {
    return null;
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`${fieldName} must not contain non-finite numbers`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => cloneMutationSnapshot(entry, `${fieldName}[${String(index)}]`));
  }
  if (!value || typeof value !== 'object') {
    throw new Error(`${fieldName} must be JSON-serializable`);
  }
  const cloned: Record<string, ReflectionMutationSnapshot> = {};
  for (const [key, child] of Object.entries(value)) {
    if (child === undefined) {
      continue;
    }
    cloned[key] = cloneMutationSnapshot(child, `${fieldName}.${key}`);
  }
  return cloned;
}

function normalizeMutationSnapshot(
  value: unknown,
  fieldName: string,
): ReflectionMutationSnapshot | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return cloneMutationSnapshot(value, fieldName);
}

function normalizeStringArray(value: unknown, fieldName: string): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array when provided`);
  }
  const normalized = [...new Set(value.map((entry, index) => normalizeRequiredString(entry, `${fieldName}[${String(index)}]`)))];
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeBaseEntry(
  input: ReflectionMetacognitionEntryBaseInput,
  now: () => number,
): Omit<ReflectionMetacognitionJournalEntry, 'id' | 'kind'> {
  const internalStateSnapshotRef = normalizeNarrativeSnapshotRef(
    input.internalStateSnapshotRef,
    { contextPrefix: ERROR_PREFIX },
  );
  const metacognitiveFlags = normalizeNarrativeMetacognitiveFlags(
    input.metacognitiveFlags,
    { contextPrefix: ERROR_PREFIX },
  );
  const deliberation = normalizeValuesDeliberationMetadata(input.deliberation, { strict: true });

  return {
    occurredAt: normalizeOccurredAt(input.occurredAt, now),
    initiatorSurface: normalizeRequiredString(input.initiatorSurface, 'initiatorSurface'),
    initiatedBy: normalizeRequiredString(input.initiatedBy, 'initiatedBy'),
    ...(normalizeOptionalString(input.reason, 'reason') ? { reason: normalizeOptionalString(input.reason, 'reason') } : {}),
    ...(normalizeOptionalString(input.templateId, 'templateId') ? { templateId: normalizeOptionalString(input.templateId, 'templateId') } : {}),
    ...(normalizeOptionalString(input.templateName, 'templateName') ? { templateName: normalizeOptionalString(input.templateName, 'templateName') } : {}),
    ...(input.executionSource ? { executionSource: input.executionSource } : {}),
    ...(normalizeOptionalString(input.channelId, 'channelId') ? { channelId: normalizeOptionalString(input.channelId, 'channelId') } : {}),
    ...(input.sendToDiscordEffective !== undefined
      ? { sendToDiscordEffective: normalizeRequiredBoolean(input.sendToDiscordEffective, 'sendToDiscordEffective') }
      : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(internalStateSnapshotRef ? { internalStateSnapshotRef } : {}),
    ...(metacognitiveFlags ? { metacognitiveFlags } : {}),
    ...(normalizeOptionalString(input.reflectionJournalEntryId, 'reflectionJournalEntryId')
      ? { reflectionJournalEntryId: normalizeOptionalString(input.reflectionJournalEntryId, 'reflectionJournalEntryId') }
      : {}),
    ...(normalizeOptionalString(input.dailyJournalEntryId, 'dailyJournalEntryId')
      ? { dailyJournalEntryId: normalizeOptionalString(input.dailyJournalEntryId, 'dailyJournalEntryId') }
      : {}),
    ...(normalizeOptionalString(input.processId, 'processId') ? { processId: normalizeOptionalString(input.processId, 'processId') } : {}),
    ...(normalizeOptionalString(input.prompt, 'prompt') ? { prompt: normalizeOptionalString(input.prompt, 'prompt') } : {}),
    ...(normalizeOptionalString(input.reflection, 'reflection') ? { reflection: normalizeOptionalString(input.reflection, 'reflection') } : {}),
    ...(deliberation ? { deliberation } : {}),
    ...(normalizeOptionalString(input.substrateBoundary, 'substrateBoundary')
      ? { substrateBoundary: normalizeOptionalString(input.substrateBoundary, 'substrateBoundary') }
      : {}),
    ...(normalizeStringArray(input.substrateProvenanceRefs, 'substrateProvenanceRefs')
      ? { substrateProvenanceRefs: normalizeStringArray(input.substrateProvenanceRefs, 'substrateProvenanceRefs') }
      : {}),
  };
}

function buildEntryId(now: () => number): string {
  return `reflection-metacognition-${now().toString(36)}-${Math.floor(Math.random() * 1_000_000).toString().padStart(6, '0')}`;
}

function normalizeRunEntry(
  input: ReflectionRunMetacognitionEntryInput,
  now: () => number,
): ReflectionMetacognitionJournalEntry {
  const entry = normalizeBaseEntry(input, now);
  return {
    id: buildEntryId(now),
    kind: 'reflection_run',
    ...entry,
    templateId: normalizeRequiredString(input.templateId, 'templateId'),
    templateName: normalizeRequiredString(input.templateName, 'templateName'),
    executionSource: input.executionSource,
    channelId: normalizeRequiredString(input.channelId, 'channelId'),
    mode: input.mode,
    prompt: normalizeRequiredString(input.prompt, 'prompt'),
    reflection: normalizeRequiredString(input.reflection, 'reflection'),
  };
}

function normalizeMutationEntry(
  input: ReflectionMutationMetacognitionEntryInput,
  now: () => number,
): ReflectionMetacognitionJournalEntry {
  const mutationBefore = normalizeMutationSnapshot(input.mutationBefore, 'mutationBefore');
  const mutationAfter = normalizeMutationSnapshot(input.mutationAfter, 'mutationAfter');
  const hasMutationBefore = mutationBefore !== undefined;
  const hasMutationAfter = mutationAfter !== undefined;
  if (!hasMutationBefore && !hasMutationAfter) {
    throw new Error('Reflection metacognition mutation entry requires mutationBefore or mutationAfter');
  }

  return {
    id: buildEntryId(now),
    kind: 'reflection_mutation',
    ...normalizeBaseEntry(input, now),
    ...(hasMutationBefore ? { mutationBefore } : {}),
    ...(hasMutationAfter ? { mutationAfter } : {}),
  };
}

function normalizePersistedEntry(raw: unknown): ReflectionMetacognitionJournalEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const candidate = raw as Partial<ReflectionMetacognitionJournalEntry>;
  const id = normalizeOptionalString(candidate.id, 'id');
  if (!id) {
    return null;
  }

  if (candidate.kind === 'reflection_run') {
    const base = normalizeBaseEntry(candidate as ReflectionRunMetacognitionEntryInput, Date.now);
    if (!base.templateId || !base.templateName || !base.executionSource || !base.channelId || !base.mode || !base.prompt || !base.reflection) {
      return null;
    }
    return {
      id,
      kind: 'reflection_run',
      ...base,
      templateId: base.templateId,
      templateName: base.templateName,
      executionSource: base.executionSource,
      channelId: base.channelId,
      ...(base.sendToDiscordEffective !== undefined ? { sendToDiscordEffective: base.sendToDiscordEffective } : {}),
      mode: base.mode,
      prompt: base.prompt,
      reflection: base.reflection,
    };
  }

  if (candidate.kind === 'reflection_mutation') {
    const base = normalizeBaseEntry(candidate as ReflectionMutationMetacognitionEntryInput, Date.now);
    const mutationBefore = normalizeMutationSnapshot(candidate.mutationBefore, 'mutationBefore');
    const mutationAfter = normalizeMutationSnapshot(candidate.mutationAfter, 'mutationAfter');
    if (mutationBefore === undefined && mutationAfter === undefined) {
      return null;
    }
    return {
      id,
      kind: 'reflection_mutation',
      ...base,
      ...(mutationBefore !== undefined ? { mutationBefore } : {}),
      ...(mutationAfter !== undefined ? { mutationAfter } : {}),
    };
  }

  return null;
}

function sortByOccurredAtDescending(
  entries: readonly ReflectionMetacognitionJournalEntry[],
): ReflectionMetacognitionJournalEntry[] {
  return [...entries].sort((left, right) => {
    const delta = Date.parse(right.occurredAt) - Date.parse(left.occurredAt);
    if (delta !== 0) {
      return delta;
    }
    return right.id.localeCompare(left.id);
  });
}

export class ReflectionMetacognitionJournalStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly mirror?: ReflectionMetacognitionMirrorStore;
  /** Unchecked at a start, because the previous process may have lost its last rows. */
  private tableState: 'unchecked' | 'complete' | 'behind' = 'unchecked';
  private tableWork: Promise<unknown> = Promise.resolve();

  constructor(
    filePath: string,
    options: {
      now?: () => number;
      mirror?: ReflectionMetacognitionMirrorStore;
    } = {},
  ) {
    this.filePath = filePath;
    this.now = options.now ?? Date.now;
    this.mirror = options.mirror;
  }

  async append(
    input: ReflectionMetacognitionJournalEntryInput,
  ): Promise<ReflectionMetacognitionJournalEntry> {
    const entry = input.kind === 'reflection_mutation'
      ? normalizeMutationEntry(input, this.now)
      : normalizeRunEntry(input, this.now);

    appendJsonLine(this.filePath, entry);
    await this.useTable(async (table) => {
      if (this.tableState !== 'complete') {
        await this.writeMissingRows(table);
        return;
      }
      try {
        await table.mirrorEntry(entry);
      } catch (error) {
        this.reportBehind(error);
      }
    });

    log.debug('Persisted reflection metacognition entry', {
      id: entry.id,
      kind: entry.kind,
      templateId: entry.templateId,
      processId: entry.processId,
    });
    return entry;
  }

  /** How many entries each journal holds; null when no table is wired. */
  async readActivity(): Promise<ReflectionActivity | null> {
    return await this.askTable(table => table.readActivity()) ?? null;
  }

  async listRecentRuns(
    journal: 'daily' | 'reflection',
    limit: number,
  ): Promise<RecentReflectionRun[]> {
    return await this.askTable(table => table.listRecentRuns(journal, limit)) ?? [];
  }

  async readLastRunTimes(): Promise<Map<string, number>> {
    return await this.askTable(table => table.readLastRunTimes()) ?? new Map();
  }

  private async askTable<T>(
    question: (table: ReflectionMetacognitionMirrorStore) => Promise<T>,
  ): Promise<T | undefined> {
    return await this.useTable(async (table) => {
      if (this.tableState !== 'complete') await this.writeMissingRows(table);
      return await question(table);
    });
  }

  /** One use after the other, so that no question misses a row that is still being written. */
  private useTable<T>(
    use: (table: ReflectionMetacognitionMirrorStore) => Promise<T>,
  ): Promise<T> | undefined {
    const { mirror } = this;
    if (!mirror) return undefined;
    const result = this.tableWork.then(() => use(mirror));
    this.tableWork = result.catch(() => undefined);
    return result;
  }

  private async writeMissingRows(table: ReflectionMetacognitionMirrorStore): Promise<void> {
    try {
      const missing = await this.findMissingEntries(table);
      // Oldest first: when this breaks off, the rows still missing are the newest again.
      for (const entry of missing.reverse()) await table.mirrorEntry(entry);
      this.tableState = 'complete';
      if (missing.length > 0) {
        log.info('Wrote the entries that were missing in the reflections table', {
          entries: missing.length,
        });
      }
    } catch (error) {
      this.reportBehind(error);
    }
  }

  private reportBehind(error: unknown): void {
    if (this.tableState !== 'behind') {
      log.warn('The reflections table is behind its journal; it catches up when it is next used', {
        error: String(error),
      });
    }
    this.tableState = 'behind';
  }

  /**
   * Rows go missing while the database is away, so they are the newest ones: the journal is read
   * from its end only until the older half of what was read is completely in the table.
   */
  private async findMissingEntries(
    table: ReflectionMetacognitionMirrorStore,
  ): Promise<ReflectionMetacognitionJournalEntry[]> {
    for (let count = MISSING_ROWS_BATCH; ; count *= 2) {
      const newest = this.readNewest(count);
      const stored = await table.findMirroredIds(newest.map(entry => entry.id));
      if (newest.length < count || newest.slice(count / 2).every(entry => stored.has(entry.id))) {
        return newest.filter(entry => !stored.has(entry.id));
      }
    }
  }

  private readNewest(count: number): ReflectionMetacognitionJournalEntry[] {
    const newest: ReflectionMetacognitionJournalEntry[] = [];
    if (!existsSync(this.filePath)) return newest;
    scanJsonlFileBackward(this.filePath, { chunkBytes: MISSING_ROWS_CHUNK_BYTES }, (line) => {
      if (line.trim().length === 0) return false;
      try {
        const entry = normalizePersistedEntry(JSON.parse(line) as unknown);
        if (entry) newest.push(entry);
      } catch (error) {
        log.warn('Skipping unreadable reflection metacognition journal line', {
          filePath: this.filePath,
          error: String(error),
        });
      }
      return newest.length >= count;
    });
    return newest;
  }

  listRecent(
    options: ReflectionMetacognitionJournalListOptions = {},
  ): ReflectionMetacognitionJournalEntry[] {
    const entries = readJsonLines(this.filePath, normalizePersistedEntry, {
      onError: ({ line, error }) => {
        log.warn('Skipping unreadable reflection metacognition journal line', {
          filePath: this.filePath,
          line,
          error: String(error),
        });
      },
    }).entries;

    const sorted = sortByOccurredAtDescending(entries);
    if (options.limit === undefined) {
      return sorted;
    }
    if (!Number.isInteger(options.limit) || options.limit < 1) {
      throw new Error('limit must be a positive integer when provided');
    }
    return sorted.slice(0, options.limit);
  }
}
