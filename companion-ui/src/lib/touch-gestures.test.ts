import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOUBLE_TAP_MS } from './avatar-interactions.js';
import { LONG_PRESS_MS } from './embodiment/finger.js';
import { TouchGestures } from './touch-gestures.js';
import { TouchInteractionCoalescer, type TouchRegion } from './touch-interactions.js';
import type { FeltTouch } from './touch-reactions.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function open() {
  const answer = vi.fn();
  const felt = vi.fn();
  const send = vi.fn();
  const heard = vi.fn();
  const coalescer = new TouchInteractionCoalescer({ emit: heard });
  const gestures = new TouchGestures({
    answer(touch, at) { answer(touch.kind, touch.again); felt(touch, { clientX: at.clientX, clientY: at.clientY }); }, send(touch) { send(touch); coalescer.record(touch); }, touching: (touching) => { coalescer.setTouching(touching); },
  });
  const pointer = (type: string, x = 100, pointerId = 1) => { window.dispatchEvent(new PointerEvent(type, { pointerId, clientX: x, clientY: 100 })); };
  const down = (region: TouchRegion) => gestures.begin(region, { pointerId: 1, clientX: 100, clientY: 100 });
  const wait = (ms: number) => { vi.advanceTimersByTime(ms); };
  return {
    answer, felt, send, heard, gestures, pointer, down, wait,
    tap(region: TouchRegion, ms = 60) { down(region); wait(ms); pointer('pointerup'); },
  };
}

