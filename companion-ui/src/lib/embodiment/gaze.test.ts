import { describe, expect, it } from 'vitest';
import type { EmbodimentGaze } from '../../../../src/shared/contracts/embodiment-action.js';
import type { TurnState } from './director.js';
import { Gaze, type Look } from './gaze.js';

const STEP = 1 / 60;

function seeded(seed = 1): () => number {
  let state = seed;
  return () => { state = (state * 16807) % 2147483647; return state / 2147483647; };
}

/** Where she looks in total, eyes and head together, sampled over time. */
function watch(gaze: Gaze, seconds: number, asked: EmbodimentGaze | null, state: TurnState, partner: Look): Look[] {
  const looks: Look[] = [];
  for (let time = 0; time < seconds; time += STEP) {
    gaze.advance(STEP, asked, state, partner);
    looks.push({ yaw: gaze.eyes.yaw + gaze.head.yaw, pitch: gaze.eyes.pitch + gaze.head.pitch });
  }
  return looks;
}
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

describe('gaze', () => {
  it('meets the partner with eyes and a little head, and keeps the eyes alive', () => {
    const gaze = new Gaze(seeded());
    const looks = watch(gaze, 6, 'partner', 'idle', { yaw: 20, pitch: 6 }).slice(90);
    expect(Math.abs(mean(looks.map(look => look.yaw)) - 20)).toBeLessThan(1);
    expect(Math.abs(mean(looks.map(look => look.pitch)) - 6)).toBeLessThan(1);
    expect(gaze.head.yaw).toBeGreaterThan(5);
    expect(gaze.head.yaw).toBeLessThan(12);
    const yaws = looks.map(look => look.yaw);
    expect(Math.max(...yaws) - Math.min(...yaws)).toBeGreaterThan(0.5);
    expect(Math.max(...yaws) - Math.min(...yaws)).toBeLessThan(4);
  });

  it.each([
    ['away', (look: Look) => Math.abs(look.yaw) > 20],
    ['down', (look: Look) => look.pitch > 14],
    ['up', (look: Look) => look.pitch < -12],
  ] as const)('looks %s when asked to', (asked, seen) => {
    const looks = watch(new Gaze(seeded(7)), 3, asked, 'idle', { yaw: 0, pitch: 0 }).slice(90);
    expect(looks.every(seen)).toBe(true);
  });

  it('wanders between several places', () => {
    const looks = watch(new Gaze(seeded(3)), 30, 'wander', 'idle', { yaw: 0, pitch: 0 });
    const yaws = looks.map(look => look.yaw);
    expect(Math.max(...yaws)).toBeGreaterThan(8);
    expect(Math.min(...yaws)).toBeLessThan(-8);
  });

  it('holds more eye contact while listening than while thinking', () => {
    const contact = (state: TurnState) => {
      const looks = watch(new Gaze(seeded(11)), 60, null, state, { yaw: 0, pitch: 0 });
      return looks.filter(look => Math.hypot(look.yaw, look.pitch) < 4).length / looks.length;
    };
    expect(contact('listening')).toBeGreaterThan(0.8);
    expect(contact('talking')).toBeGreaterThan(0.6);
    expect(contact('thinking')).toBeLessThan(0.5);
  });

  it('does not strain after someone behind her', () => {
    const looks = watch(new Gaze(seeded()), 3, 'partner', 'idle', { yaw: 150, pitch: 0 });
    expect(Math.abs(looks.at(-1)!.yaw)).toBeLessThan(4);
  });

  it('keeps the eyes inside their sockets and reports a leap', () => {
    const gaze = new Gaze(seeded(5));
    watch(gaze, 1, 'partner', 'idle', { yaw: -40, pitch: -30 });
    expect(Math.abs(gaze.eyes.yaw)).toBeLessThanOrEqual(16);
    expect(Math.abs(gaze.eyes.pitch)).toBeLessThanOrEqual(11);
    expect(gaze.advance(STEP, 'away', 'idle', { yaw: 40, pitch: 0 })
      || gaze.advance(STEP, 'partner', 'idle', { yaw: 40, pitch: 0 })).toBe(true);
  });
});
