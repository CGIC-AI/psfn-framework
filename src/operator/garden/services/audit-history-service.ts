import { createHmac } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import { appendJsonLine } from '../../../persistence/jsonl.js';
import { readJsonlLineAtOrAfter, scanJsonlFileBackward } from '../../../persistence/jsonl-segments.js';
import type { AuditOpaqueIdKeyring } from '../audit-opaque-id-keyring.js';
import type {
  AdminAuditActionType,
  AdminAuditActor,
  AdminAuditDecision,
  AdminAuditHistoryData,
  AdminAuditHistoryDetailData,
  AdminAuditHistoryEntry,
  AdminAuditHistoryFilters,
  AdminAuditHistoryListEntry,
  AdminAuditHistorySource,
  AdminAuditRequestAttribution,
  AdminAuditTimeRange,
} from '../types.js';
import type { AuditEntry } from '../../../boundary/gateway/audit-port.js';
import type {
  GatewayAuditHistoryPage,
  GatewayAuditHistoryQuery,
} from '../../../boundary/gateway/audit-port.js';
import type {
  RunChargeLedger,
  RunChargeLedgerEntry,
} from '../../../shared/telemetry/charge-ledger.js';
import type { GardenRequestContext } from '../garden-request-context.js';

const GARDEN_AUDIT_SCHEMA_VERSION = 1;
const DEFAULT_HISTORY_LIMIT = 100;
const MAX_HISTORY_LIMIT = 500;
const MAX_SOURCE_SCAN = 2_000;
const READ_CHUNK_BYTES = 64 * 1_024;
const DAY_MS = 24 * 60 * 60 * 1_000;
const AUDIT_OPAQUE_ID_CONTEXT = 'psfn-garden-audit-opaque-id-v1';

const TIME_RANGE_MS: Record<Exclude<AdminAuditTimeRange, 'all'>, number> = {
  '15m': 15 * 60 * 1_000,
  '1h': 60 * 60 * 1_000,
  '24h': 24 * 60 * 60 * 1_000,
  '7d': 7 * 24 * 60 * 60_000,
  '30d': 30 * 24 * 60 * 60_000,
};

interface GardenAuditJsonlRecord {
  schemaVersion: 1;
  recordType: 'garden_audit_history';
  entry: AdminAuditHistoryEntry;
}

export interface AdminAuditHistoryQuery {
  actionType?: AdminAuditActionType | 'all';
  decision?: AdminAuditDecision | 'all';
  timeRange?: AdminAuditTimeRange;
  source?: AdminAuditHistorySource | 'all';
  query?: string;
  limit?: number;
  offset?: number;
}

export interface AdminAuditHistoryService {
  appendGardenEntry(input: {
    actionType: AdminAuditActionType;
    decision: AdminAuditDecision;
    narrative: string;
    details?: string;
    actor?: AdminAuditActor;
    requestContext?: GardenRequestContext;
    timestamp?: number;
    raw?: Record<string, unknown>;
  }): AdminAuditHistoryEntry;
  getAuditHistory(query?: AdminAuditHistoryQuery): Promise<AdminAuditHistoryData>;
  getAuditHistoryDetail(entryId: string): Promise<AdminAuditHistoryDetailData>;
}

export class AdminAuditHistoryEntryNotFoundError extends Error {
  constructor() {
    super('Audit history entry not found.');
    this.name = 'AdminAuditHistoryEntryNotFoundError';
  }
}

export type GatewayAuditHistoryReader = (query: GatewayAuditHistoryQuery) => GatewayAuditHistoryPage;

/**
 * The audit lines of one companion. The file that is written and the one before it together cover at
 * least the longest time range the page offers; older lines go with the file before.
 */
export class GardenAuditHistoryJsonlStore {
  private readonly previousPath: string;
  private lastDay: number | null = null;

  constructor(private readonly path: string) {
    this.previousPath = `${path}.previous`;
  }

