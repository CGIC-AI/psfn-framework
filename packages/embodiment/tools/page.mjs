import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const HERE = import.meta.dirname;
const INTERFACE = resolve(HERE, '../../../companion-ui');

/**
 * Opens the page in a folder beside this file. It can use the sources of the engine, and finds the files of `sample` under
 * `/sample/`. CHROME names a browser that draws on a graphics card; otherwise it is the one of Playwright, which draws in software.
 */
export async function openPage({ folder, sample, port, cache, viewport }) {
  const requireThere = createRequire(join(INTERFACE, 'package.json'));
  const { chromium } = requireThere('@playwright/test');
  const { createServer } = await import(requireThere.resolve('vite').replace(/index\.cjs$/u, 'dist/node/index.js'));
  const server = await createServer({
    configFile: false, root: join(HERE, folder), appType: 'mpa', logLevel: 'error', cacheDir: cache, optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'sample',
      resolveId(id, importer) { return /^(?:three|@pixiv)(?:\/|$)/u.test(id) && !importer?.startsWith(INTERFACE) ? this.resolve(id, join(INTERFACE, 'package.json'), { skipSelf: true }) : null; },
      configureServer({ middlewares }) { middlewares.use('/sample', (request, response) => { response.end(readFileSync(join(sample, new URL(request.url, 'http://localhost').pathname))); }); },
    }],
    server: { host: '127.0.0.1', port, strictPort: true, hmr: false, watch: null, fs: { allow: [resolve(HERE, '../../..')] } },
  });
  await server.listen();
  // With gl-egl some graphics drivers leave out whole meshes now and then, also without any garment.
  const { CHROME } = process.env;
  const browser = await chromium.launch(CHROME
    ? { executablePath: CHROME, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=gl'] }
    : { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport });
  page.on('pageerror', error => { console.error(error); });
  await page.goto(server.resolvedUrls.local[0]);
  return { page, async close() { await browser.close(); await server.close(); } };
}
