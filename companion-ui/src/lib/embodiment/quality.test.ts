import { describe, expect, it } from 'vitest';
import { chooseFeatures, drawsRich } from './hifi.js';
import { PictureGovernor, type PictureStep } from './governor.js';
import { HeadsetPace } from './headset-pace.js';
import { QualityLog } from './quality-log.js';
import { chooseDeviceClass, chooseProfile, type DeviceClass, type DeviceFacts } from './quality.js';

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

describe('chooseProfile', () => {
  const PHONE = { ...LAPTOP, touch: true };

  it.each([
    ['light', 'low'], ['high', 'standard'], ['ultra', 'high'],
  ] as const)('means the same by %s on every device', (choice, profile) => {
    for (const device of [LAPTOP, PHONE]) expect(chooseProfile(choice, device)).toBe(profile);
  });

  it('goes as far as the device can when it is left the choice', () => {
    expect(chooseProfile('auto', LAPTOP)).toBe('high');
    expect(chooseProfile('auto', PHONE)).toBe('standard');
    expect(chooseProfile('auto', LAPTOP, true)).toBe('standard');
    for (const facts of [{ saveData: true }, { memory: 2 }, { cores: 1 }]) expect(chooseProfile('auto', { ...PHONE, ...facts })).toBe('low');
  });
});

describe('chooseFeatures', () => {
  const on = (...facts: Parameters<typeof chooseFeatures>): string[] => Object.entries(chooseFeatures(...facts)).flatMap(([name, is]) => (is ? [name] : []));

  it('gives everything to a strong computer and most of it to a phone', () => {
    expect(on('auto', LAPTOP)).toEqual(['physics', 'softShadows', 'occlusion', 'scattering', 'roomLight', 'yielding']);
    expect(on('auto', { ...LAPTOP, touch: true })).toEqual(['physics', 'scattering', 'roomLight', 'yielding']);
    expect(on('auto', LAPTOP, true)).toEqual(['physics', 'scattering', 'roomLight', 'yielding']);
  });

  it('starts low where data, memory or cores are short, and where the person wants it light', () => {
    for (const facts of [{ saveData: true }, { memory: 2 }, { cores: 1 }]) expect(on('auto', { ...LAPTOP, ...facts })).toEqual([]);
    expect(on('light', LAPTOP)).toEqual([]);
  });

  it('draws the plain picture for high quality, where cloth still swings', () => {
    expect(on('high', LAPTOP)).toEqual(['physics', 'yielding']);
    expect(drawsRich(chooseFeatures('high', LAPTOP))).toBe(false);
    expect(on('ultra', LAPTOP, false, { physics: false })).not.toContain('physics');
  });
});

