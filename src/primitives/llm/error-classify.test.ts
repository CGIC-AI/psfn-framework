import { describe, expect, it } from 'vitest';
import { classifyLLMError, credentialRejection } from './error-classify.js';
import { ExplicitToolContractError } from './explicit-tool-request.js';

describe('classifyLLMError', () => {
  it('classifies abort errors as non-retryable', () => {
    const error = new Error('The operation was aborted');
    error.name = 'AbortError';

    const result = classifyLLMError(error);
    expect(result.category).toBe('abort');
    expect(result.retryable).toBe(false);
  });

  it('classifies context overflow errors as non-retryable', () => {
    const error = Object.assign(new Error('prompt is too long for the model context window'), {
      status: 413,
    });

    const result = classifyLLMError(error);
    expect(result.category).toBe('context_overflow');
    expect(result.retryable).toBe(false);
    expect(result.statusCode).toBe(413);
  });

  it('classifies the coding-plan message-role 400 as a retryable endpoint contract failure', () => {
    const error = Object.assign(
      new Error('400 {"error":{"code":"1214","message":"The messages parameter is illegal"}}'),
      { status: 400 },
    );

    const result = classifyLLMError(error);
    expect(result.category).toBe('endpoint_message_role');
    expect(result.retryable).toBe(true);
    expect(result.statusCode).toBe(400);
  });

  it('classifies the coding-plan message-role rejection by body code alone', () => {
    const error = Object.assign(new Error('400 Bad Request: {"code": "1214"}'), { status: 400 });

    const result = classifyLLMError(error);
    expect(result.category).toBe('endpoint_message_role');
    expect(result.retryable).toBe(true);
  });

  it('still classifies a genuine context-overflow 400 as non-retryable', () => {
    const error = Object.assign(new Error('input is too long: maximum context length exceeded'), {
      status: 400,
    });

    const result = classifyLLMError(error);
    expect(result.category).toBe('context_overflow');
    expect(result.retryable).toBe(false);
  });

  it('does not match the message-role rule without the vendor signature', () => {
    const error = Object.assign(new Error('400 something else entirely'), { status: 400 });

    const result = classifyLLMError(error);
    expect(result.category).toBe('context_overflow');
    expect(result.retryable).toBe(false);
  });

  it('classifies rate limit errors as retryable', () => {
    const error = Object.assign(new Error('429 too many requests'), {
      statusCode: 429,
    });

    const result = classifyLLMError(error);
    expect(result.category).toBe('rate_limit');
    expect(result.retryable).toBe(true);
    expect(result.statusCode).toBe(429);
  });

  it('classifies payment-required errors as explicit and non-retryable', () => {
    const error = Object.assign(new Error('insufficient provider credits'), {
      response: { status: 402 },
    });

    const result = classifyLLMError(error);
    expect(result.category).toBe('payment_required');
    expect(result.retryable).toBe(false);
    expect(result.statusCode).toBe(402);
  });

  it('preserves payment-required truth when an outer gateway reports 500', () => {
    const error = Object.assign(
      new Error('OpenRouter 402: requested completion exceeds the credits this account can afford'),
      { status: 500 },
    );

    const result = classifyLLMError(error);
    expect(result.category).toBe('payment_required');
    expect(result.retryable).toBe(false);
    expect(result.statusCode).toBe(500);
  });

  it.each([
    '402 This request requires more credits, or fewer max_tokens. You requested up to 64000 tokens, but can only afford 1200.',
    '402: {"message":"This request requires more credits, or fewer max_tokens.","code":402}',
    '402 status code (no body)',
    'OpenAI API error (402): 402 status code (no body)',
    'Azure OpenAI API error (402): {"message":"This request requires more credits, or fewer max_tokens."}',
  ])('names a lack of credit that is only in the text and lets the next candidate try: %s', (message) => {
    expect(classifyLLMError(new Error(message))).toEqual({
      category: 'payment_required',
      retryable: true,
      statusCode: 402,
    });
  });

  it.each([
    '400 something else entirely',
    '413 status code (no body)',
    '422 status code (no body)',
    '503 upstream unavailable',
    'OpenAI API error (400): something else entirely',
    'the body of the answer names 402 somewhere',
    '4020 status code (no body)',
  ])('leaves every other text without a status field to the next candidate: %s', (message) => {
    expect(classifyLLMError(new Error(message))).toEqual({ category: 'unknown', retryable: true });
  });

  it('classifies timeout errors as retryable', () => {
    const error = Object.assign(new Error('request timed out'), {
      code: 'ETIMEDOUT',
    });

    const result = classifyLLMError(error);
    expect(result.category).toBe('timeout');
    expect(result.retryable).toBe(true);
  });

  it('classifies unreachable backend connection errors as retryable connectivity failures', () => {
    const error = Object.assign(
      new Error(
        '500 litellm.InternalServerError: OpenAIException - Connection error. '
        + 'Cannot connect to host 192.168.1.43:8000 ssl:default '
        + "[Connect call failed ('192.168.1.43', 8000)]",
      ),
      { status: 500 },
    );

    const result = classifyLLMError(error);
    expect(result.category).toBe('connection_unavailable');
    expect(result.retryable).toBe(true);
    expect(result.statusCode).toBe(500);
  });

  it('classifies auth errors as retryable', () => {
    const error = Object.assign(new Error('unauthorized'), {
      status: 401,
    });

    const result = classifyLLMError(error);
    expect(result.category).toBe('auth');
    expect(result.retryable).toBe(true);
    expect(result.statusCode).toBe(401);
  });

  it('recognises a provider refusing the slot credential, not per-request refusals (6lkdw)', () => {
    expect(credentialRejection(Object.assign(new Error('unauthorized'), { status: 401 })))
      .toEqual({ httpStatus: 401 });
    // The stream path carries pi-ai's raw "<status> <body>" text with no structured status.
    expect(credentialRejection(new Error('403 {"error":{"type":"permission_denied"}}')))
      .toEqual({ httpStatus: 403 });
    expect(credentialRejection(Object.assign(
      new Error('LLM provider error from openrouter/x: 403 Your chosen model requires moderation and your input was flagged'),
      { status: 403 },
    ))).toBeUndefined();
    expect(credentialRejection(Object.assign(new Error('429 rate limit'), { status: 429 }))).toBeUndefined();
    expect(credentialRejection(Object.assign(new Error('403 insufficient credits'), { status: 403 }))).toBeUndefined();
    expect(credentialRejection(new Error('upstream said 403 somewhere in the body'))).toBeUndefined();
  });

  it('classifies empty provider responses as retryable', () => {
    const result = classifyLLMError(
      new Error('LLM response from litellm/ChatGPTN contained no text or tool calls'),
    );

    expect(result.category).toBe('empty_response');
    expect(result.retryable).toBe(true);
  });

  it('classifies provider template artifacts as retryable empty responses', () => {
    const result = classifyLLMError(
      new Error('LLM response from litellm/ChatGPTN began with provider template artifact <｜begin▁of▁sentence｜>'),
    );

    expect(result.category).toBe('empty_response');
    expect(result.retryable).toBe(true);
  });

  it('classifies a forced-tool violation as a retryable model incompatibility', () => {
    const result = classifyLLMError(
      new ExplicitToolContractError(
        'Provider violated explicit tool contract: expected exactly one "memory" call, received []',
      ),
    );

    expect(result.category).toBe('tool_contract_incompatible');
    expect(result.retryable).toBe(true);
  });

  it('defaults to unknown for unmatched errors', () => {
    const result = classifyLLMError(new Error('something odd happened'));
    expect(result.category).toBe('unknown');
    expect(result.retryable).toBe(true);
  });
});
