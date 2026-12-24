// ── Provider Wire Fixtures ──
// Runs the real pi runtime against an in-process `fetch`, so a test reads each request
// exactly as it would have left the gateway: real URL, real headers, real JSON body.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { envCredential, type CredentialVaultPort } from '../../shared/contracts/credential-contracts.js';
import type { CanonicalModelRegistry } from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';

const KEY_ENV = 'PSFN_PROVIDER_WIRE_TEST_KEY';
const VAULT: Pick<CredentialVaultPort, 'resolveOptional'> = {
  resolveOptional: ({ envName }) => (envName === KEY_ENV ? 'wire-test-key' : undefined),
};

export interface ProviderWireRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

type ProviderReply = (request: ProviderWireRequest) => Response;

/** One OpenAI-compatible chunk per delta, then the finish reason with usage. */
export function chatCompletionStream(
  deltas: readonly Record<string, unknown>[],
  finishReason = 'stop',
): Response {
  const chunk = (delta: Record<string, unknown>, finish: string | null) => `data: ${JSON.stringify({
    id: 'chatcmpl-wire-test',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'wire-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } } : {}),
  })}\n\n`;
  return new Response(
    `${deltas.map(delta => chunk(delta, null)).join('')}${chunk({}, finishReason)}data: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

/** Records every provider request of the current test. `reply` can be replaced per test. */
export function useProviderWire(): { requests: ProviderWireRequest[]; reply: ProviderReply; dataDir: string } {
  const wire = { requests: [] as ProviderWireRequest[], reply: undefined as unknown as ProviderReply, dataDir: '' };
  beforeEach(() => {
    wire.dataDir = mkdtempSync(join(tmpdir(), 'psfn-provider-wire-'));
    wire.requests.length = 0;
    wire.reply = () => chatCompletionStream([{ role: 'assistant', content: 'ok' }]);
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const recorded = {
        url: request.url,
        headers: Object.fromEntries(request.headers),
        body: await request.json() as Record<string, unknown>,
      };
      wire.requests.push(recorded);
      return wire.reply(recorded);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(wire.dataDir, { recursive: true, force: true });
  });
  return wire;
}

/**
 * A gateway config whose models are reached through OpenRouter with a vault-held test key, the way
 * providers.seed.json sets it up. Without `openRouterApiBaseUrl` pi's own catalogue entry is dispatched.
 */
export function openRouterWireConfig(
  dataDir: string,
  models: CanonicalModelRegistry['models'],
): SubstrateConfig {
  return {
    dataDir,
    databasePath: join(dataDir, 'test.db'),
    defaultContextWindow: 128_000,
    retryMaxAttempts: 0,
    retryBaseDelayMs: 0,
    openRouterApiBaseUrl: 'https://openrouter.ai/api/v1',
    openRouterApiKeyRef: envCredential(KEY_ENV),
    credentialVault: VAULT,
    modelRegistry: { schemaVersion: 1, models },
  } as unknown as SubstrateConfig;
}
