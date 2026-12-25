import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureWire } from '../../test-support/reasoning-wire.js';
import { createApiTurnHarness } from './agent-backend.test-support.js';

/**
 * `session new|resume` points the API at another session. A chat request is the
 * one thing that follows it: everything the turn reads and writes belongs to the
 * session the companion is in, and nothing to the caller's own channel id.
 */
describe('an API turn while the companion is in another session', () => {
  const PHYSICAL = 'api:operator-key-a';
  const ACTIVE = 'api:evening-session';
  const harnesses: Array<ReturnType<typeof createApiTurnHarness>> = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const harness of harnesses.splice(0)) harness.dispose();
  });

  function start() {
    const harness = createApiTurnHarness();
    harnesses.push(harness);
    harness.sessionManager.setActiveContextSession(ACTIVE);
    return harness;
  }

  const chat = (harness: ReturnType<typeof createApiTurnHarness>, messages: Array<{ role: 'user' | 'assistant'; content: string }>) => (
    harness.backend.runChatCompletion({
      principal: { id: 'operator-key-a', mode: 'api_key' },
      headers: {},
      request: { model: 'test', messages },
    } as never)
  );

  it('seeds and records the whole turn in the active session', async () => {
    const wire = captureWire({ reply: () => ({ content: 'Good evening.', promptTokens: 3, completionTokens: 1 }) });
    const harness = start();

    const result = await chat(harness, [
      { role: 'user', content: 'earlier question' },
      { role: 'assistant', content: 'earlier answer' },
      { role: 'user', content: 'current question' },
    ]);

    expect(result).toMatchObject({ ok: true, response: { content: 'Good evening.' } });
    const entries = harness.sessionStore.getRecent(ACTIVE, 20);
    expect(entries.map(entry => [entry.role, entry.content])).toEqual([
      ['user', 'earlier question'],
      ['assistant', 'earlier answer'],
      ['user', 'current question'],
      ['assistant', 'Good evening.'],
    ]);
    expect(entries.map(entry => entry.originChannelId)).toEqual([PHYSICAL, PHYSICAL, PHYSICAL, PHYSICAL]);
    expect(harness.sessionStore.getRecent(PHYSICAL, 20)).toEqual([]);
    expect(JSON.stringify(wire.at(-1))).toContain('earlier answer');
  });

  it('does not seed a second time once the active session has a history', async () => {
    captureWire();
    const harness = start();
    harness.sessionManager.recordUserMessage(ACTIVE, 'already here', 'user-1', 'User');

    await chat(harness, [
      { role: 'user', content: 'client-side history' },
      { role: 'user', content: 'current question' },
    ]);

    const contents = harness.sessionStore.getRecent(ACTIVE, 20).map(entry => entry.content);
    expect(contents).toContain('already here');
    expect(contents).toContain('current question');
    expect(contents).not.toContain('client-side history');
    expect(harness.sessionStore.getRecent(PHYSICAL, 20)).toEqual([]);
  });

  it('finds the turn in the active session when it looks itself up by its own channel', async () => {
    const reply = 'Can you remind me which thread we were in?';
    captureWire({ reply: () => ({ content: reply, promptTokens: 3, completionTokens: 1 }) });
    const harness = start();
    // The coherence monitor looks back over the conversation when a turn ends with a sign of confusion.
    const lookBack = vi.spyOn(harness.sessionManager, 'getRecentSessionEntries');

    await chat(harness, [{ role: 'user', content: 'current question' }]);

    expect(lookBack.mock.calls.map(([channel]) => channel)).toEqual([PHYSICAL]);
    expect(lookBack.mock.results[0]?.value.map((entry: { content: string }) => entry.content))
      .toEqual(['current question', reply]);
  });
});
