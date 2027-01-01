import { resolve } from 'node:path';
import type { UserConfig } from 'vite';
import { INTERFACE, peers } from '../in-repository.js';

const PACKAGE = resolve(import.meta.dirname, '..');

export default {
  root: import.meta.dirname,
  base: './',
  appType: 'mpa',
  plugins: [peers],
  resolve: { alias: {
    '@cgic/psfn-embodiment/actions': resolve(PACKAGE, 'dist/actions.js'),
    '@cgic/psfn-embodiment/worlds': resolve(PACKAGE, 'dist/worlds.js'),
    '@cgic/psfn-embodiment': resolve(PACKAGE, 'dist/index.js'),
  } },
  optimizeDeps: { noDiscovery: true },
  // three.js alone is larger than the size at which Vite begins to warn.
  build: { target: 'es2022', chunkSizeWarningLimit: 1200 },
  server: { host: '127.0.0.1', port: 18441, strictPort: true, fs: { allow: [PACKAGE, INTERFACE] } },
} satisfies UserConfig;
