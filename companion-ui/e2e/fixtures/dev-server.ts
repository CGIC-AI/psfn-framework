import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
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
  const vites = await import(pathToFileURL(createRequire(join(root, 'package.json')).resolve('vite')).href) as typeof import('vite');
  // With BUILT=1 the pages of the stage are what somebody would download, and not its sources.
  if (process.env.BUILT && frontEnd === 'companion-ui') return serveBuilt(vites, root, repository);
  const { createServer } = vites;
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

/** Builds the pages of the stage and serves the files, under the addresses that they have on the development server. */
async function serveBuilt({ build, preview }: typeof import('vite'), root: string, repository: string): Promise<{ origin: string; close(): Promise<void> }> {
  const outDir = await mkdtemp(join(tmpdir(), 'embodiment-pages-'));
  const pages = (await readdir(join(root, 'e2e/fixtures'))).filter(file => /^embod.+\.html$/u.test(file)).map(file => join(root, 'e2e/fixtures', file));
  const common = { configFile: false, root, base: '/companion-ui/', publicDir: false, logLevel: 'error' } as const;
  await build({ ...common, worker: { format: 'es' }, build: { target: 'es2022', outDir, emptyOutDir: true, assetsInlineLimit: 0, chunkSizeWarningLimit: 4000, rollupOptions: { input: pages } } });
  const server = await preview({ ...common, build: { outDir }, preview: { host: '127.0.0.1', port: 0, strictPort: false }, plugins: [{
    name: 'files-of-the-sample',
    configurePreviewServer({ middlewares }) {
      middlewares.use('/companion-ui/@fs', (request, response, next) => {
        const file = resolve('/', `.${decodeURIComponent(new URL(request.url!, 'http://localhost').pathname)}`);
        if (file.startsWith(join(repository, 'packages/embodiment/sample') + sep)) createReadStream(file).on('error', next).pipe(response); else next();
      });
    },
  }] });
  return {
    origin: new URL(server.resolvedUrls!.local[0]!).origin,
    async close() {
      await server.close();
      await rm(outDir, { force: true, recursive: true });
    },
  };
}
