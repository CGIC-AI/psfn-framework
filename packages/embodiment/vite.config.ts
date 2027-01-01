import { basename, dirname, resolve } from 'node:path';
import type { Plugin, UserConfig } from 'vite';

const NEIGHBOUR = /new URL\(\s*'(\.\/[^']+)',\s*import\.meta\.url\s*\)/gu;

/**
 * Ships the worker, its WebAssembly and the room as files of their own. In a library Vite would write them into the
 * script as text. The address of each stays `new URL('./file', import.meta.url)`, which a browser understands without
 * a build and which the bundler of whoever installs the package knows how to follow.
 */
function neighbours(): Plugin {
  return {
    name: 'neighbours',
    enforce: 'pre',
    async transform(code, id) {
      const found = [...code.matchAll(NEIGHBOUR)];
      if (found.length === 0) return null;
      let changed = code;
      for (const [whole, file] of found) {
        const path = resolve(dirname(id), file!);
        const reference = this.emitFile(path.endsWith('.ts')
          ? { type: 'chunk', id: path }
          : { type: 'asset', name: basename(path), originalFileName: path, source: await this.fs.readFile(path) });
        changed = changed.replace(whole, `import.meta.ROLLUP_FILE_URL_${reference}`);
      }
      return { code: changed, map: null };
    },
    resolveFileUrl: ({ relativePath }) => `new URL('./${relativePath}', import.meta.url)`,
  };
}

export default {
  root: import.meta.dirname,
  publicDir: false,
  plugins: [neighbours()],
  build: {
    target: 'es2022',
    minify: false,
    lib: { entry: { index: 'src/index.ts', actions: 'src/actions.ts', worlds: 'src/worlds.ts' }, formats: ['es'] },
    rollupOptions: {
      external: [/^three(?:\/|$)/u, /^@pixiv\//u, /^@dimforge\//u],
      output: { assetFileNames: 'assets/[name][extname]' },
    },
  },
} satisfies UserConfig;
