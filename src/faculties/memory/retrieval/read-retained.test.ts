import { describe, expect, it, vi } from 'vitest';
import { readRetained } from './read-retained.js';

/** A store of the numbers 1..size, paged by `limit`. */
function numbers(size: number, limit: number) {
  const rows = Array.from({ length: size }, (_, index) => index + 1);
  return vi.fn((offset: number) => rows.slice(offset, offset + limit));
}

const isEven = (row: number): boolean => row % 2 === 0;

describe('readRetained', () => {
  it('counts only retained rows against the limit', async () => {
    const readPage = numbers(100, 3);
    await expect(readRetained({ limit: 3, readPage, rowId: String, isRetained: isEven }))
      .resolves.toEqual([2, 4, 6]);
    expect(readPage.mock.calls).toEqual([[0], [3]]);
  });

  it('stops at a short page when too few rows are retained', async () => {
    const readPage = numbers(5, 3);
    await expect(readRetained({ limit: 3, readPage, rowId: String, isRetained: isEven }))
      .resolves.toEqual([2, 4]);
    expect(readPage).toHaveBeenCalledTimes(2);
  });

  it('ends on a store that keeps returning the same rows', async () => {
    const readPage = vi.fn(() => [1, 3, 5]);
    await expect(readRetained({ limit: 3, readPage, rowId: String, isRetained: isEven }))
      .resolves.toEqual([]);
    expect(readPage).toHaveBeenCalledTimes(2);
  });
});
