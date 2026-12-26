import type { GeneratedImageView } from '$lib/api/endpoints/images';

/**
 * The images on screen and the next page behind them. Between two pages the list may move, and what is on screen
 * already must not come twice.
 */
export function appendGeneratedImages(
  shown: readonly GeneratedImageView[],
  next: readonly GeneratedImageView[],
): GeneratedImageView[] {
  const ids = new Set(shown.map(({ id }) => id));
  return [...shown, ...next.filter(({ id }) => !ids.has(id))];
}
