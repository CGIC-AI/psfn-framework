import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STUDIO } from '../world/studio.js';
import { SAMPLE, Workshop } from './figure-fixture.js';

const open = (mass: number) => Workshop.open(name => readFileSync(resolve(import.meta.dirname, SAMPLE, name)), {
  scene: { ...STUDIO, objects: STUDIO.objects.map(object => (object.id === 'cup' ? { ...object, mass } : object)) },
});

// Her clock follows the real one, and a busy machine would skip parts of what she does.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe.each(['left', 'right'] as const)('what the %s arm carries', (side) => {
  /** How far a thing of this mass sinks when forces begin to move the arm that holds it: in the end, at most, and how unsteady it still is. */
  const sink = async (mass: number): Promise<{ readonly end: number; readonly most: number; readonly sways: number }> => {
    const shop = await open(mass);
    shop.objects.pickUp(side, 'cupGrip');
    shop.run(4);
    expect(shop.objects.state(side)).toBe('succeeded');
    const height = () => shop.objects.poses.get('cup')!.place.y;
    const from = height();
    shop.objects.yields(side, true);
    const way: number[] = [];
    shop.run(3, () => { way.push(from - height()); });
    expect(shop.objects.failure(side)).toBeNull();
    const late = way.slice(-60);
    return { end: way.at(-1)!, most: Math.max(...way), sways: Math.max(...late) - Math.min(...late) };
  };

  it('pulls it down a little, more when it is heavier, and comes to rest', async () => {
    const [light, heavy] = [await sink(0.25), await sink(1)];
    expect(light.end).toBeGreaterThan(0.001);
    expect(heavy.end).toBeGreaterThan(light.end * 2);
    expect(heavy.end).toBeLessThan(0.02);
    for (const { end, most, sways } of [light, heavy]) {
      expect(most - end).toBeLessThan(0.002);
      expect(sways).toBeLessThan(0.001);
    }
  });

  it('keeps her from nothing: the heaviest thing is picked up and put down by an arm that yields', async () => {
    const shop = await open(1);
    shop.objects.yields(side, true);
    shop.objects.pickUp(side, 'cupGrip');
    shop.run(4);
    expect(shop.objects.state(side)).toBe('succeeded');
    shop.objects.place(side, 'deskPad');
    shop.run(5);
    expect(shop.objects.state(side)).toBe('succeeded');
    expect(shop.objects.yielding(side)).toBe(true);
  });
});
