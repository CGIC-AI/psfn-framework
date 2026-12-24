import { describe, expect, it } from 'vitest';
import { FIELD_OF_VIEW, frameFigure, type Figure, type StageInsets, type StageView } from './framing.js';

const HER: Figure = { x: 0, z: 0, floor: 0, hips: 0.85, eyes: 1.4, crown: 1.55, halfWidth: 0.2 };
const PHONE = 390 / 844;
const LANDSCAPE = 844 / 390;
const DESKTOP = 1440 / 900;

/** Heights and half width that fit between the page's own controls. */
function open(view: StageView, aspect: number, insets: StageInsets) {
  const { target, distance } = frameFigure(view, HER, aspect, insets);
  const height = 2 * distance * Math.tan(FIELD_OF_VIEW * Math.PI / 360);
  return {
    top: target + height / 2 - insets.top * height,
    bottom: target - height / 2 + insets.bottom * height,
    halfWidth: height * aspect / 2,
  };
}

describe.each([['phone', PHONE], ['phone on its side', LANDSCAPE], ['desktop', DESKTOP]])('frameFigure on a %s', (_, aspect) => {
  it.each([{ top: 0, bottom: 0 }, { top: 0.08, bottom: 0.3 }])('keeps head, chest and shoulders free of controls (%o)', (insets) => {
    const seen = open('portrait', aspect, insets);
    expect(seen.top).toBeGreaterThan(HER.crown);
    expect(seen.top).toBeLessThan(HER.crown + 0.12);
    expect(seen.bottom).toBeLessThan((HER.hips + HER.eyes) / 2);
    expect(seen.halfWidth).toBeGreaterThanOrEqual(HER.halfWidth);
  });

  it.each(['portrait', 'full'] as const)('looks at her from the height of her eyes in the %s view', (view) => {
    const { target, distance, polar } = frameFigure(view, HER, aspect, { top: 0.08, bottom: 0.2 });
    expect(target + distance * Math.cos(polar)).toBeCloseTo(HER.eyes, 1);
  });

  it('shows her from head to feet in the full view', () => {
    const seen = open('full', aspect, { top: 0.08, bottom: 0.2 });
    expect(seen.top).toBeGreaterThan(HER.crown);
    expect(seen.bottom).toBeLessThan(HER.floor);
    expect(seen.halfWidth).toBeGreaterThan(HER.halfWidth);
  });

  it('allows a closer and a wider look than the starting one', () => {
    for (const view of ['portrait', 'full'] as const) {
      const shot = frameFigure(view, HER, aspect, { top: 0, bottom: 0 });
      expect(shot.nearest).toBeLessThan(shot.distance);
      expect(shot.farthest).toBeGreaterThanOrEqual(shot.distance);
    }
  });
});

it('still finds a view when the controls claim almost the whole screen', () => {
  const shot = frameFigure('portrait', HER, 0.05, { top: 0.5, bottom: 0.6 });
  expect(Number.isFinite(shot.distance) && shot.distance > 0).toBe(true);
});
