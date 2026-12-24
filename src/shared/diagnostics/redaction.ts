import { createHash } from 'node:crypto';
import { constants } from 'node:os';

const SECRET_VALUE = '[REDACTED_SECRET]';
const CONTENT_VALUE = '[REDACTED_CONTENT]';
const ERROR_DETAIL_VALUE = '[REDACTED_ERROR_DETAIL]';
const MAX_DIAGNOSTIC_TEXT_CHARS = 240;

const SECRET_KEY_PATTERN = /(?:authorization|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password|credential|private[_-]?key)/i;
const CAPABILITY_SECRET_KEY_PATTERN = /(?:^|[_-])(?:permit(?:[_-]?(?:id|token))?|grant[_-]?(?:id|digest)|csrf(?:[_-]?token)?)(?:$|[_-])|^x-psfn-(?:csrf|escalation(?:-grant)?)$/i;
const CAMEL_CAPABILITY_SECRET_KEY_PATTERN = /(?:Permit(?:Id|Token)?|Grant(?:Id|Digest)|Csrf(?:Token)?)$|^(?:permit(?:Id|Token)?|grant(?:Id|Digest)|csrf(?:Token)?)$/;
const EXACT_SECRET_KEY_PATTERN = /^(?:auth|code|key|session|sig|signature)$/i;
const CONTENT_KEY_PATTERN = /(?:content|conversation|message|messages|prompt|response|transcript|utterance|delta|partialresult|body|text|attachment|filename|filepath|originalname|excerpt)/i;
const OPERATIONAL_STRING_KEY = /^(?:correlationId|companionId|runId|jobId|receiptId|proposalId|taskId|routeId|siteId|eventId|providerResponseId|provider|backendProvider|servingProvider|model|modelSlot|slotKey|component|status|state|phase|action|outcome|code|errorName|toolName|process|source|timestamp|finishReason|purpose|digest|blockedBy)$/;
const OPERATIONAL_STRING_VALUE = /^[a-zA-Z0-9][a-zA-Z0-9._:/+ -]{0,127}$/;
const ISO_TIMESTAMP_VALUE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

const REASON_CODE = /^(?=.{1,64}$)[a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)*$/;
const CODE = /^(?=.{1,64}$)[A-Za-z][A-Za-z0-9]*(?:[._:+/-][A-Za-z0-9]+)*$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:#-]{0,239}$/;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

function words(text: string): string[] {
  return text.trim().split(/\s+/);
}

function shaped(shape: RegExp, keys: string): Array<[string, RegExp]> {
  return words(keys).map(key => [key, shape]);
}

/**
 * Fields retained only in a strict machine shape: one word, never prose. The key
 * list is the control and the shape is the backstop, so a field that one day
 * carries text is hidden again.
 * - Codes are written by our own source: lanes, modes, stages, outcomes. Names
 *   that other records use for people or text (type, target, from, to, role,
 *   name, title, hint) stay out.
 * - Identifiers are the ones our own source writes whole. Every other id that
 *   joins log lines belongs in DIGESTED_ID_KEYS.
 */
const STRICT_OPERATIONAL_STRING_VALUES: ReadonlyMap<string, RegExp> = new Map([
  ...shaped(REASON_CODE, 'reason reasonCode skippedReason'),
  ...shaped(CODE, `
    originStage originType callType routeKind routingPurpose service method chargeLane channelType telemetryVisibility
    errorCategory category lastCategory failure lastFailure sessionAttribution costPurpose costOriginStage
    lane workerLane mode globalMode stage kind actionKind trigger triggerReason tier minimumTier runtimeClass runtimeMode
    executionSource reflectionMode disposition decision fatigueDecision posture severity sink surface policy
    queue enqueue deferral contentionKind lifecycleState durableStatus candidateStatus timing timingMode
    stopReason endReason holdReason restReason refreshReason selectionStopReason noReplySource rejectionCode
    sourceClass sourceRiskTier riskClass riskLabels markingIntensity envelopeState warningCodes blockTypes
    trustLevel sensitivity accessScope channelPrivacy retrievalSource compositionalMode budgetMode factType extractionLane
    artifactKind destinationKind resourceKind backend persistenceBackend encryption sttProvider ttsProvider
    ownerFile notification
  `),
  ...shaped(IDENTIFIER, 'principalId caseId cogSecCaseId shardId subagentId operationId adapterId pluginId'),
  ...shaped(MODEL_NAME, `
    failedModel failedProvider nextModel nextProvider backendModel backendApi catalogModel upstreamProvider
  `),
]);

/**
 * Ids that join log lines but can spell out a person, a room or a name someone
 * typed: a private chat's channel is the person's platform id, a room's channel
 * holds the room's name, and session, turn and request ids are built from both.
 * They are printed as the digest the Satellite Hub's log prints, so lines join
 * across processes; a bare UUID names nobody and stays readable.
 *
 * Ids that are accepted back as authority (permits, grants, approvals,
 * confirmations, escalations) are on neither list, nor are a person's platform
 * id (userId, authorId) and message, conversation, wiki page and place ids.
 */