describe('PictureGovernor', () => {
  /** Draws for a while on a card that needs `cost` seconds for the full picture; returns every step on the way. */
  function draw(governor: PictureGovernor, seconds: number, cost: number, shortest = 1 / 60): PictureStep[] {
    const steps = [governor.step];
    for (let time = 0; time < seconds;) {
      const { pixels, shadow } = governor.step;
      const needed = cost * (0.8 * pixels ** 2 + 0.2 * shadow / 2048);
      const frame = Math.max(shortest, Math.ceil(needed * 60 - 1e-6) / 60);
      time += frame;
      if (governor.frame(frame)) steps.push(governor.step);
    }
    return steps;
  }
  const pixels = (steps: readonly PictureStep[]): number[] => steps.map(step => step.pixels);
  const governorFor = (deviceClass: DeviceClass = 'desktop'): PictureGovernor => new PictureGovernor(deviceClass);
  /** One that is through with its start, at the step where it began. */
  function settled(): PictureGovernor {
    const governor = governorFor();
    draw(governor, 20, 0.014);
    expect(governor.level).toBe(1);
    return governor;
  }

  it('gives a fast card more pixels than the screen has, and soon', () => {
    expect(pixels(draw(governorFor(), 6, 0.006))).toEqual([1, 1.5]);
    expect(pixels(draw(governorFor(), 300, 0.006))).toEqual([1, 1.5]);
  });

  it('keeps to the pixels of the screen on a card that can do no more', () => {
    const steps = pixels(draw(governorFor(), 300, 0.014));
    expect(steps.at(-1)).toBe(1);
    // Each try costs a moment of stutter, so there are only a few.
    expect(steps.filter(share => share === 1.5).length).toBeLessThanOrEqual(3);
  });

  it('finds the step that a weak card can draw within seconds of the start', () => {
    const governor = governorFor();
    draw(governor, 7, 0.03);
    expect(governor.step.pixels).toBeLessThan(0.8);
  });

  it.each(['desktop', 'phone'] as const)('gives up shadows first on a %s, then a part of the simulation, and sharpness last', (deviceClass) => {
    const governor = governorFor(deviceClass);
    const [first, ...steps] = draw(governor, 20, 0.1);
    const changed = steps.map((step, at) => {
      const before = [first!, ...steps][at]!;
      return (['shadow', 'spare', 'pixels'] as const).filter(part => step[part] !== before[part]);
    });
    const order = changed.flat();
    expect([...new Set(order)]).toEqual(['shadow', 'spare', 'pixels']);
    expect(order.filter((part, at) => part !== order[at - 1])).toEqual(['shadow', 'spare', 'pixels']);
  });

  it('lowers one step after two slow spells of five seconds in a row, and not after one', () => {
    const governor = settled();
    const run = (seconds: number, frame: number): boolean => {
      let changed = false;
      for (let time = 0; time < seconds - 1e-6; time += frame) changed = governor.frame(frame) || changed;
      return changed;
    };
    // To the end of the spell that is being watched.
    while (!governor.frame(1 / 25) && governor.level === 1);
    expect(governor.level).toBe(2);
    for (let round = 0; round < 4; round += 1) {
      expect(run(5, 1 / 25)).toBe(false);
      expect(run(5, 1 / 60)).toBe(false);
    }
    expect(run(8.5, 1 / 25)).toBe(false);
    expect(run(2, 1 / 25)).toBe(true);
    expect(governor.level).toBe(3);
  });

  it('gives back one step after thirty fluid seconds, and counts anew for the next', () => {
    const governor = governorFor();
    draw(governor, 7, 0.045);
    const from = governor.level;
    const times: number[] = [];
    for (let time = 0; time < 100; time += 1 / 60) if (governor.frame(1 / 60)) times.push(time);
    expect(times).toHaveLength(3);
    expect(governor.level).toBe(from - 3);
    times.forEach((time, at) => {
      const waited = time - (times[at - 1] ?? 0);
      expect(waited).toBeGreaterThan(at === 0 ? 20 : 30);
      expect(waited).toBeLessThan(37);
    });
  });

  it('returns to the full picture when there is room', () => {
    const governor = governorFor();
    draw(governor, 7, 0.045);
    expect(draw(governor, 270, 0.004).at(-1)).toMatchObject({ pixels: 1.5, shadow: 2048, rich: 2, spare: false });
    expect(pixels(draw(governorFor('phone'), 30, 0.004))).toEqual([0.85, 1]);
  });

  it('takes back at once what was too much, and tries it less and less often', () => {
    const governor = governorFor();
    draw(governor, 7, 0.021);
    const changes = draw(governor, 600, 0.021).length - 1;
    expect(changes).toBeGreaterThan(0);
    expect(changes).toBeLessThanOrEqual(8);
  });

  it.each([['desktop', 30], ['phone', 30]] as const)('keeps the detail of a %s when the screen itself shows %i pictures a second', (deviceClass, rate) => {
    const governor = governorFor(deviceClass);
    const steps = draw(governor, 60, 0.004, 1 / rate);
    expect(governor.level).toBe(1);
    // All the way down and back up.
    expect(steps.length).toBeLessThanOrEqual(8);
  });

  it.each(['desktop', 'phone'] as const)('hardly ever tries it again on such a screen of a %s', (deviceClass) => {
    const governor = governorFor(deviceClass);
    let below = 0;
    for (let time = 0; time < 1800; time += 1 / 30) {
      governor.frame(1 / 30);
      if (governor.level > 1) below += 1 / 30;
    }
    expect(below).toBeLessThan(1800 * 0.02);
  });

  it('does not mistake a pause for a slow card', () => {
    const governor = governorFor();
    for (let count = 0; count < 50; count += 1) expect(governor.frame(2)).toBe(false);
    expect(governor.step.pixels).toBe(1);
  });

  it('does not take a small stage that draws thirty pictures a second on purpose for a slow one, and still helps it when it is', () => {
    for (const deviceClass of ['desktop', 'phone'] as const) {
      const governor = new PictureGovernor(deviceClass, 30);
      expect(draw(governor, 300, 0.006, 1 / 30)).toHaveLength(1);
      expect(governor.level).toBe(1);
      draw(governor, 30, 0.07, 1 / 30);
      expect(governor.level).toBeGreaterThan(1);
      expect(draw(new PictureGovernor(deviceClass, 60), 30, 0.07)).toEqual(draw(new PictureGovernor(deviceClass), 30, 0.07));
    }
  });

  it('accepts a phone at 40 frames a second and helps one at 25', () => {
    const fine = governorFor('phone');
    for (let count = 0; count < 120; count += 1) expect(fine.frame(1 / 40)).toBe(false);
    const slow = governorFor('phone');
    for (let count = 0; count < 40; count += 1) slow.frame(1 / 25);
    expect(slow.step.shadow).toBeLessThan(1024);
  });

  it('never draws more pixels on a phone than its screen has, nor a large shadow before it has proved fluid', () => {
    const governor = governorFor('phone');
    expect(governor.step).toMatchObject({ pixels: 0.85, shadow: 1024 });
    for (const step of draw(governor, 300, 0.001)) expect(step.pixels).toBeLessThanOrEqual(1);
  });
});

