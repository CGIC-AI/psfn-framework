import { expect, it } from 'vitest';
import { isTyping, shortcutOf } from './keys.js';

const press = (key: string, more: KeyboardEventInit = {}): KeyboardEvent => new KeyboardEvent('keydown', { key, ...more });

it('knows the keys of the whole app', () => {
  expect([press('z', { ctrlKey: true }), press('Z', { metaKey: true, shiftKey: true }), press('y', { ctrlKey: true }), press('s', { ctrlKey: true }), press('z'), press('z', { ctrlKey: true, altKey: true })].map(shortcutOf))
    .toEqual(['undo', 'redo', 'redo', 'save', null, null]);
});

it('leaves keys alone while somebody writes', () => {
  document.body.innerHTML = '<input id="text"><input id="box" type="checkbox"><button id="button"></button>';
  expect(['text', 'box', 'button'].map(id => isTyping(document.getElementById(id)))).toEqual([true, false, false]);
  expect(isTyping(window)).toBe(false);
});
