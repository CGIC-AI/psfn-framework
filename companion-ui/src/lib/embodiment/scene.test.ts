import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeScreen, FIRST_SCENE, followPicks } from './scene.js';

afterEach(() => { vi.unstubAllGlobals(); });

describe('what she picks herself', () => {
  it('is followed once, whatever comes again with it', () => {
    const light = { id: 'one', word: 'evening' } as const;
    const first = followPicks({ backdrop: null, light }, {});
    expect(first).toEqual({ change: { light: 'evening' }, followed: { light: 'one' } });
    expect(followPicks({ backdrop: null, light }, first!.followed)).toBeNull();
    expect(followPicks({ backdrop: { id: 'two', word: 'studio' }, light }, first!.followed))
      .toEqual({ change: { backdrop: 'studio' }, followed: { light: 'one', backdrop: 'two' } });
  });

  it('counts as one when both came in one action', () => {
    expect(followPicks({ backdrop: { id: 'one', word: 'studio' }, light: { id: 'one', word: 'night' } }, {}))
      .toEqual({ change: { backdrop: 'studio', light: 'night' }, followed: { backdrop: 'one', light: 'one' } });
  });
});

it.each([
  ['a computer', false, 1920, 1080, 'computer'],
  ['a phone', true, 412, 915, 'phone'],
  ['a phone on its side', true, 915, 412, 'phone'],
  ['a tablet', true, 820, 1180, 'tablet'],
])('describes %s', (_name, coarse, width, height, form) => {
  vi.stubGlobal('matchMedia', () => ({ matches: coarse }));
  vi.stubGlobal('screen', { width, height });
  // The scene also holds what is no business of hers.
  expect(describeScreen({ ...FIRST_SCENE, shot: 'half', figure: 'own', drawn: 'still' }))
    .toEqual({ form, shot: 'half', backdrop: 'apartment', light: 'day', figure: 'own', drawn: 'still' });
});
