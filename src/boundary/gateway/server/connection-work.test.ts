import { describe, expect, it, vi } from 'vitest';
import { GatewayConnectionWork, workKind } from './connection-work.js';
import { GatewayRpcWorkBudget } from './work-budget.js';

function connection() {
  const running: unknown[] = [];
  const fail = vi.fn();
  const work = new GatewayConnectionWork(
    new GatewayRpcWorkBudget(),
    message => {
      running.push(message);
      return new Promise(() => undefined);
    },
    () => () => undefined,
    fail,
  );
  return { work, running, fail };
}

describe('what one connection may have waiting and running', () => {
  it.each([
    ['request', 16, 4],
    ['control', 128, 1],
    ['notice', 128, 128],
  ] as const)('takes %ss up to %i, runs %i of them at once, and ends with one more', (kind, held, atOnce) => {
    const { work, running, fail } = connection();
    for (let index = 0; index < held; index++) work.accept(index, 1, kind);
    expect(running).toHaveLength(atOnce);
    expect(fail).not.toHaveBeenCalled();
    work.accept('one more', 1, kind);
    expect(fail).toHaveBeenCalledOnce();
    expect(running).toHaveLength(atOnce);
  });

  it('counts each kind for itself', () => {
    const { work, running, fail } = connection();
    for (let index = 0; index < 16; index++) work.accept('slow', 1, 'request');
    work.accept('cancel', 1, 'control');
    work.accept('a piece of a reply', 1, 'notice');
    expect(running).toEqual(['slow', 'slow', 'slow', 'slow', 'cancel', 'a piece of a reply']);
    expect(fail).not.toHaveBeenCalled();
  });

  it('bounds the bytes of short news to one maximum frame', () => {
    const { work, fail } = connection();
    work.accept('all of it', 64 * 1024 * 1024, 'notice');
    expect(fail).not.toHaveBeenCalled();
    work.accept('one byte more', 1, 'notice');
    expect(fail).toHaveBeenCalledOnce();
  });
});

describe('workKind', () => {
  it.each([
    [{ method: 'api.stream.delta' }, 'notice'],
    [{ method: 'companion.event.publish' }, 'notice'],
    // Whoever wants an answer waits for it like everybody else.
    [{ method: 'companion.event.publish', id: 7 }, 'request'],
    [{ method: 'llm.cancel' }, 'control'],
    [{ method: 'llm.chat', id: 8 }, 'request'],
    [{ method: 'something.else' }, 'request'],
    [{ id: 9, result: 'nobody asked for it' }, 'request'],
  ])('%j is a %s', (frame, kind) => {
    expect(workKind(frame)).toBe(kind);
  });
});
