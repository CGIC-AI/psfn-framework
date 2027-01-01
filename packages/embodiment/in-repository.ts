import { resolve } from 'node:path';
import type { Plugin } from 'vite';

export const INTERFACE = resolve(import.meta.dirname, '../../companion-ui');

/** In this repository the packages that the stage and the app need lie with `companion-ui`. Elsewhere npm puts them where they belong. */
export const peers: Plugin = {
  name: 'peers',
  enforce: 'pre',
  resolveId(id, importer) {
    return /^(?:three|react|react-dom|@pixiv|@dimforge)(?:\/|$)/u.test(id) && !importer?.startsWith(INTERFACE)
      ? this.resolve(id, resolve(INTERFACE, 'package.json'), { skipSelf: true }) : null;
  },
};
