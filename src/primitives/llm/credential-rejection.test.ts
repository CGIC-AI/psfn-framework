import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelRegistryEntry } from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { LLMClient } from './client.js';
import { DEFAULT_CREDENTIAL_REJECTED_DEMOTION_MS, type CredentialRejectedEvent } from './fallback.js';

/**
 * psfn-framework-6lkdw: a slot whose provider refuses the KEY (the soak's kimi
 * answering every call 403 permission_denied) must not keep being dialled as a
 * fallback, must not replace the healthy model's real failure as the caller's
 * error, and must be reported once per observation as a content-free event.
 *
 * Real LLMClient, real pi-ai provider runtime and OpenAI SDK; only the network
 * (global fetch) is stubbed, answering per requested model.
 */

const HEALTHY = 'vendor/healthy-model';
const DEAD_KEY = 'vendor/dead-key-model';

type WireBehavior = 'ok' | 'unavailable' | 'forbidden';

function entry(id: string, model: string, primary: boolean): ModelRegistryEntry {
  return {
    id,
    identity: { provider: 'openrouter', model, source: { type: 'openrouter' } },
    purposes: [{ purpose: 'background', primary }, { purpose: 'chat', primary }],
    capabilities: { maxOutputTokens: 1024, contextWindow: 128_000 },
  };
}

function completionBody(model: string): string {
  return JSON.stringify({
    id: 'chatcmpl-6lkdw',
    object: 'chat.completion',
    created: 0,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: `answer from ${model}` }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
  });
}

function sseBody(model: string): string {
  const chunks = [
    { id: 'chatcmpl-6lkdw', model, choices: [{ index: 0, delta: { role: 'assistant', content: `answer from ${model}` }, finish_reason: null }] },
    { id: 'chatcmpl-6lkdw', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } },
  ];
  return `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}`).join('\n\n')}\n\ndata: [DONE]\n\n`;
}

describe('LLMClient routing around a refused credential (6lkdw)', () => {
  let dataDir: string;
  const behavior = new Map<string, WireBehavior>();
  const dialled: string[] = [];

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'psfn-credential-rejection-'));
    behavior.clear();
    dialled.length = 0;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-28T12:00:00Z'));
    vi.stubEnv('OPENROUTER_API_KEY', 'test-only-key');
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; stream?: boolean };
      const model = body.model ?? '';
      dialled.push(model);
      switch (behavior.get(model)) {
        case 'ok':
          return body.stream
            ? new Response(sseBody(model), { status: 200, headers: { 'content-type': 'text/event-stream' } })
            : new Response(completionBody(model), { status: 200, headers: { 'content-type': 'application/json' } });
        case 'forbidden':
          return Response.json(
            { error: { type: 'permission_denied', message: 'The API key does not have access' } },
            { status: 403 },
          );
        case 'unavailable':
          return Response.json({ error: { message: 'upstream unavailable' } }, { status: 503 });
        default:
          throw new Error(`unexpected model dialled: ${model}`);
      }
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function client(events: CredentialRejectedEvent[]): LLMClient {
    const config = {
      primaryModel: HEALTHY,
      primaryProvider: 'openrouter',
      primaryMaxTokens: 1024,
      openRouterApiBaseUrl: 'http://provider.test/v1',
      defaultContextWindow: 128_000,
      dataDir,
      retryMaxAttempts: 0,
      modelRegistry: {
        schemaVersion: 1,
        models: [entry('healthy', HEALTHY, true), entry('dead-key', DEAD_KEY, false)],
      },
    } as unknown as SubstrateConfig;
    return new LLMClient(config, { onCredentialRejected: event => events.push(event) });
  }

  const context = { systemPrompt: 'system', messages: [{ role: 'user' as const, content: 'hello' }] };

  it.each(['complete', 'stream'] as const)(
    '%s: demotes the refused slot, surfaces the healthy model failure, and recovers a rotated key',
    async (method) => {
      const events: CredentialRejectedEvent[] = [];
      const llm = client(events);
      const call = () => method === 'complete'
        ? llm.complete(context, 'background', { disableRetry: true })
        : llm.stream(context);

      // First failure of the healthy model walks to the dead key once: that is
      // how the refusal is learned, and it is reported exactly once.
      behavior.set(HEALTHY, 'unavailable');
      behavior.set(DEAD_KEY, 'forbidden');
      await expect(call()).rejects.toThrow(/403/);
      expect(dialled).toEqual([HEALTHY, DEAD_KEY]);
      expect(events).toEqual([{
        purpose: method === 'complete' ? 'background' : 'chat',
        provider: 'openrouter',
        model: DEAD_KEY,
        httpStatus: 403,
        demotedUntilMs: Date.now() + DEFAULT_CREDENTIAL_REJECTED_DEMOTION_MS,
      }]);
      expect(JSON.stringify(events)).not.toContain('does not have access');

      // While demoted, the dead key is not dialled and the caller sees the
      // healthy model's own failure instead of the 403.
      dialled.length = 0;
      const second = await call().then(() => undefined, (error: unknown) => error as Error);
      expect(second?.message).toMatch(/503|unavailable/);
      expect(second?.message).not.toMatch(/403/);
      expect(dialled).toEqual([HEALTHY]);
      expect(events).toHaveLength(1);

      // The healthy model serves normally.
      dialled.length = 0;
      behavior.set(HEALTHY, 'ok');
      await expect(call()).resolves.toMatchObject({ content: `answer from ${HEALTHY}` });
      expect(dialled).toEqual([HEALTHY]);

      // After the demotion window the slot is probed again; a rotated key
      // serves and clears the demotion without a restart.
      vi.setSystemTime(Date.now() + DEFAULT_CREDENTIAL_REJECTED_DEMOTION_MS + 1);
      dialled.length = 0;
      behavior.set(HEALTHY, 'unavailable');
      behavior.set(DEAD_KEY, 'ok');
      await expect(call()).resolves.toMatchObject({ content: `answer from ${DEAD_KEY}` });
      expect(dialled).toEqual([HEALTHY, DEAD_KEY]);
      expect(events).toHaveLength(1);
    },
  );

  it('keeps probing a refused slot that is the only candidate, reporting each refusal', async () => {
    const events: CredentialRejectedEvent[] = [];
    const llm = client(events);
    behavior.set(HEALTHY, 'forbidden');
    behavior.set(DEAD_KEY, 'forbidden');

    await expect(llm.complete(context, 'background', { disableRetry: true })).rejects.toThrow(/403/);
    dialled.length = 0;
    await expect(llm.complete(context, 'background', { disableRetry: true })).rejects.toThrow(/403/);
    // Every candidate is demoted, so both are probed in expiry order and the
    // caller gets the provider's own refusal rather than a synthetic error.
    expect(dialled).toEqual([HEALTHY, DEAD_KEY]);
    expect(events.map(event => event.model)).toEqual([HEALTHY, DEAD_KEY, HEALTHY, DEAD_KEY]);
  });
});