describe('HeadsetPace', () => {
  const visit = (pace: HeadsetPace, seconds: number, rate: number): void => { for (let time = 0; time < seconds; time += 1 / rate) pace.paced(1 / rate); };

  it('begins low in a headset that works alone, and as the page does in one that hangs on a computer', () => {
    const alone = new HeadsetPace('phone', 'standard');
    alone.enter();
    expect(alone.profile).toBe('low');
    expect(alone.step).toMatchObject({ shadow: 512, rich: 0, spare: true });
    const tethered = new HeadsetPace('desktop', 'high');
    expect(tethered.profile).toBe('high');
    expect(tethered.step).toMatchObject({ shadow: 2048, rich: 2, spare: false });
  });

  it.each([[undefined, 72, 60], [90, 90, 72], [120, 120, 90]])('asks for the pictures a second of the headset (%s)', (told, enough, short) => {
    const [fine, slow] = [new HeadsetPace('phone', 'low'), new HeadsetPace('phone', 'low')];
    for (const pace of [fine, slow]) pace.enter(told);
    visit(fine, 30, enough);
    visit(slow, 30, short);
    expect(fine.foveation).toBe(0.5);
    expect(slow.foveation).toBe(1);
  });

  it('lowers shadows, the simulation and then the edge of the sight, and the resolution only with the next visit', () => {
    const pace = new HeadsetPace('desktop', 'high');
    expect(pace.enter(72).scale).toBe(1);
    const steps = [pace.step];
    // It gets faster with every step, but never fast enough.
    for (let time = 0, rate = 30; time < 80; time += 1 / rate) if (pace.paced(1 / rate)) { steps.push(pace.step); rate += 5; }
    expect(steps.slice(0, 5).map(({ shadow, spare, foveation }) => [shadow, spare, foveation])).toEqual([
      [2048, false, 0.5], [1024, false, 0.5], [512, false, 0.5], [512, true, 0.5], [512, true, 1],
    ]);
    const next = pace.enter(72);
    expect(next.scale).toBeCloseTo(0.85);
    visit(pace, 60, 72);
    expect(pace.enter(72).scale).toBe(1);
  });

  it('keeps the resolution after a visit that got fluid again', () => {
    const pace = new HeadsetPace('phone', 'low');
    pace.enter(72);
    visit(pace, 40, 36);
    visit(pace, 20, 72);
    expect(pace.enter(72).scale).toBe(1);
  });

  it('goes by another number of pictures as soon as the headset has settled on it', () => {
    const pace = new HeadsetPace('phone', 'low');
    pace.enter();
    visit(pace, 20, 72);
    expect(pace.foveation).toBe(0.5);
    pace.rate = 90;
    visit(pace, 20, 72);
    expect(pace.foveation).toBe(1);
    pace.rate = 72;
    expect(pace.foveation).toBe(1);
    visit(pace, 28, 72);
    expect(pace.foveation).toBe(1);
    visit(pace, 5, 72);
    expect(pace.foveation).toBe(0.5);
  });

  it('keeps the resolution after a visit that was fluid, or too short to tell, and never makes it coarse', () => {
    const pace = new HeadsetPace('phone', 'low');
    for (const seconds of [0, 3, 60]) { pace.enter(72); visit(pace, seconds, 72); expect(pace.enter(72).scale).toBe(1); }
    const scales: number[] = [];
    for (let count = 0; count < 6; count += 1) { scales.push(pace.enter(72).scale); visit(pace, 40, 30); }
    expect(scales.at(-1)).toBe(0.6);
    // A short look inside proves nothing.
    visit(pace, 0, 72);
    expect(pace.enter(72).scale).toBe(0.6);
    expect(pace.enter(72).scale).toBe(0.6);
  });
});

describe('QualityLog', () => {
  it('keeps every change of a run and the lowest step that lasted', () => {
    const log = new QualityLog('standard');
    const governor = new PictureGovernor('phone');
    const levels: number[] = [];
    for (let time = 0; time < 200;) {
      const frame = time > 60 && time < 84 ? 1 / 25 : 1 / 60;
      time += frame;
      governor.frame(frame);
      levels.push(governor.level);
      log.note(time, { profile: 'standard', level: governor.level });
    }
    const { profile, changes, lowestSustained } = log.report();
    expect(profile).toBe('standard');
    expect(changes.map(({ level }) => level)).toEqual(levels.filter((level, at) => level !== levels[at - 1]));
    expect(lowestSustained).toBe(Math.max(...levels));
    expect(lowestSustained).toBeGreaterThan(1);
  });

  it('does not count what lasted only a moment, and takes one profile only', () => {
    const log = new QualityLog('low');
    expect(log.report().lowestSustained).toBeNull();
    for (const [at, level] of [[0, 1], [40, 4], [50, 2], [90, 1]] as const) log.note(at, { profile: 'low', level });
    expect(log.report().lowestSustained).toBe(2);
    expect(() => { log.note(91, { profile: 'high', level: 0 }); }).toThrow('not high');
  });
});
