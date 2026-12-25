import { describe, expect, it } from 'vitest';
import { FIELD_OF_VIEW, Framing, STAGE_SHOTS, type Figure, type StageInsets, type StageShot } from './framing.js';

const HER: Figure = { x: 0, z: 0, floor: 0, knees: 0.45, hips: 0.85, shoulders: 1.24, eyes: 1.4, crown: 1.55, halfWidth: 0.2 };
const PHONE = 390 / 844;
const LANDSCAPE = 844 / 390;
const DESKTOP = 1440 / 900;
const NONE: StageInsets = { top: 0, bottom: 0 };

/** Heights and half width that fit between the page's own controls. */
function open(shot: StageShot, aspect: number, insets: StageInsets) {
  const framing = new Framing(HER, aspect, insets);
  const distance = framing.distance(shot);
  const target = framing.targetAt(distance);
  const height = 2 * distance * Math.tan(FIELD_OF_VIEW * Math.PI / 360);
  return {
    height,
    top: target + height / 2 - insets.top * height,
    bottom: target - height / 2 + insets.bottom * height,
    halfWidth: height * aspect / 2,
  };
}

describe.each([['phone', PHONE], ['phone on its side', LANDSCAPE], ['desktop', DESKTOP]])('Framing on a %s', (_, aspect) => {
  const inside: Readonly<Record<StageShot, number>> = {
    face: HER.shoulders, bust: HER.shoulders - 0.15, half: HER.hips, knees: HER.knees, full: HER.floor,
  };

  it.each(STAGE_SHOTS)('keeps what belongs to the %s shot free of controls, and her head below the edge', (shot) => {
    for (const insets of [NONE, { top: 0.08, bottom: 0.3 }]) {
      const seen = open(shot, aspect, insets);
      expect(seen.top).toBeGreaterThan(HER.crown);
      expect(seen.bottom).toBeLessThan(inside[shot]);
      if (shot !== 'full') expect(seen.top).toBeLessThan(HER.crown + 0.12);
    }
  });

  it('comes closer with every shot', () => {
    for (const insets of [NONE, { top: 0.08, bottom: 0.2 }]) {
      const heights = STAGE_SHOTS.map(shot => open(shot, aspect, insets).height);
      expect(heights).toEqual([...heights].sort((a, b) => a - b));
      expect(new Set(heights).size).toBe(STAGE_SHOTS.length);
    }
  });

  // A phone held upright is so narrow that her shoulders decide how close the camera comes.
  it('shows shoulders whole from the bust on, and room beside them for hands and tail', () => {
    expect(open('bust', aspect, NONE).halfWidth).toBeGreaterThan(HER.halfWidth * 0.9);
    expect(open('full', aspect, NONE).halfWidth).toBeGreaterThan(HER.halfWidth * 1.3);
  });

  it.each(STAGE_SHOTS)('looks at her from the height of her eyes in the %s shot', (shot) => {
    const framing = new Framing(HER, aspect, { top: 0.08, bottom: 0.2 });
    const distance = framing.distance(shot);
    expect(framing.targetAt(distance) + distance * Math.cos(framing.polar(shot))).toBeCloseTo(HER.eyes, 1);
  });

  it('allows a closer and a wider look than any shot, and leads the closest one to her eyes', () => {
    const framing = new Framing(HER, aspect, NONE);
    expect(framing.nearest).toBeLessThan(framing.distance('face'));
    expect(framing.farthest).toBeGreaterThanOrEqual(framing.distance('full'));
    expect(framing.targetAt(framing.nearest)).toBeCloseTo(HER.eyes);
    expect(framing.targetAt(framing.farthest * 2)).toBe(framing.targetAt(framing.distance('full')));
  });

  it('knows what a picture shows, also between two shots', () => {
    const framing = new Framing(HER, aspect, NONE);
    const seenAt = (distance: number): StageShot => framing.shotAt(distance, framing.targetAt(distance));
    // On a narrow screen a close shot shows more than its name says.
    if (aspect > 1) for (const shot of STAGE_SHOTS) expect(seenAt(framing.distance(shot))).toBe(shot);
    expect(seenAt(framing.distance('full'))).toBe('full');
    expect(seenAt(framing.farthest)).toBe('full');
    expect(seenAt(framing.nearest)).toBe('face');
    expect(seenAt(framing.distance('knees') * 0.99)).toBe('knees');
  });
});

it('still finds a view when the controls claim almost the whole screen', () => {
  const framing = new Framing(HER, 0.05, { top: 0.5, bottom: 0.6 });
  for (const shot of STAGE_SHOTS) expect(framing.distance(shot)).toBeGreaterThan(0);
  expect(Number.isFinite(framing.targetAt(framing.distance('full')))).toBe(true);
});
