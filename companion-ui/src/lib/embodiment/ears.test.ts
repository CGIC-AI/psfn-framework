import { describe, expect, it } from 'vitest';
import type { EmbodimentEars } from '../../../../src/shared/contracts/embodiment-action.js';
import type { TurnState } from './director.js';
import { Ears, type EarPose } from './ears.js';

const STEP = 1 / 60;
const SIDES = ['left', 'right'] as const;

/** Chance with a fixed course, so a failure can be repeated. */
function dice(seed: number): () => number {
  let state = seed;
  return () => (state = state * 16_807 % 2_147_483_647) / 2_147_483_647;
}

/** Both ears for some seconds, one pose for each frame. */
function watch(ears: Ears, seconds: number, state: TurnState, asked: EmbodimentEars | null = null): Record<'left' | 'right', EarPose>[] {
  return Array.from({ length: Math.round(seconds / STEP) }, () => {
    ears.advance(STEP, state, asked);
    return { left: ears.pose('left'), right: ears.pose('right') };
  });
}

const moving = ({ turn }: EarPose) => Math.abs(turn) > 0.1;

describe('Ears', () => {
  it.each([1, 2, 3])('never quite rest, one more often than both, and never jump (course %i)', (seed) => {
    const frames = watch(new Ears(dice(seed)), 300, 'idle');
    const alone = frames.filter(({ left, right }) => moving(left) !== moving(right)).length;
    const together = frames.filter(({ left, right }) => moving(left) && moving(right)).length;
    expect(alone).toBeGreaterThan(300);
    expect(alone).toBeGreaterThan(together);
    expect(alone + together).toBeLessThan(frames.length / 2);
    for (const side of SIDES) {
      frames.forEach((frame, index) => {
        const before = frames[index - 1]?.[side] ?? frame[side];
        expect(Math.abs(frame[side].turn)).toBeLessThanOrEqual(0.8);
        expect(Math.abs(frame[side].turn - before.turn)).toBeLessThan(0.35);
        expect(Math.abs(frame[side].perk - before.perk)).toBeLessThan(0.12);
      });
    }
  });

  it('prick up while somebody speaks, and relax afterwards', () => {
    const ears = new Ears(() => 0);
    watch(ears, 2, 'listening');
    expect(SIDES.map(side => ears.pose(side).perk)).toEqual([expect.closeTo(0.4, 1), expect.closeTo(0.4, 1)]);
    watch(ears, 3, 'idle');
    expect(SIDES.map(side => ears.pose(side).perk)).toEqual([expect.closeTo(0, 1), expect.closeTo(0, 1)]);
  });

  it('stay where she puts them, apart from a flick now and then', () => {
    const frames = watch(new Ears(dice(5)), 120, 'listening', 'droop').slice(120);
    for (const side of SIDES) expect(Math.max(...frames.map(frame => frame[side].perk))).toBeLessThan(0.01);
    const still = frames.filter(({ left, right }) => !moving(left) && !moving(right)).length;
    expect(still).toBeGreaterThan(frames.length * 0.8);
    expect(still).toBeLessThan(frames.length);
  });

  it('twitch twice at once when she asks for it', () => {
    const ears = new Ears(() => 0);
    ears.twitch();
    const turns = watch(ears, 0.6, 'idle').map(({ left }) => left.turn);
    const peaks = turns.filter((turn, index) => turn > 0.3 && turn >= (turns[index - 1] ?? 0) && turn > (turns[index + 1] ?? 0));
    expect(peaks).toHaveLength(2);
  });

  it('turns one ear after a curious glance, leaves a held ear alone, and relaxes smoothly', () => {
    const ears = new Ears(() => 0.5);
    const look = (yaw: number, asked: EmbodimentEars | null = null) => {
      for (let i = 0; i < 30; i++) ears.advance(STEP, 'idle', asked, new Map([['curiosity', 1]]), yaw);
      return SIDES.map(side => ears.pose(side).turn);
    };
    expect(look(16)).toEqual([expect.closeTo(0.43, 2), expect.closeTo(-0.11, 2)]);
    expect(look(-16)).toEqual([expect.closeTo(-0.11, 2), expect.closeTo(0.43, 2)]);
    expect(look(16, 'back')).toEqual([expect.closeTo(0, 2), expect.closeTo(0, 2)]);
  });

  it('preserves flattened ears through listening and spontaneous perks, in proportion to the feeling', () => {
    const perk = (weight: number) => {
      const ears = new Ears(() => 0.99);
      const mood = new Map([['grief', weight]] as const);
      let peak = 0;
      for (let i = 0; i < 480; i++) {
        ears.advance(STEP, 'listening', null, mood);
        if (i >= 60) peak = Math.max(peak, ears.pose('left').perk);
      }
      return peak;
    };
    expect(perk(0)).toBeGreaterThan(0.5);
    expect(perk(0.5)).toBeCloseTo(perk(0) / 2, 2);
    expect(perk(1)).toBeLessThan(0.001);
  });
});
