import { createServer as createSocket, type AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { createServer } from 'vite';

/** The app as Vite serves it, on a free port. Vite reads port 0 as its own well-known default. */
export async function startDevServer(): Promise<{ origin: string; close: () => Promise<void> }> {
  const port = await new Promise<number>((found, failed) => {
    const probe = createSocket().once('error', failed);
    probe.listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address() as AddressInfo;
      probe.close(() => { found(free); });
    });
  });
  const server = await createServer({
    root: resolve(import.meta.dirname, '../..'), logLevel: 'error', server: { host: '127.0.0.1', port, strictPort: true },
  });
  await server.listen();
  return { origin: `http://127.0.0.1:${port}`, close: () => server.close() };
}
