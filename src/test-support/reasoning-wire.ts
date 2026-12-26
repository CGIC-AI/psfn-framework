import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { CanonicalModelRegistry, ModelRegistryCapabilityMetadata } from '../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../system/config/runtime-config-contracts.js';
import { normalizeCanonicalModelRegistry } from '../system/settings/schema-model-registry.js';
import fixture from './fixtures/reasoning-wire.json' with { type: 'json' };

/**
 * Shared provider-wire fixtures for reasoning-effort tests: a two-slot
 * OpenRouter registry (glm-5 chat, deepseek-v3.2 background/memory), a
 * substrate config over it, and a fetch stub that captures every provider
 * request body as sent. Only the network is stubbed; LLMClient, routing and
 * pi-ai run for real. The fixture values live in fixtures/reasoning-wire.json.
 */

export function reasoningWireRegistry(
  primary: { model?: string; tuning?: Record<string, unknown> } = {},
): CanonicalModelRegistry {
  const registry = structuredClone(fixture.registry) as CanonicalModelRegistry;
  return {
    ...registry,
    models: registry.models.map(model => (model.id === 'primary'
      ? {
        ...model,
        identity: { ...model.identity, model: primary.model ?? model.identity.model },
        tuning: { ...model.tuning, ...primary.tuning },
      }
      : model)),
  };
}

/** The OpenRouter credential the wire config sends; built by the test (host custody stays out of core). */
export type ReasoningWireCredentials = Partial<Pick<SubstrateConfig, 'openRouterApiKeyRef'>>
  & Pick<SubstrateConfig, 'credentialVault'>;

/** A substrate config over the wire registry; the caller removes `dataDir` (returned in the config). */
export function makeReasoningWireConfig(
  credentials: ReasoningWireCredentials,
  overrides: Partial<SubstrateConfig> = {},
): SubstrateConfig {
  const dataDir = overrides.dataDir ?? mkdtempSync(join(tmpdir(), 'reasoning-wire-'));
  return {
    ...fixture.config,
    ...credentials,
    dataDir,
    databasePath: join(dataDir, 'test.db'),
    modelRegistry: reasoningWireRegistry(),
    ...overrides,
  } as SubstrateConfig;
}

/**
 * A z.ai coding-plan glm-5.3 card as an owner writes it (fixture `zai`),
 * normalized through the real models.json schema. `capabilities` replaces the
 * card's capabilities when given, e.g. to drop the level map.
 */
export function zaiReasoningWireRegistry(
  capabilities?: ModelRegistryCapabilityMetadata,
): CanonicalModelRegistry {
  const registry = structuredClone(fixture.zai.registry) as unknown as CanonicalModelRegistry;
  return normalizeCanonicalModelRegistry({
    ...registry,
    models: registry.models.map(model => (capabilities ? { ...model, capabilities } : model)),
  }, 'zaiReasoningWireRegistry');
}

/** The z.ai provider's key, as the test's credential vault holds it. */
export const ZAI_WIRE_KEY_ENV = fixture.zai.providerRegistry.providers[0]!.apiKeyRef.envName;

/** A substrate config routing every purpose to the z.ai card; the caller removes `dataDir`. */
export function makeZaiReasoningWireConfig(
  credentials: Pick<SubstrateConfig, 'credentialVault'>,
  overrides: Partial<SubstrateConfig> = {},
): SubstrateConfig {
  return makeReasoningWireConfig(credentials, {
    ...fixture.zai.config,
    providerRegistry: structuredClone(fixture.zai.providerRegistry) as SubstrateConfig['providerRegistry'],
    modelRegistry: zaiReasoningWireRegistry(),
    ...overrides,
  });
}

export interface WireReply {
  /** The answer as one delta, or in parts: one delta each, sent when the source yields it. */
  content: string | readonly string[] | AsyncIterable<string>;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens?: number;
  /** Streamed as `reasoning_content` deltas before the answer (z.ai's thinking field). */
  reasoningContent?: string;
  /** Asked for after the answer; the turn runs the tool and requests again with what it returned. */
  toolCall?: { name: string; arguments: Record<string, unknown> };
}

async function* sseFrames(reply: WireReply): AsyncGenerator<string> {
  const frame = (event: object) => `data: ${JSON.stringify({ id: 'gen-1', ...event })}\n\n`;
  if (reply.reasoningContent !== undefined) {
    yield frame({ choices: [{ index: 0, delta: { reasoning_content: reply.reasoningContent }, finish_reason: null }] });
  }
  for await (const content of typeof reply.content === 'string' ? [reply.content] : reply.content) {
    yield frame({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
  }
  if (reply.toolCall) {
    const { name, arguments: parameters } = reply.toolCall;
    yield frame({
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(parameters) } }] },
        finish_reason: null,
      }],
    });
  }
  yield frame({
    choices: [{ index: 0, delta: {}, finish_reason: reply.toolCall ? 'tool_calls' : 'stop' }],
    usage: {
      prompt_tokens: reply.promptTokens,
      completion_tokens: reply.completionTokens,
      total_tokens: reply.promptTokens + reply.completionTokens,
      ...(reply.reasoningTokens !== undefined
        ? { completion_tokens_details: { reasoning_tokens: reply.reasoningTokens } }
        : {}),
    },
  });
  yield 'data: [DONE]\n\n';
}

function sseBody(reply: WireReply, signal: AbortSignal | undefined): ReadableStream<Uint8Array> {
  const frames = sseFrames(reply);
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
    async pull(controller) {
      const next = await frames.next();
      if (signal?.aborted) return;
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
  });
}

/**
 * Stub only the network: every provider request body is captured as sent.
 * `reply` shapes each response (default: a one-token "ok"); `onRequest` runs
 * before it is answered, e.g. to advance a fake clock by the call's duration;
 * `latencyMs` holds the answer back on a timer, as a slow provider would. An
 * answer ends with the request that is called off.
 */
export function captureWire(options: {
  reply?: (index: number, body: Record<string, unknown>) => WireReply;
  onRequest?: (index: number, body: Record<string, unknown>) => void;
  latencyMs?: number;
} = {}): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: unknown; signal?: AbortSignal }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const index = bodies.length;
    bodies.push(body);
    options.onRequest?.(index, body);
    if (options.latencyMs !== undefined) {
      await new Promise(resolve => setTimeout(resolve, options.latencyMs));
    }
    const reply = options.reply?.(index, body) ?? { content: 'ok', promptTokens: 3, completionTokens: 1 };
    return new Response(sseBody(reply, init?.signal), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }));
  return bodies;
}
