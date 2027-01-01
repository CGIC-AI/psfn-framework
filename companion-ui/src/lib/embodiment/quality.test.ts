import { describe, expect, it } from 'vitest';
import { chooseFeatures, drawsRich } from './hifi.js';
import { chooseDeviceClass, PictureGovernor, type DeviceClass, type DeviceFacts } from './quality.js';

const LAPTOP: DeviceFacts = { touch: false, saveData: false, memory: 8, maxTextureSize: 16_384, cores: 8 };

describe('chooseDeviceClass', () => {
  it('gives the full model to a laptop', () => {
    expect(chooseDeviceClass('auto', LAPTOP)).toBe('desktop');
    expect(chooseDeviceClass('auto', { ...LAPTOP, memory: undefined })).toBe('desktop');
  });

  it.each([
    ['a phone', { touch: true }], ['a metered connection', { saveData: true }],
    ['little memory', { memory: 4 }], ['small textures', { maxTextureSize: 4096 }],
  ])('gives the light model to %s', (_, facts) => {
    expect(chooseDeviceClass('auto', { ...LAPTOP, ...facts })).toBe('phone');
  });

  it('lets the person decide otherwise', () => {
    expect(chooseDeviceClass('light', LAPTOP)).toBe('phone');
    expect(chooseDeviceClass('high', { ...LAPTOP, touch: true, saveData: true })).toBe('desktop');
    expect(chooseDeviceClass('ultra', { ...LAPTOP, touch: true })).toBe('desktop');
  });
});

describe('chooseFeatures', () => {
  const on = (...facts: Parameters<typeof chooseFeatures>): string[] => Object.entries(chooseFeatures(...facts)).flatMap(([name, is]) => (is ? [name] : []));

  it('gives everything to a strong computer and most of it to a phone', () => {
    expect(on('auto', LAPTOP)).toHaveLength(5);
    expect(on('auto', { ...LAPTOP, touch: true })).toEqual(['physics', 'scattering', 'roomLight']);
    expect(on('auto', LAPTOP, true)).toEqual(['physics', 'scattering', 'roomLight']);
  });

  it('starts low where data, memory or cores are short, and where the person wants it light', () => {
    for (const facts of [{ saveData: true }, { memory: 2 }, { cores: 1 }]) expect(on('auto', { ...LAPTOP, ...facts })).toEqual([]);
    expect(on('light', LAPTOP)).toEqual([]);
  });

  it('draws the plain picture for high quality, where cloth still swings', () => {
    expect(on('high', LAPTOP)).toEqual(['physics']);
    expect(drawsRich(chooseFeatures('high', LAPTOP))).toBe(false);
    expect(on('ultra', LAPTOP, false, { physics: false })).not.toContain('physics');
  });
});

describe('PictureGovernor', () => {
  /** Draws for a while on a card that needs `cost` seconds for the full picture; returns every step on the way. */
  function draw(governor: PictureGovernor, seconds: number, cost: number, shortest = 1 / 60): number[] {
    const steps = [governor.step.pixels as number];
    for (let time = 0; time < seconds;) {
      const { pixels, shadow } = governor.step;
      const needed = cost * (0.8 * pixels ** 2 + 0.2 * shadow / 2048);
      const frame = Math.max(shortest, Math.ceil(needed * 60 - 1e-6) / 60);
      time += frame;
      if (governor.frame(frame)) steps.push(governor.step.pixels);
    }
    return steps;
  }
  const governorFor = (deviceClass: DeviceClass = 'desktop'): PictureGovernor => new PictureGovernor(deviceClass);

  it('gives a fast card more pixels than the screen has, and soon', () => {
    expect(draw(governorFor(), 6, 0.006)).toEqual([1, 1.5]);
    expect(draw(governorFor(), 300, 0.006)).toEqual([1, 1.5]);
  });

  it('keeps to the pixels of the screen on a card that can do no more', () => {
    const steps = draw(governorFor(), 300, 0.014);
    expect(steps.at(-1)).toBe(1);
    // Each try costs a moment of stutter, so there are only a few.
    expect(steps.filter(pixels => pixels === 1.5).length).toBeLessThanOrEqual(3);
  });

  it('gives up detail until the motion is fluid again', () => {
    const governor = governorFor();
    draw(governor, 6, 0.03);
    expect(governor.step.pixels).toBeLessThan(0.8);
  });

  it('returns to more detail later, step by step, when there is room', () => {
    const governor = governorFor();
    draw(governor, 6, 0.045);
    expect(draw(governor, 90, 0.004).at(-1)).toBe(1.5);
    expect(draw(governorFor('phone'), 30, 0.004)).toEqual([0.85, 1]);
  });

  it('tries a step that proved too much less and less often', () => {
    const governor = governorFor();
    draw(governor, 6, 0.021);
    const changes = draw(governor, 300, 0.021).length - 1;
    expect(changes).toBeGreaterThan(0);
    expect(changes).toBeLessThanOrEqual(8);
  });

  it('keeps the detail when the screen itself is slow', () => {
    const governor = governorFor();
    const steps = draw(governor, 60, 0.004, 1 / 30);
    expect(steps.at(-1)).toBe(1);
    // All the way down, back up, and once more a good while later.
    expect(steps.length).toBeLessThanOrEqual(9);
  });

  it('does not mistake a pause for a slow card', () => {
    const governor = governorFor();
    for (let count = 0; count < 50; count += 1) expect(governor.frame(2)).toBe(false);
    expect(governor.step.pixels).toBe(1);
  });

  it('accepts a phone at 40 frames a second and helps one at 25', () => {
    const fine = governorFor('phone');
    for (let count = 0; count < 120; count += 1) expect(fine.frame(1 / 40)).toBe(false);
    const slow = governorFor('phone');
    for (let count = 0; count < 40; count += 1) slow.frame(1 / 25);
    expect(slow.step.pixels).toBeLessThan(0.85);
  });
});