  append(entry: AdminAuditHistoryEntry): void {
    this.putFileAsideWhenOld(entry.timestamp);
    appendJsonLine(this.path, {
      schemaVersion: GARDEN_AUDIT_SCHEMA_VERSION,
      recordType: 'garden_audit_history',
      entry,
    } satisfies GardenAuditJsonlRecord);
  }

  /** The newest entries, newest first, until `visit` has seen enough. */
  visitNewest(visit: (entry: AdminAuditHistoryEntry) => boolean): void {
    let visited = 0;
    for (const path of [this.path, this.previousPath]) {
      if (!existsSync(path)) continue;
      const stopped = scanJsonlFileBackward(path, { chunkBytes: READ_CHUNK_BYTES }, (line) => {
        if (line.trim().length === 0) return false;
        visited += 1;
        return visit(parseGardenAuditLine(line)) || visited >= MAX_SOURCE_SCAN;
      });
      if (stopped) return;
    }
  }

  private putFileAsideWhenOld(now: number): void {
    const day = Math.floor(now / DAY_MS);
    if (day === this.lastDay) return;
    this.lastDay = day;
    if (!existsSync(this.path)) return;
    const first = readJsonlLineAtOrAfter(this.path, 0, { chunkBytes: READ_CHUNK_BYTES });
    if (first && isEntrySince(first.line, now - TIME_RANGE_MS['30d'])) return;
    renameSync(this.path, this.previousPath);
  }
}

function isEntrySince(line: string, sinceMs: number): boolean {
  try {
    return parseGardenAuditLine(line).timestamp >= sinceMs;
  } catch {
    // A file that starts with an unreadable line is put aside, so that the next one starts clean.
    return false;
  }
}

export class AdminAuditHistoryDataService implements AdminAuditHistoryService {
  private counter = 0;
  private readonly activeOpaqueIdKey: string;
  private readonly opaqueIdKeys: readonly string[];

  constructor(private readonly deps: {
    gardenStore: GardenAuditHistoryJsonlStore;
    gatewayReader?: GatewayAuditHistoryReader | null;
    chargeLedger?: Pick<RunChargeLedger, 'listEntries'> | null;
    scopeId: string;
    opaqueIdKeyring: AuditOpaqueIdKeyring;
    now?: () => number;
  }) {
    if (!deps.scopeId.trim()) {
      throw new Error('Audit history scopeId is required.');
    }
    const activeKeyValue: unknown = deps.opaqueIdKeyring.keys[deps.opaqueIdKeyring.activeVersion];
    const activeKey = typeof activeKeyValue === 'string' ? activeKeyValue.trim() : '';
    const configuredKeys = Object.values(deps.opaqueIdKeyring.keys).map(key => key.trim());
    if (!activeKey || configuredKeys.length === 0 || configuredKeys.some(key => key.length === 0)) {
      throw new Error('Audit history requires a valid server-side opaque-id keyring.');
    }
    this.activeOpaqueIdKey = activeKey;
    this.opaqueIdKeys = [...new Set(configuredKeys)];
  }

  appendGardenEntry(input: {
    actionType: AdminAuditActionType;
    decision: AdminAuditDecision;
    narrative: string;
    details?: string;
    actor?: AdminAuditActor;
    requestContext?: GardenRequestContext;
    timestamp?: number;
    raw?: Record<string, unknown>;
  }): AdminAuditHistoryEntry {
    const timestamp = input.timestamp ?? this.now();
    const entry: AdminAuditHistoryEntry = {
      id: `garden-audit-${timestamp}-${++this.counter}`,
      timestamp,
      source: 'garden',
      sourceRecordId: `garden:${timestamp}:${this.counter}`,
      actionType: input.actionType,
      decision: input.decision,
      narrative: input.narrative,
      ...(input.details?.trim() ? { details: input.details.trim() } : {}),
      ...(input.actor ? { actor: input.actor } : {}),
      ...(input.requestContext
        ? { requestAttribution: toAuditRequestAttribution(input.requestContext) }
        : {}),
      ...(input.raw ? { raw: input.raw } : {}),
    };
    this.deps.gardenStore.append(entry);
    return entry;
  }

