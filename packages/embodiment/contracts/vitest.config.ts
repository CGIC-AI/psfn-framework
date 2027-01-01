import { resolve } from 'node:path';
import { INTERFACE, peers } from '../in-repository.js';

/** The contracts: `npm run contracts:check`. */
export default {
  root: import.meta.dirname,
  cacheDir: resolve(INTERFACE, 'node_modules/.vite'),
  plugins: [peers],
  resolve: { alias: Object.fromEntries(['vitest', 'ajv', 'typescript'].map(name => [name, resolve(INTERFACE, 'node_modules', name)])) },
  test: { environment: 'node', include: ['*.test.ts'], testTimeout: 60_000 },
};
