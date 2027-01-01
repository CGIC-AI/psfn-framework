import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LONG_PRESS_MS, type KeepStroke } from './finger.js';
import { Hand } from './hand.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function open(keep: KeepStroke = true) {
  const tell = { settled: vi.fn(), released: vi.fn() };
  const hand = new Hand(tell);
  const pointer = (type: string, clientX = 50, pointerId = 1) => {
    const event = new PointerEvent(type, { pointerId, clientX, clientY: 50, bubbles: true });
    window.dispatchEvent(event);
    return event;
  };
  hand.touch(pointer('pointerdown'), keep);
  return { hand, pointer, ...tell };
}

describe('the hand on her', () => {
  it('is where the finger is, until it lifts', () => {
    const { hand, pointer, released } = open();
    expect(hand.at).toMatchObject({ clientX: 50, clientY: 50 });
    pointer('pointermove', 400);
    pointer('pointermove', 700, 2);
    expect(hand.at).toMatchObject({ clientX: 400 });
    expect(released).not.toHaveBeenCalled();
    pointer('pointerup', 410);
    expect(hand.at).toBeNull();
    expect(released).toHaveBeenCalledOnce();
  });

  it.each([
    ['pointercancel', 1], ['lostpointercapture', 1], ['pointerdown', 2], ['blur', 1],
  ])('lets go of her after %s', (type, pointerId) => {
    const { hand, pointer, released } = open();
    pointer(type, 50, pointerId);
    expect(hand.at).toBeNull();
    pointer('pointermove', 60);
    expect(hand.at).toBeNull();
    expect(released).toHaveBeenCalledOnce();
  });

  it('lets go when the stage says so, and then another may come', () => {
    const { hand, pointer, released } = open();
    hand.release();
    hand.release();
    expect(released).toHaveBeenCalledOnce();
    hand.touch(pointer('pointerdown', 80), true);
    expect(hand.at).toMatchObject({ clientX: 80 });
  });

  it.each([false, 'once still'] as const)('lets go as soon as the stroke turns the view (%s)', (keep) => {
    const { hand, pointer, settled } = open(keep);
    pointer('pointermove', 60);
    expect(hand.at).not.toBeNull();
    pointer('pointermove', 70);
    expect(hand.at).toBeNull();
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(settled).not.toHaveBeenCalled();
  });

  it('stays once it has lain still', () => {
    const { hand, pointer, settled } = open('once still');
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(settled).toHaveBeenCalledOnce();
    pointer('pointermove', 200);
    expect(hand.at).toMatchObject({ clientX: 200 });
  });
});