  async getAuditHistory(query: AdminAuditHistoryQuery = {}): Promise<AdminAuditHistoryData> {
    const filters = normalizeAuditHistoryFilters(query);
    const sinceMs = resolveSinceMs(filters.timeRange, this.now());
    const pageEnd = filters.offset + filters.limit;
    const gateway = readGatewayEntries(this.deps.gatewayReader ?? null);
    const charge = await readChargeEntries(this.deps.chargeLedger ?? null, sinceMs);

    const matches = [
      // One more than the page holds tells whether another page follows.
      ...this.findGardenEntries(filters, sinceMs, pageEnd + 1),
      ...[...gateway.entries, ...charge.entries].filter(entry => matchesFilters(entry, filters, sinceMs)),
    ].sort((left, right) => {
      const delta = right.timestamp - left.timestamp;
      if (delta !== 0) return delta;
      return right.id.localeCompare(left.id);
    });

    return {
      entries: matches
        .slice(filters.offset, pageEnd)
        .map(entry => toAuditHistoryListEntry(entry, this.deps.scopeId, this.activeOpaqueIdKey)),
      filters,
      pagination: {
        limit: filters.limit,
        offset: filters.offset,
        hasPrevious: filters.offset > 0,
        hasNext: matches.length > pageEnd,
      },
      sources: {
        garden: { available: true },
        gateway: {
          available: gateway.available,
          ...(gateway.message ? { message: gateway.message } : {}),
        },
        charge: {
          available: charge.available,
          ...(charge.message ? { message: charge.message } : {}),
        },
      },
    };
  }

  async getAuditHistoryDetail(entryId: string): Promise<AdminAuditHistoryDetailData> {
    if (!/^audit_[A-Za-z0-9_-]{43}$/.test(entryId)) {
      throw new AdminAuditHistoryEntryNotFoundError();
    }
    const isRequested = (candidate: AdminAuditHistoryEntry): boolean => this.opaqueIdKeys.some(key => (
      toOpaqueAuditEntryId(candidate, this.deps.scopeId, key) === entryId
    ));
    const entry = this.findGardenEntry(isRequested)
      ?? readGatewayEntries(this.deps.gatewayReader ?? null).entries.find(isRequested)
      ?? (await readChargeEntries(this.deps.chargeLedger ?? null)).entries.find(isRequested);
    if (!entry) throw new AdminAuditHistoryEntryNotFoundError();
    return {
      entry: {
        ...toAuditHistoryListEntry(entry, this.deps.scopeId, this.activeOpaqueIdKey),
        id: entryId,
      },
      raw: entry.raw ?? null,
    };
  }

  /** The newest matches, newest first, at least `wanted` of them if there are that many. */
  private findGardenEntries(
    filters: AdminAuditHistoryFilters,
    sinceMs: number | undefined,
    wanted: number,
  ): AdminAuditHistoryEntry[] {
    if (filters.source !== 'all' && filters.source !== 'garden') return [];
    const found: AdminAuditHistoryEntry[] = [];
    this.deps.gardenStore.visitNewest((entry) => {
      if (sinceMs !== undefined && entry.timestamp < sinceMs) return true;
      // Lines of the same moment are ordered by their id, so either all of them are read or none.
      if (found.length >= wanted && entry.timestamp < found.at(-1)!.timestamp) return true;
      if (matchesFilters(entry, filters, sinceMs)) found.push(entry);
      return false;
    });
    return found;
  }

