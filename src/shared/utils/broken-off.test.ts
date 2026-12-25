import { describe, expect, it } from 'vitest';
import { markBrokenOff } from './broken-off.js';

describe('markBrokenOff', () => {
  it('shows that somebody was interrupted, unless a sentence had just ended', () => {
    expect(markBrokenOff('And tomorrow we ')).toBe('And tomorrow we —');
    expect(markBrokenOff('First,')).toBe('First, —');
    expect(markBrokenOff('That was all.\n')).toBe('That was all.');
    expect(markBrokenOff('*smiles*')).toBe('*smiles*');
    expect(markBrokenOff('')).toBe('');
  });
});
