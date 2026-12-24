import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  isDiagnosticSecretKey,
  redactSecretsInText,
  redactSecretsInValue,
  sanitizeDiagnosticValue,
  sanitizeOperationalMetadata,
} from './redaction.js';

describe('shared secret redaction', () => {
  it('recognizes compound diagnostic keys without broadening generic diagnostics', () => {
    expect(isDiagnosticSecretKey('openaiApiKey')).toBe(true);
    expect(isDiagnosticSecretKey('db_password_file')).toBe(true);
    expect(isDiagnosticSecretKey('initiation_permit')).toBe(true);
    expect(isDiagnosticSecretKey('roleGrantId')).toBe(true);
    expect(isDiagnosticSecretKey('grant_digest')).toBe(true);
    expect(isDiagnosticSecretKey('csrfToken')).toBe(true);
    expect(isDiagnosticSecretKey('x-psfn-csrf')).toBe(true);
    expect(isDiagnosticSecretKey('x-psfn-escalation-grant')).toBe(true);
    expect(isDiagnosticSecretKey('code')).toBe(false);
    expect(isDiagnosticSecretKey('sessionId')).toBe(false);
    expect(isDiagnosticSecretKey('permitOutcome')).toBe(false);
    expect(isDiagnosticSecretKey('permittedDestinations')).toBe(false);
    expect(isDiagnosticSecretKey('escalationDecision')).toBe(false);
  });

  it('redacts secret-shaped text without truncating safe forensic content', () => {
    const safe = 'x'.repeat(400);
    expect(redactSecretsInText(safe)).toBe(safe);
    expect(redactSecretsInText('Bearer abc.def.ghi')).toBe('Bearer [REDACTED_SECRET]');
    expect(redactSecretsInText('ghp_1234567890abcdef')).toBe('[REDACTED_SECRET]');
  });

  it('recursively redacts secret keys and secret-shaped generic values', () => {
    expect(redactSecretsInValue({
      action: 'connect',
      openaiApiKey: 'sk-live-compound-secret',
      code: 'oauth-secret-code',
      nested: {
        header: 'Bearer nested-value-secret',
        value: 'ghp_1234567890abcdef',
        safe: 'keep-me',
      },
    })).toEqual({
      action: 'connect',
      openaiApiKey: '[REDACTED_SECRET]',
      code: '[REDACTED_SECRET]',
      nested: {
        header: 'Bearer [REDACTED_SECRET]',
        value: '[REDACTED_SECRET]',
        safe: 'keep-me',
      },
    });
  });

  it('keeps machine-shaped denial codes and principal ids but redacts free-text variants', () => {
    expect(sanitizeOperationalMetadata({
      reasonCode: 'request_body_forbidden',
      principalId: 'principal-a',
      reason: 'private denial reason',
    })).toEqual({
      reasonCode: 'request_body_forbidden',
      principalId: 'principal-a',
      reason: '[REDACTED_CONTENT]',
    });
    expect(sanitizeOperationalMetadata({ reason: 'already_present' })).toEqual({ reason: 'already_present' });
    expect(sanitizeOperationalMetadata({
      reasonCode: 'private reason must not be captured',
      principalId: 'person@example.test',
      toString: 'not-a-shape-rule',
    })).toEqual({
      reasonCode: '[REDACTED_CONTENT]',
      principalId: '[REDACTED_CONTENT]',
      toString: '[REDACTED_CONTENT]',
    });
  });
});

