// A person's turn beside the model call of a job, with the provider file a new installation gets.
// Real client, gate and pi runtime; only `fetch` is replaced.

import { copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { CorrelationMetadata, ModelRegistryEntry } from '../../shared/contracts/runtime.js';
import { loadProvidersConfig } from '../../system/config/providers-config.js';
import { LLMClient } from './client.js';
import { PiProviderRuntime } from './provider-runtime.js';
import { chatCompletionStream, openRouterWireConfig, useProviderWire } from './provider-wire.test-fixtures.js';
import { buildLLMWorkSpec, completeWithWorkSpec, type LLMWorkSpecInput } from './work-spec.js';

const wire = useProviderWire();

const slot = (model: string, purposes: ModelRegistryEntry['purposes'][number]['purpose'][]): ModelRegistryEntry => ({
  id: model,
  rank: 10,
  identity: { provider: 'openrouter', model, source: { type: 'openrouter' } },
  purposes: purposes.map(purpose => ({ purpose, primary: true })),
  capabilities: { maxOutputTokens: 512, contextWindow: 200_000 },
});
const about = (requestId: string, call: Partial<CorrelationMetadata>): CorrelationMetadata => ({
  channelId: 'api:test', channelType: 'api', companionId: 'companion', requestId, turnId: requestId, ...call,
} as CorrelationMetadata);
const MESSAGES = [{ role: 'user' as const, content: 'hello' }];

it.each<[string, Omit<LLMWorkSpecInput, 'durable' | 'correlation'>, Partial<CorrelationMetadata>]>([
  ['appraisal of an intention hook', { purpose: 'background' }, { callType: 'background', originStage: 'intention.appraisal.post_turn' }],
  ['mood appraisal', { purpose: 'background' }, { callType: 'background', originStage: 'emotion.appraisal' }],
  ['summary of a compaction', { purpose: 'summary' }, { callType: 'summary', originStage: 'session.compaction.summary' }],
  ['memory extraction', { purpose: 'extraction' }, { callType: 'memory', originStage: 'extraction' }],
  ['protected memory extraction', { purpose: 'extraction', preemptionProtected: true, welfareGrantJobId: 'job' }, { callType: 'memory', originStage: 'extraction' }],
])('answers a person beside the %s of an earlier turn', async (_name, work, call) => {
  copyFileSync(resolve('config/providers.seed.json'), join(wire.dataDir, 'providers.json'));
  const config = {
    ...openRouterWireConfig(wire.dataDir, [
      slot('vendor/chat', ['chat']),
      slot('vendor/jobs', ['background', 'summary', 'extraction']),
    ]),
    providerRegistry: loadProvidersConfig(wire.dataDir).registry,
  };
  const client = new LLMClient(config, {
    runtime: new PiProviderRuntime(undefined, config),
    usageRecorder: { recordUsageEvent: async () => undefined },
  });
  const answer = chatCompletionStream([{ role: 'assistant', content: 'ok' }]);
  const text = await answer.clone().text();
  let finishJob!: () => void;
  wire.reply = ({ body }) => (body.model === 'vendor/chat' ? answer : new Response(new ReadableStream({
    start(controller) {
      finishJob = () => { controller.enqueue(new TextEncoder().encode(text)); controller.close(); };
    },
    cancel() { finishJob = () => undefined; },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  const sent = () => wire.requests.map(({ body }) => body.model);

  const job = completeWithWorkSpec(client, { systemPrompt: 'System', messages: MESSAGES }, buildLLMWorkSpec({
    ...work, durable: true, correlation: about('job', call),
  })).then(({ content }) => content, (error: Error) => error.name);
  await vi.waitFor(() => { expect(sent()).toEqual(['vendor/jobs']); });
  const turn = client.stream({
    systemPrompt: 'System', messages: MESSAGES, correlation: about('turn', { callType: 'chat' }),
  });
  await vi.waitFor(() => { expect(sent()).toEqual(['vendor/jobs', 'vendor/chat']); });
  expect((await turn).content).toBe('ok');

  finishJob();
  expect(await job).toBe('ok');
});
