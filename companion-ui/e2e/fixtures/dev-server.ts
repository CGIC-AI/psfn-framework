import { createServer as createHttpServer } from 'node:http';
import { resolve } from 'node:path';
import { createServer } from 'vite';

/**
 * Serves the application sources on a free port. Vite takes port 0 for its own
 * default port, so the listener is ours and Vite only answers the requests.
 */
export async function startDevServer(): Promise<{ origin: string; close(): Promise<void> }> {
  const vite = await createServer({
    root: resolve(import.meta.dirname, '../..'),
    logLevel: 'error',
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  const listener = createHttpServer(vite.middlewares);
  await new Promise<void>(listening => listener.listen(0, '127.0.0.1', listening));
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Application fixture did not bind');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    async close() {
      listener.closeAllConnections();
      await new Promise(closed => listener.close(closed));
      await vite.close();
    },
  };
}