const DIGESTED_ID_KEYS: ReadonlySet<string> = new Set(words(`
  channelId sourceChannelId requestedChannelId guildId satelliteId
  sessionId logicalSessionId ownerSessionId sourceSessionId targetSessionId
  requestId traceId turnId actionId toolCallId auditId noReplyAuditId followUpId pendingFollowUpId
  contactId canonicalContactId peerContactId triggerContactId templateId concernId sidecarId moduleId
  envelopeId candidateId incidentId artifactId chargeRunId chargeRootRunId rootInitiationId
  memoryId sourceMemoryId targetMemoryId oldMemoryId arcId
  episodeId sourceEpisodeId targetEpisodeId consolidatedEpisodeId sourceEpisodeIds candidateEpisodeIds
  localCompanionId initiatedByCompanionId senderCompanionId recipientCompanionId peerCompanionId leaderCompanionId
  reportingCompanionId
`));
const ONE_WORD = /^[^\s[\]]{1,240}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ID_DIGEST = /^sha256:[0-9a-f]{16}$/;

function digestId(id: string): string {
  if (!ONE_WORD.test(id)) return CONTENT_VALUE;
  if (UUID.test(id) || ID_DIGEST.test(id)) return id;
  return `sha256:${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
}

const ERROR_KEY = /^(?:error|err|cause)$|Error$/;
// The underscore tells a code of ours from a single word or a typed name.
const ERROR_CODE = /^(?=.{1,64}$)[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
const ERROR_NAME = /^[A-Z][A-Za-z]{2,47}Error$/;
// `String(error)` puts one class before a colon; a described error starts with all of its classes.
const LEADING_ERROR_NAMES = /^[A-Z][A-Za-z]{2,47}Error(?=:|$)|^(?:[A-Z][A-Za-z]{2,47}Error )+(?=.*\[REDACTED_ERROR_DETAIL\]$)/;
// Five characters; unlike a system code, its class starts with a digit, F, H, P or X.
const SQLSTATE = /^[0-9FHPX][0-9A-Z]{4}$/;
const ERROR_SIGNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\btimed? ?out\b|\bdeadline exceeded\b/i, 'timeout'],
  [/\b(?:aborted|cancell?ed)\b/i, 'cancelled'],
  [/\bconnection[ _](?:closed|lost|refused|reset|terminated)\b|\bsocket hang up\b/i, 'connection_lost'],
  [/\brate[ _]limit(?:ed)?\b|\btoo many requests\b/i, 'rate_limited'],
];

/**
 * What a log may say about an error: the class names it starts with, a system
 * error code or SQLSTATE, the HTTP status and a few known signs. Nothing else is
 * taken from the text, which can quote a prompt, a reply or a file. The result
 * describes itself unchanged, because a record is sanitized once per sink.
 */
function describeErrorText(
  text: string,
  names: readonly string[] = LEADING_ERROR_NAMES.exec(text)?.[0].match(/\w+/g) ?? [],
): string {
  const facts = new Set(names);
  for (const code of text.match(/\bE[A-Z0-9]{2,20}\b/g) ?? []) {
    if (Object.hasOwn(constants.errno, code)) facts.add(code);
  }
  for (const state of text.match(/\bsqlstate_[0-9A-Z]{5}\b/g) ?? []) facts.add(state);
  const status = /\b(?:http|status(?: code)?)[ :=_]{0,3}([1-5]\d{2})\b/i.exec(text)?.[1];
  if (status) facts.add(`http_${status}`);
  for (const [sign, fact] of ERROR_SIGNS) if (sign.test(text)) facts.add(fact);
  return [...facts, ERROR_DETAIL_VALUE].join(' ');
}

/** The error, its causes and its aggregated errors: each once, outermost first. */
function errorChain(entry: unknown, chain: Error[] = []): Error[] {
  if (!(entry instanceof Error) || chain.includes(entry)) return chain;
  chain.push(entry);
  errorChain(entry.cause, chain);
  if (entry instanceof AggregateError) for (const inner of entry.errors) errorChain(inner, chain);
  return chain;
}

function describeError(error: Error): string {
  const chain = errorChain(error);
  const names = chain.map(entry => entry.name).filter(name => ERROR_NAME.test(name));
  const details = chain.map(entry => {
    const { code, status } = entry as { code?: unknown; status?: unknown };
    return [
      typeof code === 'string' ? code.replace(SQLSTATE, 'sqlstate_$&') : '',
      typeof status === 'number' ? `status ${status}` : '',
      entry.message,
    ].join('\n');
  });
  return describeErrorText(details.join('\n'), names);
}

function isOperationalString(key: string, value: string): boolean {
  if (ISO_TIMESTAMP_VALUE.test(value)) return true;
  const strict = STRICT_OPERATIONAL_STRING_VALUES.get(key);
  if (strict) return strict.test(value);
  return OPERATIONAL_STRING_KEY.test(key) && OPERATIONAL_STRING_VALUE.test(value);
}

function truncateDiagnosticText(value: string): string {
  if (value.length <= MAX_DIAGNOSTIC_TEXT_CHARS) return value;
  return `${value.slice(0, MAX_DIAGNOSTIC_TEXT_CHARS - 15)}...[truncated]`;
}

export function isDiagnosticSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key)
    || CAPABILITY_SECRET_KEY_PATTERN.test(key)
    || CAMEL_CAPABILITY_SECRET_KEY_PATTERN.test(key);
}

export function isDiagnosticContentKey(key: string): boolean {
  return CONTENT_KEY_PATTERN.test(key);
}

/**
 * Content keys match by substring (`coveredUpToMessageId`,
 * `ambiguous_source_message_ids`), but a finite number — or a list of them —
 * is a count, id or watermark, never transcript text (d5e0p.18). Strings,
 * objects and mixed lists under content keys stay masked.
 */
function isNumericTelemetryValue(value: unknown): value is number | number[] {
  if (typeof value === 'number') return Number.isFinite(value);
  return Array.isArray(value) && value.every(item => typeof item === 'number' && Number.isFinite(item));
}

export function sanitizeDiagnosticText(input: unknown): string {
  const raw = String(input ?? '').trim().replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
  if (!raw) return '';

  const redacted = redactSecretsInText(raw)
    .replace(/\b(user|assistant)\s+(said|wrote|asked)\s*[:=]\s*.+$/gi, (_match, actor, verb) => `${actor} ${verb}: ${CONTENT_VALUE}`)
    .replace(/\b(private\s+message|message\s+body|conversation|transcript|prompt|response|reply|attachment|filename|content|text)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\n\r;]+)/gi, (_match, label) => `${label}=${CONTENT_VALUE}`);

  return truncateDiagnosticText(redacted);
}

/**
 * Redact credential-shaped values while preserving non-secret text verbatim.
 * Persistence surfaces use this narrower helper so forensic arguments retain
 * useful content without inheriting diagnostic truncation/content removal.
 */
export function redactSecretsInText(input: string): string {
  return input
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${SECRET_VALUE}`)
    .replace(/\b(?:sk|rk|pk|ak|sess|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9._-]{8,}\b/g, SECRET_VALUE)
    .replace(/\b([A-Za-z0-9_-]*(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password|credential|authorization))\s*[:=]\s*(['"]?)[^\s'",}]+/gi, (_match, key) => `${key}=${SECRET_VALUE}`)
    .replace(/(postgres(?:ql)?:\/\/[^:\s/@]+:)[^@\s/]+(@)/gi, `$1${SECRET_VALUE}$2`);
}

export function redactSecretsInValue(value: unknown, key = ''): unknown {
  if (key && (isDiagnosticSecretKey(key) || EXACT_SECRET_KEY_PATTERN.test(key))) {
    return SECRET_VALUE;
  }
  if (typeof value === 'string') return redactSecretsInText(value);
  if (Array.isArray(value)) {
    return value.map(entry => redactSecretsInValue(entry));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .map(([entryKey, entryValue]) => [
          entryKey,
          redactSecretsInValue(entryValue, entryKey),
        ]),
    );
  }
  return value;
}

export function sanitizeDiagnosticValue(value: unknown, key = ''): string | number | boolean | null {
  // These exact telemetry fields describe a response without containing one.
  if (key === 'providerResponseId' && typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value)) {
    return sanitizeDiagnosticText(value);
  }
  if (key === 'providerResponseConflict' && typeof value === 'boolean') return value;
  if (['promptTokens', 'completionTokens', 'totalTokens'].includes(key)
    && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (key && isDiagnosticSecretKey(key)) return SECRET_VALUE;
  if (key && isDiagnosticContentKey(key)) {
    return typeof value === 'number' && isNumericTelemetryValue(value) ? value : CONTENT_VALUE;
  }
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return sanitizeDiagnosticText(value);
  return '[REDACTED_OBJECT]';
}

/** Preserve structured operational facts while excluding credentials and raw bodies. */
export function sanitizeOperationalMetadata(value: unknown): unknown {
  const seen = new WeakSet<object>();
  const visit = (entry: unknown, key = ''): unknown => {
    if (key && (isDiagnosticSecretKey(key) || isDiagnosticContentKey(key))) {
      if (!isDiagnosticSecretKey(key) && Array.isArray(entry) && isNumericTelemetryValue(entry)) return [...entry];
      return sanitizeDiagnosticValue(entry, key);
    }
    if (typeof entry === 'string') {
      if (DIGESTED_ID_KEYS.has(key)) return digestId(entry);
      const isError = ERROR_KEY.test(key);
      const text = sanitizeDiagnosticText(entry);
      if (isError ? ERROR_CODE.test(text) : isOperationalString(key, text)) return text;
      return isError || entry.endsWith(ERROR_DETAIL_VALUE) ? describeErrorText(entry) : CONTENT_VALUE;
    }
    if (entry === null || typeof entry !== 'object') return sanitizeDiagnosticValue(entry, key);
    if (seen.has(entry)) return '[CIRCULAR]';
    seen.add(entry);
    if (entry instanceof Error) return describeError(entry);
    if (Array.isArray(entry)) return entry.map(item => visit(item, key));
    return Object.fromEntries(Object.entries(entry).map(([field, fieldValue]) => [field, visit(fieldValue, field)]));
  };
  return visit(value);
}
