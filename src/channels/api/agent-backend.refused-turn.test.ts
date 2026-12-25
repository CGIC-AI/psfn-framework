import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureWire } from '../../test-support/reasoning-wire.js';
import { createApiTurnHarness } from './agent-backend.test-support.js';

let harness: ReturnType<typeof createApiTurnHarness>;

beforeEach(() => { harness = createApiTurnHarness(); });
afterEach(() => {
  vi.unstubAllGlobals();
  harness.dispose();
});

function chat(id: string, shown: string[], signal?: AbortSignal) {
  return harness.backend.runChatCompletion({
    principal: { id, mode: 'api_key' },
    headers: {},
    request: { model: 'test', messages: [{ role: 'user', content: `Hello from ${id}` }] },
    onDelta: (text: string) => { shown.push(text); },
    signal,
  } as never);
}

const saidBy = (channelId: string): string[] => harness.sessionManager.getRecentMessages(channelId, 10)
  .map(({ role, content }) => `${role}: ${String(content)}`);

/**
 * Conversations share one agent run, so a message that arrives while another
 * conversation is being answered waits. The answer in progress must not
 * notice: its text belongs to the readers it was started for.
 */
it('answers a message of another conversation after the answer in progress, which does not notice it', async () => {
  const rest = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const appointment = (async function* () {
    yield 'Your appointment ';
    started.resolve();
    await rest.promise;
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
  await started.promise;
  const secondAnswer = chat('operator-key-b', shownToSecond);
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(saidBy('api:operator-key-b')).toEqual([]);
  expect(harness.agent.getActiveTurnSessionIdentity()?.sourceChannelId).toBe('api:operator-key-a');
  rest.resolve();

  expect(await answer).toMatchObject({ ok: true, response: { content: 'Your appointment is on Friday.' } });
  expect(await secondAnswer).toMatchObject({ ok: true, response: { content: 'Good evening.' } });
  expect([shownToFirst.join(''), shownToSecond.join('')]).toEqual(['Your appointment is on Friday.', 'Good evening.']);
  expect(saidBy('api:operator-key-b')).toEqual(['user: Hello from operator-key-b', 'assistant: Good evening.']);
});

it.each([
  ['answers a message also where another came first while its turn was prepared', 'Agent is already processing.', false,
    { ok: true, response: { content: 'Good evening.' } }, 2],
  ['asks no second time where the reader has left', 'Agent is already processing.', true, { ok: false }, 1],
  ['asks no second time where only the model was busy', 'The provider is already processing this request.', false, { ok: false }, 1],
])('%s', async (_, refusal, hasLeft, result, turns) => {
  captureWire({ reply: () => ({ content: 'Good evening.', promptTokens: 3, completionTokens: 1 }) });
  const gone = new AbortController();
  const handleMessage = vi.spyOn(harness.agent, 'handleMessage').mockImplementationOnce(async (message) => {
    const error = new Error(refusal);
    await harness.eventBus.emit('agent.error', { message, error });
    if (hasLeft) gone.abort();
    throw error;
  });
  expect(await chat('operator-key-a', [], gone.signal)).toMatchObject(result);
  expect(handleMessage).toHaveBeenCalledTimes(turns);
});
