// Builds the package into dist/: scripts and files with the Vite of companion-ui, types with the tsup of the repository.
import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { resolve } from 'node:path';

const HERE = import.meta.dirname;
const REPOSITORY = resolve(HERE, '../..');
const run = (script, ...args) => { execFileSync(process.execPath, [resolve(REPOSITORY, script), ...args], { cwd: HERE, stdio: 'inherit' }); };

run('companion-ui/node_modules/vite/bin/vite.js', 'build', '--config', 'vite.config.ts');
run('node_modules/tsup/dist/cli-default.js', 'src/index.ts', 'src/actions.ts', 'src/worlds.ts', '--dts-only', '--format', 'esm', '--out-dir', 'dist', '--tsconfig', 'tsconfig.json', '--no-config');
copyFileSync(resolve(REPOSITORY, 'LICENSE'), resolve(HERE, 'LICENSE'));
