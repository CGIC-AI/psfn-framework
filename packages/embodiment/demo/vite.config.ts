import { resolve } from 'node:path';
import type { Plugin, UserConfig } from 'vite';

const PACKAGE = resolve(import.meta.dirname, '..');
const INTERFACE = resolve(PACKAGE, '../../companion-ui');

/** In this repository the packages that the stage needs lie with `companion-ui`. Elsewhere npm puts them where they belong. */
const peers: Plugin = {
  name: 'peers',
  enforce: 'pre',
  resolveId(id, importer) {
    return /^(?:three|@pixiv|@dimforge)(?:\/|$)/u.test(id) && !importer?.startsWith(INTERFACE)
      ? this.resolve(id, resolve(INTERFACE, 'package.json'), { skipSelf: true }) : null;
  },
};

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
