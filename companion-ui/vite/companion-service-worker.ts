import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

const CACHE_PREFIX = 'psfn-companion-ui-';
const APP_SCOPE = '/companion-ui/';
const STATIC_APP_SHELL = [
  '',
  'index.html',
  'manifest.webmanifest',
  'icon.svg',
  'icon-maskable.svg',
  'icon-192.png',
  'icon-512.png',
  'icon-maskable-512.png',
  'apple-touch-icon.png',
];

function sha256(content: string | Uint8Array): Buffer {
  return createHash('sha256').update(content).digest();
}

function replaceRequiredPlaceholder(source: string, placeholder: string, value: string): string {
  const first = source.indexOf(placeholder);
  if (first < 0 || source.indexOf(placeholder, first + placeholder.length) >= 0) {
    throw new Error(`Service-worker template must contain exactly one ${placeholder} placeholder`);
  }
  return source.replace(placeholder, value);
}

export function companionServiceWorker(): Plugin {
  let projectRoot = '';
  let outDir = '';
  return {
    name: 'psfn-companion-service-worker',
    apply: 'build',
    configResolved(config) {
      projectRoot = config.root;
      outDir = resolve(config.root, config.build.outDir);
    },
    // Only now is every file there as a browser gets it, the page and the icons too.
    async writeBundle(_options, bundle) {
      const assets = Object.entries(bundle)
        // Pictures and shapes of a room, and physics, are fetched when somebody first sees them; the browser keeps them itself.
        .filter(([fileName]) => fileName.startsWith('assets/') && !/^assets\/rapier-|\.(?:map|glb|webp|wasm)$/u.test(fileName))
        // The stage can also be edited, looked into, stepped into and given a package with clothes, which no page of this app asks it for.
        .filter(([, file]) => !(file.type === 'chunk' && file.moduleIds.some(id => /\/embodiment\/(?:debug|editing|immersive|wardrobe)\//u.test(id))))
        .map(([fileName]) => fileName)
        .sort();
      const appShell = JSON.stringify(await Promise.all([...STATIC_APP_SHELL, ...assets].map(async (path) => [
        `${APP_SCOPE}${path}`,
        sha256(await readFile(resolve(outDir, path || 'index.html'))).toString('base64'),
      ])));
      const template = await readFile(resolve(projectRoot, 'service-worker/sw.js'), 'utf8');
      const withCacheName = replaceRequiredPlaceholder(
        template,
        '__PSFN_COMPANION_UI_CACHE_NAME__',
        JSON.stringify(`${CACHE_PREFIX}${sha256(appShell).toString('hex').slice(0, 16)}`),
      );
      const withAppScope = replaceRequiredPlaceholder(
        withCacheName,
        '__PSFN_COMPANION_UI_APP_SCOPE__',
        JSON.stringify(APP_SCOPE),
      );
      const rendered = replaceRequiredPlaceholder(
        withAppScope,
        '__PSFN_COMPANION_UI_APP_SHELL__',
        appShell,
      );
      await writeFile(resolve(outDir, 'sw.js'), rendered);
    },
  };
}
