import { fromPartial } from '@total-typescript/shoehorn';
import type {
  ContextMessage,
  LLMContext,
  LLMResponse,
  ModelRegistryBudgetPolicy,
} from '../shared/contracts/runtime.js';
import type { ModelUsageBudgetQueryPort, ModelUsageRecorder } from '../shared/telemetry/model-usage.js';
import { createProviderRuntimeServices } from '../system/config/provider-runtime-factory.js';
import type { SubstrateConfig } from '../system/config/runtime-config-contracts.js';
import type { LLMClient } from '../primitives/llm/client.js';
import type { ProviderRuntime } from '../primitives/llm/provider-runtime.js';
import { scriptedEndpointRegistries } from './scripted-openai-endpoint.js';

/** What the scripted provider says before it ends one way or the other. */
export const SCRIPTED_TEXT = 'The left one.';
/** Whether the provider finishes, breaks off before any output, or breaks off after its text. */
export type ScriptedAnswer = 'finished' | 'aborted' | 'cut_off_after_text';
/** The longest answer the model may give, in tokens. */
const ANSWER_ROOM = 512;

const USAGE = {
  input: 40, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 42,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A provider without a network: it takes the request (its payload hook runs) and ends as told. */
function scriptedRuntime(answer: ScriptedAnswer): ProviderRuntime {
  const content = [{ type: 'text' as const, text: SCRIPTED_TEXT }];
  const abort = () => Object.assign(new Error('Request was aborted'), { name: 'AbortError' });
  const complete: ProviderRuntime['complete'] = async (model, _context, options) => {
    await options?.onPayload?.({}, model);
    if (answer === 'aborted') throw abort();
    return fromPartial({
      content,
      model: 'scripted-model',
      usage: answer === 'finished' ? USAGE : { ...USAGE, input: 0, output: 0, totalTokens: 0 },
      stopReason: answer === 'finished' ? 'stop' : 'aborted',
    });
  };
  async function* stream(...[model, _context, options]: Parameters<ProviderRuntime['stream']>) {
    await options?.onPayload?.({}, model);
    if (answer === 'aborted') throw abort();
    yield { type: 'text_delta', delta: SCRIPTED_TEXT };
    if (answer === 'cut_off_after_text') throw abort();
    yield {
      type: 'done',
      reason: 'stop',
      message: { content, model: 'scripted-model', usage: USAGE, stopReason: 'stop' },
    };
  }
  return fromPartial<ProviderRuntime>({
    getProviders: () => [],
    getModels: () => [],
    getAuth: async () => undefined,
    resolveProviderApiKey: () => 'test-key',
    complete,
    stream,
  });
}

/**
 * A real LLMClient over the scripted provider. Every input token costs a dollar
 * and output is free, so a cost in a row or a refusal reads as a token count.
 */
export function scriptedLLMClient(answer: ScriptedAnswer, options: {
  usageRecorder: ModelUsageRecorder;
  usageBudgetQuery?: ModelUsageBudgetQueryPort;
  budgetPolicy?: ModelRegistryBudgetPolicy;
}): LLMClient {
  const registries = scriptedEndpointRegistries({
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKeyEnv: 'PSFN_SCRIPTED_LLM_CLIENT_KEY',
    maxOutputTokens: ANSWER_ROOM,
    cost: { inputPer1MUsd: 1_000_000, outputPer1MUsd: 0, cacheReadPer1MUsd: 0, cacheWritePer1MUsd: 0 },
  });
  const config = fromPartial<SubstrateConfig>({
    primaryModel: 'scripted-model',
    primaryProvider: 'scripted-endpoint',
    extractionModel: 'scripted-model',
    extractionProvider: 'scripted-endpoint',
    primaryMaxTokens: ANSWER_ROOM,
    extractionMaxTokens: ANSWER_ROOM,
    defaultContextWindow: 200_000,
    providerRegistry: registries.providerRegistry,
    modelRegistry: {
      schemaVersion: 1,
      models: [registries.model],
      ...(options.budgetPolicy ? { budgetPolicy: options.budgetPolicy } : {}),
    },
  });
  return createProviderRuntimeServices({
    config,
    llmOptions: {
      runtime: scriptedRuntime(answer),
      ...(options.usageBudgetQuery ? { usageBudgetQuery: options.usageBudgetQuery } : {}),
    },
    modelUsageRecorder: options.usageRecorder,
    embeddingProvider: fromPartial({ kind: 'transformers', model: 'unused' }),
  }).llmClient;
}

/** Ask it one question, streamed or not. */
export async function askScripted(
  llm: LLMClient,
  kind: 'stream' | 'complete',
  content: ContextMessage['content'],
): Promise<LLMResponse> {
  const context: LLMContext = {
    systemPrompt: 'You look after a small greenhouse.',
    messages: [{ role: 'user', content }],
    correlation: { requestId: 'scripted-request', callType: 'chat', purpose: 'chat' },
  };
  return kind === 'stream'
    ? await llm.stream(context)
    : await llm.complete(context, 'background', { disableRetry: true });
}
