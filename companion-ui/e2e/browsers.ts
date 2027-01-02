import { test, type Page } from '@playwright/test';

/** Words of a browser about a part of the page that it does not know and may leave out, and about a size that it tells one picture later. */
export const HARMLESS = /^(?:Viewport argument key "interactive-widget" not recognized|ResizeObserver loop completed with undelivered notifications)/u;

/**
 * What a browser remarks about a picture that is as it should be: that a test read it back, that the stage gave its context up when it
 * closed, that how a shadow is smoothed is left to the graphics card, and that it empties a texture before its first use. Firefox warns of
 * all of it, Chromium only of the first.
 */
export const REMARK = /ReadPixels|WebGL context was lost\.|WebGL warning: (?:delete\w+: `obj` is from a different \(or lost\) WebGL context|\w+: Depth texture comparison requests|\w+: Tex image TEXTURE_2D level 0 is incurring lazy initialization)/u;

/** Ends a test in every other browser. `tools/browsers.mjs` of the package counts it as unsupported there, and says why. */
export function needsChromium(page: Page, why: string): void {
  test.skip(page.context().browser()!.browserType().name() !== 'chromium', `unsupported: ${why}`);
}
