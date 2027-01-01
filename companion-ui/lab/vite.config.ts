import { createReadStream, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { mergeConfig, type Plugin } from 'vite';
import app from '../vite.config.js';

/** Serves a private avatar folder to the lab page, and only on this machine. Nothing of it enters a build. */
function avatarFolder(folder: string | undefined): Plugin {
  return {
    name: 'lab-avatar', apply: 'serve',
    configureServer({ middlewares }) {
      middlewares.use('/companion-ui/lab-avatar/', (request, response) => {
        const root = resolve(folder ?? '');
        const file = resolve(root, `.${decodeURIComponent(new URL(request.url ?? '/', 'http://lab').pathname)}`);
        const size = folder && file.startsWith(root + sep) ? statSync(file, { throwIfNoEntry: false })?.size : undefined;
        if (size === undefined) { response.writeHead(404).end(); return; }
        response.writeHead(200, { 'content-type': file.endsWith('.json') ? 'application/json' : 'model/gltf-binary', 'content-length': size });
        createReadStream(file).pipe(response);
      });
    },
  };
}

export default mergeConfig(app, {
  plugins: [avatarFolder(process.env.AVATAR_FOLDER)],
  server: { host: '127.0.0.1', port: 18431, strictPort: true, fs: { allow: [resolve(import.meta.dirname, '../..')] } },
});
