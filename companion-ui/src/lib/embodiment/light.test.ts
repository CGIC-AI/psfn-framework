import { describe, expect, it } from 'vitest';
import { mixRigs, rigFor } from './light.js';
import { STAGE_LIGHTS } from './scene.js';

describe('the light on her', () => {
  it.each(STAGE_LIGHTS)('leaves a drawn figure one clear direction by %s, in every room', (light) => {
    for (const backdrop of ['apartment', 'studio', 'picture'] as const) {
      const { key, fill } = rigFor('anime', backdrop, light);
      // A second light from the front would wash the step between light and shade away.
      expect(fill.intensity).toBeLessThan(key.intensity * 0.2);
    }
  });

  it('is as bright in the studio by day as it always was when she is not drawn', () => {
    const { key, fill, rims } = rigFor('natural', 'studio', 'day');
    expect([key, fill, ...rims].map(({ intensity }) => intensity)).toEqual([0.35, 0.9, 0.7, 1.2]);
  });

  it('gets darker towards the night', () => {
    for (const look of ['anime', 'natural'] as const) for (const backdrop of ['apartment', 'studio'] as const) {
      const levels = (['day', 'evening', 'night'] as const).map((light) => {
        const { key, fill, above } = rigFor(look, backdrop, light);
        return key.intensity + fill.intensity + above[1];
      });
      expect(levels).toEqual([...levels].sort((a, b) => b - a));
    }
  });

  it('passes smoothly from one rig to the other', () => {
    const [day, night] = [rigFor('anime', 'apartment', 'day'), rigFor('anime', 'apartment', 'night')];
    expect(mixRigs(day, night, 0)).toEqual(day);
    expect(mixRigs(day, night, 1).key.color.map(part => Math.round(part * 1000))).toEqual(night.key.color.map(part => Math.round(part * 1000)));
    expect(mixRigs(day, night, 0.5).key.intensity).toBeCloseTo((day.key.intensity + night.key.intensity) / 2);
  });
});
