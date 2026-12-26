import { describe, expect, it } from 'vitest';
import type { GeneratedImageView } from '$lib/api/endpoints/images';
import { appendGeneratedImages } from './generated-image-pages';

const image = (id: string, favorite = false) => ({ id, favorite }) as GeneratedImageView;

describe('pages of generated images', () => {
  it('appends the next page', () => {
    expect(appendGeneratedImages([image('a'), image('b')], [image('c')]).map(({ id }) => id)).toEqual(['a', 'b', 'c']);
  });

  it('keeps what is on screen when it comes again', () => {
    expect(appendGeneratedImages([image('a'), image('b', true)], [image('b'), image('c')]))
      .toEqual([image('a'), image('b', true), image('c')]);
  });
});