describe('facts an operator needs from a log line', () => {
  it('keeps the ids, codes and model names that place a failure', () => {
    const line = {
      turnId: '01990000-0000-7000-8000-0000000000a1', contactId: '01990000-0000-7000-8000-0000000000c1',
      caseId: 'cogsec_inline_0123456789abcdef', shardId: 'shard-00000000-0000-4000-8000-0000000000d1', adapterId: 'discord',
      originStage: 'free_time.chooser', callType: 'background', errorCategory: 'empty_response', method: 'llm.chat',
      failedModel: 'example/model-v4.1-flash', nextProvider: 'openrouter', ownerFile: 'models.json',
      reason: 'turn-start', skippedReason: 'weighted_thought:curiosity', riskLabels: ['prompt_injection'],
      nextRunAt: '2026-09-13T12:28:00.000Z',
    };
    expect(sanitizeOperationalMetadata(line)).toEqual(line);
  });

  it('prints an id that can spell out a person, a room or a typed name as a digest that still joins lines', () => {
    const line = {
      channelId: 'telegram:555000111', sourceChannelId: 'external:signal:+15555550123', requestedChannelId: 'companion-room:example-bedroom',
      sessionId: '555000111#2026_9_13_1', logicalSessionId: 'api:operator:example-surprise-party', traceId: 'telegram:555000111:42',
      requestId: 'automata-bus-review:555000111#2026_9_13_1:post_turn_appraisal:1:attempt', actionId: 'follow-up:555000111:1',
      contactId: '15555550123', templateId: 'example-surprise-party', satelliteId: 'example-bedroom-pi',
      sourceEpisodeIds: ['example-first-walk', 'example-first-snow'],
    };
    const digest = (id: string) => `sha256:${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
    const printed = sanitizeOperationalMetadata(line);
    expect(printed).toEqual(Object.fromEntries(Object.entries(line)
      .map(([key, id]) => [key, Array.isArray(id) ? id.map(digest) : digest(id)])));
    expect(sanitizeOperationalMetadata(printed)).toEqual(printed);
  });

  it('hides prose and names under those same keys, and ids that grant something or name someone', () => {
    const hidden = {
      channelId: 'the family channel', reason: 'because the reply was private', stage: 'she was sad', failedModel: 'a b',
      errorCategory: 'person@example.test', skippedReason: 'Private', ownerFile: '/home/example/models.json',
      approvalId: 'approval-a', confirmationId: 'confirmation-a', escalationId: 'escalation-a', userId: '4812', authorId: '4812',
      documentId: 'surgery-plan', placeId: 'bedroom', title: 'diary', type: 'diary', target: 'person-a', name: 'person-a',
    };
    expect(sanitizeOperationalMetadata(hidden))
      .toEqual(Object.fromEntries(Object.keys(hidden).map(key => [key, '[REDACTED_CONTENT]'])));
  });

  it('describes an error by its kind and none of its text, the same after every sink', () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432 private-host'), { code: 'ECONNREFUSED' });
    const described = sanitizeOperationalMetadata({
      error: new TypeError('fetch failed for "private words"', { cause }),
      lastError: 'PostgresError: connection terminated while saving "private words"',
      err: 'Provider answered HTTP 429: private words',
      providerError: 'The request timed out and was aborted: private words',
      failures: [new AggregateError([new RangeError('private words')], 'private words')],
      cause: 'read_failed',
      parseError: 'EVERY PRIVATE WORD',
    });
    expect(described).toEqual({
      error: 'TypeError ECONNREFUSED [REDACTED_ERROR_DETAIL]',
      lastError: 'PostgresError connection_lost [REDACTED_ERROR_DETAIL]',
      err: 'http_429 [REDACTED_ERROR_DETAIL]',
      providerError: 'timeout cancelled [REDACTED_ERROR_DETAIL]',
      failures: ['AggregateError RangeError [REDACTED_ERROR_DETAIL]'],
      cause: 'read_failed',
      parseError: '[REDACTED_ERROR_DETAIL]',
    });
    expect(sanitizeOperationalMetadata(described)).toEqual(described);
  });

  it('takes a word of an error text for a code or a class name only in the form our own source writes', () => {
    const hidden = {
      error: 'sk-invented-for-this-test', err: 'sk_invented_for_this_test', cause: 'token:expired',
      lastError: 'example-surprise-party', saveError: 'example', loadError: 'ExampleIsIllError TellNobodyError and more',
    };
    const described = sanitizeOperationalMetadata(hidden);
    expect(described).toEqual(Object.fromEntries(Object.keys(hidden).map(key => [key, '[REDACTED_ERROR_DETAIL]'])));
    expect(sanitizeOperationalMetadata(described)).toEqual(described);
  });

  it('names every class of a long cause chain, the same after every sink', () => {
    const names = ['FirstError', 'SecondError', 'ThirdError', 'FourthError', 'FifthError', 'SixthError'];
    const error = names.reduceRight<Error | undefined>((cause, name) => Object.assign(new Error('private words', { cause }), { name }), undefined);
    const described = sanitizeOperationalMetadata({ error });
    expect(described).toEqual({ error: `${names.join(' ')} [REDACTED_ERROR_DETAIL]` });
    expect(sanitizeOperationalMetadata(described)).toEqual(described);
  });

  it('names the SQLSTATE of a database error, and leaves a system code a system code', () => {
    const described = sanitizeOperationalMetadata({
      error: Object.assign(new Error('duplicate key value violates "private words"'), { name: 'error', code: '23505' }),
      saveError: new Error('private words', { cause: Object.assign(new Error('private words'), { code: '57P01' }) }),
      err: Object.assign(new Error('private words'), { code: 'EPIPE' }),
      lastError: 'private words 23505',
    });
    expect(described).toEqual({
      error: 'sqlstate_23505 [REDACTED_ERROR_DETAIL]',
      saveError: 'sqlstate_57P01 [REDACTED_ERROR_DETAIL]',
      err: 'EPIPE [REDACTED_ERROR_DETAIL]',
      lastError: '[REDACTED_ERROR_DETAIL]',
    });
    expect(sanitizeOperationalMetadata(described)).toEqual(described);
  });

  it('hides a value the secret filter changes, the same after every sink', () => {
    const printed = sanitizeOperationalMetadata({ reason: 'token:expired', status: 'Bearer example.credential' });
    expect(printed).toEqual({ reason: '[REDACTED_CONTENT]', status: '[REDACTED_CONTENT]' });
    expect(sanitizeOperationalMetadata(printed)).toEqual(printed);
  });

  it('finishes on an error that is its own cause', () => {
    const error = new RangeError('private words');
    error.cause = error;
    expect(sanitizeOperationalMetadata({ error })).toEqual({ error: 'RangeError [REDACTED_ERROR_DETAIL]' });
  });
});

describe('numeric telemetry under content-shaped keys (d5e0p.18)', () => {
  it('keeps numbers and numeric lists while masking string content under the same keys', () => {
    expect(sanitizeOperationalMetadata({
      coveredUpToMessageId: 4812,
      sourceMessageIds: [4801, 4802, 4810],
      ambiguousSpeakerSkipReasons: { ambiguous_source_message_ids: 3, unattributed_turn: 1 },
      messageCount: 0,
      text: 'private memory text',
      lastMessage: 'private transcript line',
      messageIds: ['discord-message-id'],
      mixedMessageIds: [12, 'private text'],
      content: { body: 'private body' },
      badMessageId: Number.NaN,
    })).toEqual({
      coveredUpToMessageId: 4812,
      sourceMessageIds: [4801, 4802, 4810],
      ambiguousSpeakerSkipReasons: { ambiguous_source_message_ids: 3, unattributed_turn: 1 },
      messageCount: 0,
      text: '[REDACTED_CONTENT]',
      lastMessage: '[REDACTED_CONTENT]',
      messageIds: '[REDACTED_CONTENT]',
      mixedMessageIds: '[REDACTED_CONTENT]',
      content: '[REDACTED_CONTENT]',
      badMessageId: '[REDACTED_CONTENT]',
    });
  });

  it('keeps numeric diagnostic context and still masks secrets that happen to be numeric', () => {
    expect(sanitizeDiagnosticValue(4812, 'coveredUpToMessageId')).toBe(4812);
    expect(sanitizeDiagnosticValue('4812', 'coveredUpToMessageId')).toBe('[REDACTED_CONTENT]');
    expect(sanitizeDiagnosticValue(123456, 'password')).toBe('[REDACTED_SECRET]');
    expect(sanitizeOperationalMetadata({ secretMessageIds: [1, 2] })).toEqual({ secretMessageIds: '[REDACTED_SECRET]' });
  });
});
