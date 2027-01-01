import { resolve } from 'node:path';
import type { UserConfig } from 'vite';
import { INTERFACE, peers } from '../in-repository.js';

const PACKAGE = resolve(import.meta.dirname, '..');

/** The app sees only what the package offers. It takes that from the sources, so that it needs no build before its own. */
export default {
  root: import.meta.dirname,
  base: './',
  appType: 'mpa',
  plugins: [peers],
  resolve: { alias: {
    '@cgic/psfn-embodiment/actions': resolve(PACKAGE, 'src/actions.ts'),
    '@cgic/psfn-embodiment/worlds': resolve(PACKAGE, 'src/worlds.ts'),
    '@cgic/psfn-embodiment': resolve(PACKAGE, 'src/index.ts'),
  } },
  esbuild: { jsx: 'automatic' },
  worker: { format: 'es' },
  // three.js alone is larger than the size at which Vite begins to warn.
  build: { target: 'es2022', chunkSizeWarningLimit: 1200 },
  server: { host: '127.0.0.1', port: 18461, strictPort: true, fs: { allow: [PACKAGE, INTERFACE] } },
  preview: { host: '127.0.0.1', port: 18462, strictPort: true },
} satisfies UserConfig;
