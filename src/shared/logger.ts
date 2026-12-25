// ── Structured Logger ──
// Winston-based logger with configurable levels via LOG_LEVEL env var.
// Usage: import { logger } from './logger.js';
//        logger.info('message', { key: 'value' });

import { createLogger, format, transports } from 'winston';
import { OperationalLogStore, type DiagnosticLogRecord } from './diagnostics/operational-log-store.js';
import { sanitizeDiagnosticText, sanitizeDiagnosticValue, sanitizeOperationalMetadata } from './diagnostics/redaction.js';

export type { DiagnosticLogRecord } from './diagnostics/operational-log-store.js';

// Not `??`: a deployment may hand the variable over empty, and a line at a level
// nobody knows ends the process.
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';
const DIAGNOSTIC_LOG_RING_LIMIT = 256;
const DIAGNOSTIC_LOG_CONTEXT_KEYS = new Set([
  'attempt',
  'backupDir',
  'code',
  'copiedSessionFiles',
  'delayMs',
  'encrypted',
  'error',
  'errorName',
  'maxRetries',
  'mirrored',
  'model',
  'phase',
  'principalId',
  'postgresDumpCaptured',
  'provider',
  'backendProvider',
  'providerResponseId',
  'servingProvider',
  'providerResponseConflict',
  'requestId',
  'correlationId',
  'companionId',
  'slotKey',
  'modelSlot',
  'purpose',
  'durationMs',
  'latencyMs',
  'totalTokens',
  'promptTokens',
  'completionTokens',
  'costUsd',
  'finishReason',
  'jobId',
  'receiptId',
  'exitCode',
  'proposalId',
  'reason',
  'reasonCode',
  'restoreVerified',
  'revision',
  'routeId',
  'runId',
  'siteId',
  'state',
  'status',
  'digest',
  'taskId',
  'taskName',
  'toolName',
  'action',
]);

const diagnosticLogRing: DiagnosticLogRecord[] = [];
let operationalLogStore: OperationalLogStore | undefined;

export function configureOperationalLogPersistence(options: ConstructorParameters<typeof OperationalLogStore>[0]): void {
  if (operationalLogStore) throw new Error('Operational log persistence is already configured');
  operationalLogStore = new OperationalLogStore(options);
  process.once('exit', closeOperationalLogPersistence);
}

export function getOperationalLogDirectory(): string | undefined {
  return operationalLogStore?.directory;
}

export function closeOperationalLogPersistence(): void {
  try {
    operationalLogStore?.close();
  } catch (error) {
    process.stderr.write('Operational metadata flush failed; inspect sink health\n');
    throw error;
  }
}

function buildDiagnosticLogContext(
  meta: Record<string, unknown>,
): Record<string, string | number | boolean | null> | undefined {
  const context: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (!DIAGNOSTIC_LOG_CONTEXT_KEYS.has(key)) continue;
    context[key] = sanitizeDiagnosticValue(value, key);
  }
  return Object.keys(context).length > 0 ? context : undefined;
}

function captureDiagnosticLogRecord(info: Record<string, unknown>): void {
  const level = typeof info.level === 'string' ? info.level.toLowerCase() : '';
  if (level !== 'warn' && level !== 'error' && level !== 'info' && level !== 'debug' && level !== 'trace') return;

  const { level: _level, message, component, timestamp: _timestamp, ...meta } = info;
  const record: DiagnosticLogRecord = {
    observedAt: Date.now(),
    level,
    message: sanitizeDiagnosticText(message),
    source: 'in_process',
  };
  if (typeof component === 'string' && component.trim()) {
    record.component = sanitizeDiagnosticText(component);
  }
  const context = buildDiagnosticLogContext(meta);
  if (context) record.context = context;

  try {
    operationalLogStore?.record(record, meta);
  } catch (error) {
    // Never recurse through the logger when its own durable sink has failed.
    process.stderr.write('Operational metadata append failed; inspect sink health\n');
    throw error;
  }
  if (level !== 'warn' && level !== 'error') return;
  diagnosticLogRing.push(record);
  if (diagnosticLogRing.length > DIAGNOSTIC_LOG_RING_LIMIT) {
    diagnosticLogRing.splice(0, diagnosticLogRing.length - DIAGNOSTIC_LOG_RING_LIMIT);
  }
}

