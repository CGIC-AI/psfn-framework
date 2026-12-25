import { describe, expect, it } from 'vitest';
import {
  COMPANION_SCREEN_BACKDROPS,
  COMPANION_SCREEN_DRAWN,
  COMPANION_SCREEN_FIGURES,
  COMPANION_SCREEN_FORMS,
  COMPANION_SCREEN_SHOTS,
  parseCompanionScreen,
} from './companion-screen.js';

const SCREEN = { form: 'phone', shot: 'half', backdrop: 'apartment', light: 'day', figure: 'own', drawn: 'moving' };

describe('companion screen contract', () => {
  it('fixes the words a page and the gateway share', () => {
    expect(COMPANION_SCREEN_FORMS).toEqual(['phone', 'tablet', 'computer']);
    expect(COMPANION_SCREEN_SHOTS).toEqual(['face', 'bust', 'half', 'knees', 'full']);
    expect(COMPANION_SCREEN_BACKDROPS).toEqual(['apartment', 'studio', 'picture']);
    expect(COMPANION_SCREEN_FIGURES).toEqual(['own', 'file']);
    expect(COMPANION_SCREEN_DRAWN).toEqual(['moving', 'still']);
  });

  it('accepts a complete description', () => {
    expect(parseCompanionScreen(SCREEN)).toEqual(SCREEN);
    const other = { ...SCREEN, backdrop: 'picture', figure: 'file', drawn: 'still' };
    expect(parseCompanionScreen(other)).toEqual(other);
  });

  it.each([
    ['no object', 'phone'],
    ['a list', [SCREEN]],
    ['a form that is text of the page', { ...SCREEN, form: 'my private phone' }],
    ['a missing shot', { ...SCREEN, shot: undefined }],
    ['an unknown backdrop', { ...SCREEN, backdrop: 'beach' }],
    ['an unknown light', { ...SCREEN, light: 'red' }],
    ['an unknown figure', { ...SCREEN, figure: 'other' }],
    ['nothing about how it is drawn', { ...SCREEN, drawn: undefined }],
    ['anything more', { ...SCREEN, place: 'home' }],
  ])('refuses %s', (_label, value) => {
    expect(() => parseCompanionScreen(value)).toThrow(/companion screen/u);
  });
});
