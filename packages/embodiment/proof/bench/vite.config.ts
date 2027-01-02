import { resolve } from 'node:path';
import app from '../../app/vite.config.js';
import { policy } from '../../app/offline.js';
import { peers } from '../../in-repository.js';

/** The app as it is built, with a page that plays a scene instead of its panels. No other page waits for it, so it keeps no files. */
export default { ...app, root: import.meta.dirname, publicDir: resolve(import.meta.dirname, '../../app/public'), plugins: [peers, policy] };
