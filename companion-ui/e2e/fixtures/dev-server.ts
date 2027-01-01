import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Serves the sources of a front end on a free port. Vite takes port 0 for its own
 * default port, so the listener is ours, and Vite answers its requests and its
 * live-reload socket.
 */
export async function startDevServer(frontEnd: 'companion-ui' | 'admin-ui' = 'companion-ui'): Promise<{ origin: string; close(): Promise<void> }> {
  const repository = resolve(import.meta.dirname, '../../..');
  const root = join(repository, frontEnd);
  // Each front end has its own version of Vite, and plugins that work with no other.
  const { createServer } = await import(pathToFileURL(createRequire(join(root, 'package.json')).resolve('vite')).href) as typeof import('vite');
  const listener = createHttpServer();
  const vite = await createServer({
    root,
    logLevel: 'error',
    // A page stays as it was opened, also while somebody works on the sources.
    server: { middlewareMode: true, watch: null, hmr: { server: listener }, fs: { allow: [repository] } },
  });
  listener.on('request', vite.middlewares);
  await new Promise<void>(listening => listener.listen(0, '127.0.0.1', listening));
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Application fixture did not bind');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    async close() {
      await vite.close();
      listener.closeAllConnections();
      await new Promise(closed => listener.close(closed));
    },
  };
}
