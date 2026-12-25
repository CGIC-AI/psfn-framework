import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureWire } from '../../test-support/reasoning-wire.js';
import { createApiTurnHarness } from './agent-backend.test-support.js';

let harness: ReturnType<typeof createApiTurnHarness>;

beforeEach(() => { harness = createApiTurnHarness(); });
afterEach(() => {
  vi.unstubAllGlobals();
  harness.dispose();
});

function chat(id: string, shown: string[]) {
  return harness.backend.runChatCompletion({
    principal: { id, mode: 'api_key' },
    headers: {},
    request: { model: 'test', messages: [{ role: 'user', content: `Hello from ${id}` }] },
    onDelta: (text: string) => { shown.push(text); },
  } as never);
}

/**
 * Conversations share one agent run, so a message that arrives while another
 * conversation is being answered is refused. The answer in progress must not
 * notice: its text belongs to the readers it was started for.
 */
it('leaves the answer in progress alone when it refuses a message of another conversation', async () => {
  let finishAnswer = (): void => {};
  const rest = new Promise<void>((resolve) => { finishAnswer = resolve; });
  let answering = (): void => {};
  const started = new Promise<void>((resolve) => { answering = resolve; });
  const appointment = (async function* () {
    yield 'Your appointment ';
    answering();
    await rest;
    yield 'is on Friday.';
  })();
  captureWire({
    reply: index => ({
      content: index === 0 ? appointment : 'Good evening.', promptTokens: 3, completionTokens: 1,
    }),
  });
  const shownToFirst: string[] = [];
  const shownToSecond: string[] = [];

  const answer = chat('operator-key-a', shownToFirst);
  await started;
  expect(await chat('operator-key-b', shownToSecond)).toMatchObject({ ok: false, error: { type: 'agent_busy' } });
  const activeSession = harness.agent.getActiveTurnSessionIdentity()?.sourceChannelId;
  // The second reader asks again and listens while its message is prepared; the answer goes on meanwhile.
  const handleMessage = harness.agent.handleMessage.bind(harness.agent);
  vi.spyOn(harness.agent, 'handleMessage').mockImplementation(async (...args) => {
    finishAnswer();
    await answer;
    return handleMessage(...args);
  });
  const secondAnswer = await chat('operator-key-b', shownToSecond);

  expect(await answer).toMatchObject({ ok: true, response: { content: 'Your appointment is on Friday.' } });
  expect(secondAnswer).toMatchObject({ ok: true, response: { content: 'Good evening.' } });
  expect({ activeSession, shownToFirst: shownToFirst.join(''), shownToSecond: shownToSecond.join('') }).toEqual({
    activeSession: 'api:operator-key-a',
    shownToFirst: 'Your appointment is on Friday.',
    shownToSecond: 'Good evening.',
  });
});
