import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PSEUDO_TOOL_CALL_CORRECTION } from '../../core/agent/pseudo-tool-call-guard.js';
import { captureWire, type WireReply } from '../../test-support/reasoning-wire.js';
import { createApiTurnHarness } from './agent-backend.test-support.js';
import { runAgentAssistantStream } from './voice-websocket-runtime.js';

/**
 * A model may write a tool call into its reply, and the turn puts that right
 * once the reply is complete. Whoever reads or hears the reply live gets it as
 * deltas, and what went out as a delta cannot be taken back (psfn-framework-kdn5s).
 */
describe('a tool call written as reply text, while the reply is streamed', () => {
  const CALL = ['<tool', '_call>', 'iden', 'tity.rollback_layer(', '{"layer":"mood"})', '</tool_call>'];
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
    for await (const segment of segments) {
      const text = segment.text.trim();
      // The transport asks for no audio where there are no words.
      if (text) spoken.push(text);
    }
    return spoken;
  }

  it('shows the reader the corrected reply and nothing of the call', async () => {
    const { harness, wire } = start(['Let me look. ', ...CALL], ['Nothing ', 'was changed.']);
    const shown: string[] = [];

    const result = await chat(harness, text => shown.push(text));

    expect(shown).toEqual(['Let me look. ', '\n\nNothing ', 'was changed.']);
    expect(result).toMatchObject({ ok: true, response: { content: 'Nothing was changed.' } });
    expect(wire).toHaveLength(2);
    expect(JSON.stringify(wire[1])).toContain('wrote a call to identity as text');
  });

  it('never speaks the call', async () => {
    const { harness } = start(['Let me look. ', ...CALL], ['Nothing ', 'was changed.']);

    expect(await listen(harness)).toEqual(['Let me look.', 'Nothing was changed.']);
  });

  it('says what happened when the corrected reply is a written call again', async () => {
    const { harness } = start(CALL);
    const shown: string[] = [];

    const result = await chat(harness, text => shown.push(text));

    expect(result).toMatchObject({ ok: true, response: { content: PSEUDO_TOOL_CALL_CORRECTION } });
    expect(shown).toEqual([PSEUDO_TOOL_CALL_CORRECTION]);
  });

  it('says it to a caller as well', async () => {
    const { harness } = start(CALL);

    expect(await listen(harness)).toEqual([PSEUDO_TOOL_CALL_CORRECTION]);
  });

  it('answers someone who waits for the whole reply as before', async () => {
    const { harness, wire } = start(['Let me look. ', ...CALL], ['Nothing ', 'was changed.']);

    expect(await chat(harness)).toMatchObject({ ok: true, response: { content: 'Nothing was changed.' } });
    expect(wire).toHaveLength(2);
  });

  it('passes on each part of an ordinary reply before the next one is written', async () => {
    const parts = ['Good ', 'evening. ', 'It is < 5 degrees, ', 'so <b>', 'dress warmly</b>. ', 'I <3 the ', 'identity tool.'];
    const shown: string[] = [];
    const { harness } = start((async function* writeReply() {
      for (const [index, part] of parts.entries()) {
        yield part;
        await vi.waitFor(() => expect(shown).toEqual(parts.slice(0, index + 1)), { interval: 1 });
      }
    })());

    const result = await chat(harness, text => shown.push(text));

    expect(result).toMatchObject({ ok: true, response: { content: parts.join('') } });
    expect(shown).toEqual(parts);
  });

  it('keeps the end of a reply that breaks off where a call or a time stamp might begin', async () => {
    const shown: string[] = [];
    const { harness } = start(['See you soon.\n', '[Mon 07-1'], ['The tag is ', '<tool_call>']);

    await chat(harness, text => shown.push(text));
    expect(shown.splice(0).join('')).toBe('See you soon.\n[Mon 07-1');
    await chat(harness, text => shown.push(text));
    expect(shown.join('')).toBe('The tag is <tool_call>');
  });
});
