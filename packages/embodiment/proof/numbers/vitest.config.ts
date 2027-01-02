import { resolve } from 'node:path';
import { INTERFACE, peers } from '../../in-repository.js';

/** Scenarios in numbers: `npm run replay` runs them, and `npm run check` as well. */
export default {
  root: import.meta.dirname,
  cacheDir: resolve(INTERFACE, 'node_modules/.vite'),
  plugins: [peers],
  resolve: { alias: { vitest: resolve(INTERFACE, 'node_modules/vitest') } },
  test: { environment: 'node', include: ['*.test.ts'], testTimeout: 60_000 },
};
