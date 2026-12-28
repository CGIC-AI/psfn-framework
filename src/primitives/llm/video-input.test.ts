import { describe, expect, it } from 'vitest';
import { companionVideoModel } from '../../shared/contracts/companion-video.js';
import type { LLMContext, ModelRegistryEntry } from '../../shared/contracts/runtime.js';
import { LLMClient } from './client.js';
import { PiProviderRuntime } from './provider-runtime.js';
import { openRouterWireConfig, useProviderWire } from './provider-wire.test-fixtures.js';

const cards: ModelRegistryEntry[] = ['photos', 'movies'].map((id, index) => ({
  id, rank: index + 1, apiKind: 'openai-completions',
  identity: { provider: 'openrouter', model: 'example/' + id, source: { type: 'openrouter' } },
  purposes: [{ purpose: 'vision', primary: !index }],
  capabilities: { supportsVision: true, supportsVideo: Boolean(index), maxOutputTokens: 1024, contextWindow: 128_000 },
}));

describe('the tool-free video request', () => {
  const wire = useProviderWire();
  const context: LLMContext = {
    systemPrompt: 'Observe the clip.',
    messages: [{ role: 'user', content: 'What happened?' }],
    videoInput: { mimeType: 'video/quicktime', data: Buffer.from('\0\0\0\x10ftypqt 1234567890').toString('base64') },
    modelHint: { slotKey: 'movies', slotRequired: true, pin: true },
    correlation: { callType: 'chat', purpose: 'vision', originType: 'chat', originStage: 'companion_video' },
  };

  function client() {
    const config = openRouterWireConfig(wire.dataDir, cards);
    return new LLMClient(config, { runtime: new PiProviderRuntime(undefined, config) });
  }

  it('sends the video exactly once, only to the selected model and never in follow-up text', async () => {
    expect(companionVideoModel({ schemaVersion: 1, models: cards })?.id).toBe('movies');
    const llm = client();
    await llm.complete(context, 'vision');
    const body = wire.requests[0]?.body;
    expect(body?.model).toBe('example/movies');
    expect(body?.tools).toBeUndefined();
    expect(body?.messages).toContainEqual(expect.objectContaining({
      role: 'user', content: [
        { type: 'text', text: 'What happened?' },
        { type: 'video_url', video_url: { url: 'data:video/mov;base64,' + context.videoInput!.data } },
      ],
    }));
    await llm.complete({ systemPrompt: 'Observe the picture.', messages: context.messages }, 'vision');
    expect(wire.requests).toHaveLength(2);
    expect(wire.requests[1]?.body.model).toBe('example/photos');
    expect(JSON.stringify(wire.requests[1]?.body)).not.toContain(context.videoInput!.data);
  });

  it('refuses unpinned, non-video and malformed inputs before calling a provider', async () => {
    const llm = client();
    for (const override of [
      { modelHint: { slotKey: 'photos', pin: true } },
      { modelHint: { slotKey: 'movies' } },
      { videoInput: { mimeType: 'video/mp4' as const, data: 'https://example.com/clip' } },
    ]) await expect(llm.complete({ ...context, ...override }, 'vision')).rejects.toThrow();
    expect(wire.requests).toEqual([]);
  });
});
