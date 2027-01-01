import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

const WORKER = 'service-worker.js';

/** Writes the service worker, which has to know every file of the app, and a version that changes with any of them. */
export function offline(): Plugin {
  let directory = '';
  return {
    name: 'offline',
    apply: 'build',
    configResolved({ root, build }) { directory = resolve(root, build.outDir); },
    // Only now is every file there as a browser gets it.
    async writeBundle() {
      const found = await readdir(directory, { recursive: true, withFileTypes: true });
      const files = found.filter(one => one.isFile()).map(one => resolve(one.parentPath, one.name).slice(directory.length + 1).replaceAll('\\', '/'))
        .filter(file => file !== WORKER).sort();
      const source = await readFile(resolve(import.meta.dirname, WORKER), 'utf8');
      const sum = createHash('sha256').update(source);
      for (const file of files) sum.update(file).update(await readFile(resolve(directory, file)));
      // The page is asked for by its folder.
      const list = JSON.stringify(files.map(file => (file === 'index.html' ? './' : file)));
      await writeFile(resolve(directory, WORKER), source.replace('__VERSION__', sum.digest('hex').slice(0, 16)).replace('__FILES__', () => list));
    },
  };
}

/** What the built app may load and talk to: itself, and a controller that the person has approved. */
const POLICY = [
  "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self' 'unsafe-inline'", "img-src 'self' blob: data:",
  "connect-src 'self' blob: wss: ws://localhost:* ws://127.0.0.1:*", "object-src 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ');

export const policy: Plugin = {
  name: 'policy',
  apply: 'build',
  transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: POLICY }, injectTo: 'head-prepend' }],
};
