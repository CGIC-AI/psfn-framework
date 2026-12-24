const SECRET_VALUE = '[REDACTED_SECRET]';
const CONTENT_VALUE = '[REDACTED_CONTENT]';
const MAX_DIAGNOSTIC_TEXT_CHARS = 240;

const SECRET_KEY_PATTERN = /(?:authorization|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password|credential|private[_-]?key)/i;
const CAPABILITY_SECRET_KEY_PATTERN = /(?:^|[_-])(?:permit(?:[_-]?(?:id|token))?|grant[_-]?(?:id|digest)|csrf(?:[_-]?token)?)(?:$|[_-])|^x-psfn-(?:csrf|escalation(?:-grant)?)$/i;
const CAMEL_CAPABILITY_SECRET_KEY_PATTERN = /(?:Permit(?:Id|Token)?|Grant(?:Id|Digest)|Csrf(?:Token)?)$|^(?:permit(?:Id|Token)?|grant(?:Id|Digest)|csrf(?:Token)?)$/;
const EXACT_SECRET_KEY_PATTERN = /^(?:auth|code|key|session|sig|signature)$/i;
const CONTENT_KEY_PATTERN = /(?:content|conversation|message|messages|prompt|response|transcript|utterance|delta|partialresult|body|text|attachment|filename|filepath|originalname|excerpt)/i;
const OPERATIONAL_STRING_KEY = /^(?:requestId|correlationId|companionId|runId|jobId|receiptId|proposalId|taskId|routeId|siteId|eventId|providerResponseId|provider|backendProvider|servingProvider|model|modelSlot|slotKey|component|status|state|phase|action|outcome|code|errorName|toolName|process|source|timestamp|finishReason|purpose|digest|blockedBy)$/;
const OPERATIONAL_STRING_VALUE = /^[a-zA-Z0-9][a-zA-Z0-9._:/+ -]{0,127}$/;
// Fields that are sometimes free text elsewhere are retained only in a strict
// machine shape: snake_case denial codes and spaceless, non-email principal ids.
const STRICT_OPERATIONAL_STRING_VALUES: ReadonlyMap<string, RegExp> = new Map([
  ['reasonCode', /^[a-z][a-z0-9_]{0,63}$/],
  ['reason', /^[a-z][a-z0-9_]{0,63}$/],
  ['principalId', /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/],
]);

function isOperationalString(key: string, value: string): boolean {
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
    if (typeof entry === 'string') return isOperationalString(key, entry)
      ? sanitizeDiagnosticText(entry) : CONTENT_VALUE;
    if (entry === null || typeof entry !== 'object') return sanitizeDiagnosticValue(entry, key);
    if (seen.has(entry)) return '[CIRCULAR]';
    seen.add(entry);
    if (entry instanceof Error) {
      return {
        name: ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'URIError', 'AggregateError', 'AbortError', 'TimeoutError'].includes(entry.name) ? entry.name : 'Error',
        summary: '[REDACTED_ERROR_DETAIL]',
        ...(entry.cause !== undefined ? { cause: visit(entry.cause) } : {}),
        ...(entry instanceof AggregateError ? { errors: visit(entry.errors) } : {}),
      };
    }
    if (Array.isArray(entry)) return entry.map(item => visit(item, key));
    return Object.fromEntries(Object.entries(entry).map(([field, fieldValue]) => [field, visit(fieldValue, field)]));
  };
  return visit(value);
}
