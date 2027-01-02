import { resolve } from 'node:path';
import { INTERFACE } from '../in-repository.js';
import app from './vite.config.js';

/** Unit tests of the app: `npx vitest run --config ../packages/embodiment/app/vitest.config.ts` in `companion-ui`. */
export default {
  root: import.meta.dirname,
  plugins: app.plugins.slice(0, 1),
  resolve: { alias: {
    ...app.resolve.alias,
    vitest: resolve(INTERFACE, 'node_modules/vitest'),
    '@testing-library/react': resolve(INTERFACE, 'node_modules/@testing-library/react'),
  } },
  define: app.define,
  esbuild: app.esbuild,
  test: { environment: 'jsdom', include: ['src/**/*.test.{ts,tsx}'] },
};