// Must stay the first format: a line no transport records costs nothing more
// than this look at its level, read as the capture below reads it.
const enabledLevelFormat = format((info) => (
  logger.isLevelEnabled(String(info.level).toLowerCase()) ? info : false
));

const diagnosticCaptureFormat = format((info) => {
  captureDiagnosticLogRecord(info as Record<string, unknown>);
  return info;
});

// Sanitize once before capture, formatting, and every attached transport.
const privacyFormat = format((info) => {
  // Build a fresh record: Winston's symbol-keyed splat retains the original
  // arguments, and Error has non-enumerable stack/cause fields. Neither may
  // bypass sanitation when a transport applies its own formatter.
  const safe: typeof info = { level: info.level, message: '' };
  safe[Symbol.for('level')] = info[Symbol.for('level')];
  if (info instanceof Error) {
    safe.errorName = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'URIError', 'AggregateError', 'AbortError', 'TimeoutError'].includes(info.name) ? info.name : 'Error';
    safe.message = 'Operation failed';
  } else {
    safe.message = sanitizeDiagnosticText(info.message);
  }
  if (typeof info.component === 'string') safe.component = sanitizeDiagnosticText(info.component);
  if (typeof info.timestamp === 'string') safe.timestamp = sanitizeDiagnosticText(info.timestamp);
  for (const key of Object.keys(info)) {
    if (['message', 'component', 'level', 'timestamp'].includes(key)) continue;
    safe[key] = (sanitizeOperationalMetadata({ [key]: info[key] }) as Record<string, unknown>)[key];
  }
  return safe;
});

export const logger = createLogger({
  level: LOG_LEVEL,
  levels: {
    error: 0,
    warn: 1,
    info: 2,
    debug: 3,
    trace: 4,
  },
  format: format.combine(
    enabledLevelFormat(),
    format.timestamp({ format: 'HH:mm:ss' }),
    privacyFormat(),
    diagnosticCaptureFormat(),
    format.printf(({ timestamp, level, message, component, ...meta }) => {
      const tag = component ? `[${component}]` : '';
      const extra = Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : '';
      return `${timestamp} ${level.toUpperCase().padEnd(5)} ${tag} ${message}${extra}`;
    }),
  ),
  transports: [
    new transports.Console(),
  ],
});

/** Create a child logger with a fixed component tag */
export function createComponentLogger(component: string) {
  return logger.child({ component });
}

export function getRecentDiagnosticLogRecords(options: {
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
} = {}): DiagnosticLogRecord[] {
  const sinceMs = Number.isFinite(options.sinceMs) ? Math.max(0, options.sinceMs!) : 0;
  const untilMs = Number.isFinite(options.untilMs) ? Math.max(0, options.untilMs!) : Number.POSITIVE_INFINITY;
  const limit = Number.isFinite(options.limit)
    ? Math.max(1, Math.min(DIAGNOSTIC_LOG_RING_LIMIT, Math.floor(options.limit!)))
    : DIAGNOSTIC_LOG_RING_LIMIT;
  return diagnosticLogRing
    .filter(record => record.observedAt >= sinceMs && record.observedAt <= untilMs)
    .sort((left, right) => right.observedAt - left.observedAt)
    .slice(0, limit)
    .map(record => ({
      ...record,
      ...(record.context ? { context: { ...record.context } } : {}),
    }));
}

export function clearDiagnosticLogRingBufferForTests(): void {
  diagnosticLogRing.splice(0);
}

export function recordDiagnosticLogRecordForTests(input: {
  level: 'warn' | 'error';
  message: string;
  component?: string;
  observedAt?: number;
}): void {
  const record: DiagnosticLogRecord = {
    observedAt: input.observedAt ?? Date.now(),
    level: input.level,
    message: sanitizeDiagnosticText(input.message),
    source: 'in_process',
  };
  if (input.component) record.component = sanitizeDiagnosticText(input.component);
  diagnosticLogRing.push(record);
  if (diagnosticLogRing.length > DIAGNOSTIC_LOG_RING_LIMIT) {
    diagnosticLogRing.splice(0, diagnosticLogRing.length - DIAGNOSTIC_LOG_RING_LIMIT);
  }
}
