import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';

/**
 * Without BROWSERS everything runs in Chromium, as it is installed here. BROWSERS=firefox,webkit chooses others; they and the fixed
 * pictures belong into the image that `packages/embodiment/tools/browsers.mjs` starts, where every version is pinned.
 */
type Project = NonNullable<PlaywrightTestConfig['projects']>[number];
/**
 * Chromium that is to draw in software from the start. Left to itself it looks for a graphics card first, and a page that is there
 * within its first tenths of a second loses its picture when it changes over.
 */
const SOFTWARE = ['--disable-gpu'];
const PICTURES = 'embodiment-pictures.spec.ts';
const BROWSERS: Readonly<Record<string, Project>> = {
  chromium: { testIgnore: PICTURES, use: { browserName: 'chromium', launchOptions: { args: SOFTWARE } } },
  // Without a graphics card Firefox draws WebGL only in a window, and only when somebody insists.
  firefox: { testIgnore: PICTURES, use: { browserName: 'firefox', headless: false, launchOptions: { firefoxUserPrefs: { 'webgl.force-enabled': true } } } },
  webkit: { testIgnore: PICTURES, use: { browserName: 'webkit' } },
  // What Safari on a phone has in common with WebKit here: its size, its points, its name and fingers. It is no phone.
  phone: { testMatch: 'embodiment-presence.spec.ts', use: devices['iPhone 15'] },
  // A picture is the same only where the same software draws it.
  pictures: {
    testMatch: PICTURES,
    snapshotPathTemplate: '{testDir}/pictures/{arg}{ext}',
    use: { browserName: 'chromium', launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--force-color-profile=srgb'] } },
  },
};
const projects = process.env.BROWSERS?.split(',').map((name): Project => {
  const project = BROWSERS[name];
  if (!project) throw new Error(`There is no browser ${name}. BROWSERS takes ${Object.keys(BROWSERS).join(', ')}.`);
  return { name, ...project };
});

export default defineConfig({
  testDir: './e2e',
  outputDir: process.env.PLAYWRIGHT_OUTPUT ?? './test-results',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  ...projects ? { projects } : { testIgnore: PICTURES },
  use: {
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...!projects && { launchOptions: { args: SOFTWARE } },
  },
});
