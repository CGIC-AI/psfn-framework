import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PSEUDO_TOOL_CALL_CORRECTION } from '../../core/agent/pseudo-tool-call-guard.js';
import { captureWire, type WireReply } from '../../test-support/reasoning-wire.js';
import { createApiTurnHarness } from './agent-backend.test-support.js';
import { runAgentAssistantStream } from './voice-websocket-runtime.js';

/**
 * A model may write a tool call into its reply, and the turn puts that right
 * once the reply is complete. Whoever reads or hears the reply live gets it
 * only as deltas (psfn-framework-kdn5s).
 */
describe('a tool call written as reply text, while the reply is streamed', () => {
  const CALL = '<tool_call>identity.rollback_layer({"layer":"mood"})</tool_call>';
  const harnesses: Array<ReturnType<typeof createApiTurnHarness>> = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const harness of harnesses.splice(0)) harness.dispose();
  });

  /** One provider reply per request, the last one repeated. */
  function start(...replies: Array<WireReply['content']>) {
    const wire = captureWire({
      reply: index => ({ content: replies[index] ?? replies.at(-1)!, promptTokens: 3, completionTokens: 1 }),
    });
    const harness = createApiTurnHarness();
    harnesses.push(harness);
    return { harness, wire };
  }

  const chat = (harness: ReturnType<typeof createApiTurnHarness>, onDelta?: (text: string) => void) => (
    harness.backend.runChatCompletion({
      principal: { id: 'operator-key-a', mode: 'api_key' },
      headers: {},
      request: { model: 'test', messages: [{ role: 'user', content: 'Undo the mood layer, please.' }] },
      ...(onDelta ? { onDelta } : {}),
    } as never)
  );

  /** What a caller hears: the segments the voice transport hands to text to speech. */
  async function listen(harness: ReturnType<typeof createApiTurnHarness>): Promise<string[]> {
    const { segments } = runAgentAssistantStream({
      agentLoop: harness.agent,
      eventBus: harness.eventBus,
      request: fromPartial({ headers: {}, url: '/voice' }),
      principal: { id: 'operator-key-a', mode: 'api_key' },
      transportSession: { id: 'session-1', connectionId: 'connection-1', openedAtMs: 0, lastSeenAtMs: 0 },
      sessionId: 'session-1',
      transcript: 'Undo the mood layer, please.',
      signal: new AbortController().signal,
      channelPrefix: 'api-voice',
      segmenter: { minSegmentLength: 8, maxBufferLength: 240 },
    });
    const spoken: string[] = [];
    for await (const segment of segments) spoken.push(segment.text.trim());
    return spoken;
  }

  it('says what happened when the corrected reply is a written call again', async () => {
    const { harness } = start(CALL);
    const shown: string[] = [];

    const result = await chat(harness, text => shown.push(text));

    expect(result).toMatchObject({ ok: true, response: { content: PSEUDO_TOOL_CALL_CORRECTION } });
    expect(shown.at(-1)).toBe(PSEUDO_TOOL_CALL_CORRECTION);
  });

  it('says it to a caller as well', async () => {
    const { harness } = start(CALL);

    expect((await listen(harness)).join(' ')).toContain(PSEUDO_TOOL_CALL_CORRECTION);
  });
});
