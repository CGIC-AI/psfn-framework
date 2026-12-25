import { describe, expect, it } from 'vitest';
import { resolveActiveMemoryContextIdentity } from './active-context.js';

describe('active memory context identity', () => {
  it('separates casual and task retrieval contexts', () => {
    const base = {
      contextText: 'same prompt',
      channelId: 'api:test',
    };
    const casual = resolveActiveMemoryContextIdentity({
      ...base,
      turnBudgetCharacteristics: { taskKind: 'chat' },
    });
    const task = resolveActiveMemoryContextIdentity({
      ...base,
      turnBudgetCharacteristics: { taskKind: 'maintenance' },
    });

    expect(casual.key).toContain('taskKind:chat');
    expect(task.key).toContain('taskKind:maintenance');
    expect(task.key).not.toBe(casual.key);
  });

  it('separates what was recalled with the person\'s other own channel from what was recalled without it', () => {
    const base = { contextText: 'same prompt', channelId: 'app' };
    const keyWith = (...sessionIds: string[]): string => resolveActiveMemoryContextIdentity({
      ...base,
      ownConversation: [{ channelId: 'app', sessionIds: ['app'] }, { channelId: 'messages', sessionIds }],
    }).key;

    const together = keyWith('messages');
    expect(together).not.toBe(resolveActiveMemoryContextIdentity(base).key);
    // After a reset the older recall is not shown again; an archive changes nothing about it.
    expect(keyWith('messages:session:today')).not.toBe(together);
    expect(keyWith('messages', 'messages#20261201_robin')).toBe(together);
  });
});