  private findGardenEntry(
    isRequested: (entry: AdminAuditHistoryEntry) => boolean,
  ): AdminAuditHistoryEntry | undefined {
    let found: AdminAuditHistoryEntry | undefined;
    this.deps.gardenStore.visitNewest((entry) => {
      if (isRequested(entry)) found = entry;
      return found !== undefined;
    });
    return found;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}

function toAuditRequestAttribution(context: GardenRequestContext): AdminAuditRequestAttribution {
  return Object.freeze({
    actor: context.kind === 'fleet_principal'
      ? Object.freeze({
          kind: context.actor.kind,
          principalId: context.actor.principalId,
          contactId: context.actor.contactId,
          role: context.actor.role,
        })
      : Object.freeze({ kind: context.actor.kind }),
    companionId: context.resource.companionId,
    requestId: context.requestId,
    decisionId: context.decisionId,
    action: context.action,
    routeId: context.resource.routeId,
    resourceScope: context.resource.scope,
    resourceArea: context.resource.area,
    subjectRelation: context.subjectRelation,
    authorityVersions: context.versions ? Object.freeze({ ...context.versions }) : null,
  });
}

function toAuditHistoryListEntry(
  entry: AdminAuditHistoryEntry,
  scopeId: string,
  opaqueIdKey: string,
): AdminAuditHistoryListEntry {
  return {
    id: toOpaqueAuditEntryId(entry, scopeId, opaqueIdKey),
    timestamp: entry.timestamp,
    source: entry.source,
    actionType: entry.actionType,
    decision: entry.decision,
    narrative: entry.narrative,
    ...(entry.details ? { details: entry.details } : {}),
    ...(entry.actor ? { actor: entry.actor } : {}),
    ...(entry.requestAttribution ? { requestAttribution: entry.requestAttribution } : {}),
  };
}

function toOpaqueAuditEntryId(
  entry: AdminAuditHistoryEntry,
  scopeId: string,
  opaqueIdKey: string,
): string {
  const sourceIdentity = entry.sourceRecordId ?? entry.id;
  const digest = createHmac('sha256', opaqueIdKey)
    .update(AUDIT_OPAQUE_ID_CONTEXT)
    .update('\0')
    .update(scopeId)
    .update('\0')
    .update(entry.source)
    .update('\0')
    .update(sourceIdentity)
    .digest('base64url');
  return `audit_${digest}`;
}

function parseGardenAuditLine(line: string): AdminAuditHistoryEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    throw new Error(`Invalid Garden audit history JSON: ${String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid Garden audit history: expected object');
  }
  const record = parsed as Partial<GardenAuditJsonlRecord>;
  if (record.schemaVersion !== GARDEN_AUDIT_SCHEMA_VERSION || record.recordType !== 'garden_audit_history') {
    throw new Error('Invalid Garden audit history: unsupported schema');
  }
  const entry = record.entry;
  if (!entry || typeof entry !== 'object') {
    throw new Error('Invalid Garden audit history: missing entry');
  }
  return entry;
}

function normalizeAuditHistoryFilters(query: AdminAuditHistoryQuery): AdminAuditHistoryFilters {
  return {
    actionType: query.actionType ?? 'all',
    decision: query.decision ?? 'all',
    timeRange: query.timeRange ?? '24h',
    source: query.source ?? 'all',
    ...(query.query?.trim() ? { query: query.query.trim() } : {}),
    limit: normalizeLimit(query.limit),
    offset: normalizeOffset(query.offset),
  };
}

function normalizeLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_HISTORY_LIMIT;
  return Math.min(MAX_HISTORY_LIMIT, Math.max(1, Math.trunc(value)));
}

function normalizeOffset(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function resolveSinceMs(timeRange: AdminAuditTimeRange, now: number): number | undefined {
  if (timeRange === 'all') return undefined;
  return Math.max(0, now - TIME_RANGE_MS[timeRange]);
}

function matchesFilters(
  entry: AdminAuditHistoryEntry,
  filters: AdminAuditHistoryFilters,
  sinceMs: number | undefined,
): boolean {
  if (sinceMs !== undefined && entry.timestamp < sinceMs) return false;
  if (filters.source !== 'all' && entry.source !== filters.source) return false;
  if (filters.actionType !== 'all' && entry.actionType !== filters.actionType) return false;
  if (filters.decision !== 'all' && entry.decision !== filters.decision) return false;
  if (filters.query && !entryMatchesTextQuery(entry, filters.query)) return false;
  return true;
}

function entryMatchesTextQuery(entry: AdminAuditHistoryEntry, query: string): boolean {
  const normalized = query.toLowerCase();
  return [
    entry.narrative,
    entry.details,
    entry.source,
    entry.sourceRecordId,
    entry.actionType,
    entry.decision,
    entry.actor,
  ]
    .filter((value): value is string => typeof value === 'string')
    .some(value => value.toLowerCase().includes(normalized));
}

interface AuditSource {
  available: boolean;
  entries: AdminAuditHistoryEntry[];
  message?: string;
}

function readGatewayEntries(reader: GatewayAuditHistoryReader | null): AuditSource {
  if (!reader) {
    return { available: false, entries: [], message: 'Gateway audit history is unavailable.' };
  }
  try {
    return { available: true, entries: reader({ limit: MAX_SOURCE_SCAN }).entries.map(mapGatewayAuditEntry) };
  } catch {
    return {
      available: false,
      entries: [],
      message: 'Gateway audit history could not be read.',
    };
  }
}

async function readChargeEntries(
  ledger: Pick<RunChargeLedger, 'listEntries'> | null,
  sinceMs?: number,
): Promise<AuditSource> {
  if (!ledger) {
    return { available: false, entries: [], message: 'Charge ledger is unavailable.' };
  }
  try {
    const entries = await ledger.listEntries({
      limit: MAX_SOURCE_SCAN,
      ...(sinceMs !== undefined ? { sinceMs } : {}),
    });
    return { available: true, entries: entries.map(mapChargeLedgerEntry) };
  } catch (error) {
    return {
      available: false,
      entries: [],
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function mapGatewayAuditEntry(entry: AuditEntry): AdminAuditHistoryEntry {
  const decision = fromGatewayDecision(entry.decision);
  const details = [
    entry.durationMs !== null ? `durationMs=${entry.durationMs}` : null,
    entry.error ? 'error=present' : null,
  ].filter((value): value is string => Boolean(value)).join(' ');
  return {
    id: `gateway-audit-${entry.id}`,
    source: 'gateway',
    sourceRecordId: String(entry.id),
    timestamp: entry.timestamp,
    actionType: 'gateway_policy',
    decision,
    narrative: `Gateway ${entry.method} ${entry.decision}.`,
    ...(details ? { details } : {}),
    raw: {
      method: entry.method,
      decision: entry.decision,
      paramsJson: entry.paramsJson,
      durationMs: entry.durationMs,
      error: entry.error,
    },
  };
}

function mapChargeLedgerEntry(entry: RunChargeLedgerEntry): AdminAuditHistoryEntry {
  const event = entry.event;
  const model = entry.metadata?.model ?? stringDetail(event.details, 'model');
  const provider = entry.metadata?.provider ?? stringDetail(event.details, 'provider');
  return {
    id: `charge-audit-${entry.eventId}`,
    source: 'charge',
    sourceRecordId: entry.eventId,
    timestamp: event.timestampMs,
    actionType: 'charge_decision',
    decision: 'allowed',
    narrative: `Charge ${event.surface} spent ${event.amount} on ${event.lane}.`,
    details: [
      `runId=${event.lineage.runId}`,
      provider ? `provider=${provider}` : null,
      model ? `model=${model}` : null,
      `spentAfter=${event.spentAfter}`,
      `remainingAfter=${event.remainingAfter}`,
    ].filter((value): value is string => Boolean(value)).join(' '),
    raw: {
      eventId: entry.eventId,
      recordedAtMs: entry.recordedAtMs,
      event,
      metadata: entry.metadata,
    },
  };
}

function fromGatewayDecision(decision: AuditEntry['decision']): AdminAuditDecision {
  switch (decision) {
    case 'ALLOW':
      return 'allowed';
    case 'AUTONOMOUS_TIER_REQUIRED':
    case 'REQUIRES_HUMAN_APPROVAL':
      return 'needs_approval';
    case 'DENY':
      return 'denied';
  }
}

function stringDetail(details: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = details?.[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}