describe('a finger on her', () => {
  it.each(['head', 'cheek', 'ear', 'tail'] as const)('is answered while it strokes her %s, and the conversation hears once when it is over', (region) => {
    const { answer, send, heard, pointer, down, wait } = open();
    expect(down(region)).toBe(true);
    wait(100);
    pointer('pointermove', 110);
    expect(answer).not.toHaveBeenCalled();
    pointer('pointermove', 120);
    expect(answer).toHaveBeenCalledExactlyOnceWith('petting', false);
    for (let at = 0; at < 80; at += 1) { wait(100); pointer('pointermove', 100 + (at % 2) * 40); }
    expect(answer.mock.calls.length).toBeGreaterThan(8);
    expect(answer.mock.calls.length).toBeLessThan(13);
    expect(answer.mock.calls.slice(1).every(([kind, again]) => kind === 'petting' && again === true)).toBe(true);
    expect(send).not.toHaveBeenCalled();
    // It ends where it began and was a stroke all the same.
    pointer('pointerup', 100);
    expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'petting', region, durationMs: 8_100 });
    expect(answer).toHaveBeenLastCalledWith('petting', true);
    const told = answer.mock.calls.length;
    wait(10_000);
    expect(answer).toHaveBeenCalledTimes(told);
    expect(heard).toHaveBeenCalledExactlyOnceWith({ kind: 'petting', region, count: 1, durationMs: 8_100 });
  });

  it('makes one message of several strokes, however long the last one takes', () => {
    const { heard, pointer, down, wait } = open();
    for (const ms of [500, 9_000]) {
      down('head');
      pointer('pointermove', 140);
      wait(ms);
      pointer('pointerup', 140);
      if (ms === 500) wait(1_000);
    }
    expect(heard).not.toHaveBeenCalled();
    wait(3_000);
    expect(heard).toHaveBeenCalledExactlyOnceWith({ kind: 'petting', region: 'head', count: 2, durationMs: 10_500 });
  });

  it.each([['hand', 'hold', 30], ['belly', 'hold', 30], ['body', 'hug', 60]] as const)('on her %s is hers once it has lain still, and may move from then on', (region, kind, by) => {
    const { answer, send, pointer, down, wait } = open();
    expect(down(region)).toBe('once still');
    wait(LONG_PRESS_MS);
    expect(answer).toHaveBeenCalledExactlyOnceWith(kind, false);
    pointer('pointermove', 100 + by);
    wait(1_450);
    pointer('pointerup', 100 + by);
    expect(send).toHaveBeenCalledExactlyOnceWith({ kind, region, durationMs: 2_000 });
  });

  it.each(['hand', 'back', 'arm', 'body'] as const)('on her %s that turns the view says nothing to her', (region) => {
    const { answer, send, pointer, down, wait } = open();
    down(region);
    wait(200);
    pointer('pointermove', 130);
    wait(2_000);
    pointer('pointerup', 200);
    expect(answer).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([['body', 'glance'], ['lips', 'glance']] as const)('that taps her %s gets a %s and no message', (region, answered) => {
    const { answer, send, tap, wait } = open();
    tap(region);
    wait(5_000);
    expect(answer).toHaveBeenCalledExactlyOnceWith(answered, false);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['chest', 'butt'] as const)('pokes her %s for her attention, holds her when it stays, and never strokes there', (region) => {
    const { send, pointer, down, wait, tap } = open();
    tap(region);
    wait(DOUBLE_TAP_MS);
    expect(send).toHaveBeenLastCalledWith({ kind: 'poke', region, durationMs: 60 });
    down(region);
    wait(1_000);
    pointer('pointerup');
    expect(send).toHaveBeenLastCalledWith({ kind: 'hug', region: 'body', durationMs: 1_000 });
    down(region);
    pointer('pointermove', 140);
    wait(1_000);
    pointer('pointerup', 140);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('on a cheek is a poke once, and a kiss twice, but never both', () => {
    const { send, tap, wait } = open();
    tap('cheek');
    expect(send).not.toHaveBeenCalled();
    wait(DOUBLE_TAP_MS);
    expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'poke', region: 'cheek', durationMs: 60 });
    wait(2_000);
    send.mockClear();
    tap('cheek');
    wait(DOUBLE_TAP_MS - 60);
    tap('cheek');
    wait(5_000);
    expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'kiss', region: 'cheek', durationMs: 60 });
  });

  it('keeps a poke that was followed by something else than the second half of a kiss', () => {
    const { send, pointer, down, tap, wait } = open();
    tap('cheek');
    wait(200);
    down('cheek');
    pointer('pointermove', 140);
    wait(1_000);
    expect(send).not.toHaveBeenCalled();
    pointer('pointerup', 140);
    expect(send.mock.calls.map(([touch]) => touch.kind)).toEqual(['poke', 'petting']);
  });

  it('strokes her back once it has lain still there', () => {
    const { send, pointer, down, wait } = open();
    down('back');
    wait(LONG_PRESS_MS);
    pointer('pointermove', 150);
    wait(1_450);
    pointer('pointerup', 110);
    expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'petting', region: 'back', durationMs: 2_000 });
  });

  it('says where it was and how long, so that she can answer to both', () => {
    const { felt, pointer, down, wait } = open();
    down('ear');
    wait(7_000);
    pointer('pointerup', 103);
    const [touch, at] = felt.mock.lastCall as [FeltTouch, unknown];
    expect(touch).toEqual({ kind: 'petting', region: 'ear', durationMs: 7_000, again: true });
    expect(at).toEqual({ clientX: 103, clientY: 100 });
  });

  describe('that kisses', () => {
    it.each(['ear', 'nose', 'forehead', 'lips', 'hand', 'tail'] as const)('kisses her %s with every tap', (region) => {
      const { answer, heard, gestures, tap, wait } = open();
      gestures.kissing = true;
      tap(region);
      wait(150);
      tap(region);
      wait(3_000);
      expect(answer.mock.calls).toEqual([['kiss', false], ['kiss', false]]);
      expect(heard).toHaveBeenCalledExactlyOnceWith({ kind: 'kiss', region, count: 2, durationMs: 270 });
    });

    it('makes one long kiss of a finger that stays or strokes', () => {
      const { answer, send, gestures, pointer, down, wait } = open();
      gestures.kissing = true;
      down('ear');
      pointer('pointermove', 130);
      expect(answer).toHaveBeenCalledExactlyOnceWith('kiss', false);
      wait(4_000);
      // Another choice meanwhile is for the next touch.
      gestures.kissing = false;
      pointer('pointerup', 130);
      expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'kiss', region: 'ear', durationMs: 4_000 });
    });

    it('still turns the view from her hand, and still hugs her', () => {
      const { send, gestures, pointer, down, wait } = open();
      gestures.kissing = true;
      down('hand');
      pointer('pointermove', 140);
      wait(1_000);
      pointer('pointerup', 140);
      expect(send).not.toHaveBeenCalled();
      down('body');
      wait(1_000);
      pointer('pointerup');
      expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'hug', region: 'body', durationMs: 1_000 });
    });
  });

  it.each([
    ['the system takes it away', (at: ReturnType<typeof open>) => { at.pointer('pointercancel'); }],
    ['its capture is lost', (at: ReturnType<typeof open>) => { at.pointer('lostpointercapture'); }],
    ['a second finger zooms', (at: ReturnType<typeof open>) => { at.pointer('pointerdown', 300, 2); }],
    ['the window loses the focus', () => { window.dispatchEvent(new Event('blur')); }],
    ['she is gone', (at: ReturnType<typeof open>) => { at.gestures.letGo(); }],
    ['the page is gone', (at: ReturnType<typeof open>) => { at.gestures.dispose(); }],
  ])('means nothing any more when %s', (_, lose) => {
    const at = open();
    at.down('head');
    at.pointer('pointermove', 140);
    lose(at);
    at.answer.mockClear();
    at.wait(5_000);
    at.pointer('pointerup', 140);
    expect(at.answer).not.toHaveBeenCalled();
    expect(at.send).not.toHaveBeenCalled();
    // And the next one counts again.
    at.tap('head');
    at.wait(3_000);
    expect(at.heard).toHaveBeenCalledExactlyOnceWith({ kind: 'headpat', region: 'head', count: 1, durationMs: 60 });
  });

  it('takes a waiting poke along when the page closes', () => {
    const { send, gestures, tap, wait } = open();
    tap('cheek');
    gestures.dispose();
    wait(1_000);
    expect(send).not.toHaveBeenCalled();
  });
});
