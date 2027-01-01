// Builds the physics module from `physics/`. It is kept in the repository, so that a build of the page needs no Rust.
// `--check` only says whether it still belongs to its sources.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const crate = join(root, 'physics');
const target = join(root, 'src/lib/embodiment/physics');
const files = ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', '.cargo/config.toml', ...readdirSync(join(crate, 'src')).sort().map(file => `src/${file}`)];
const digest = list => {
  const hash = createHash('sha256');
  for (const [name, path] of list) hash.update(name).update('\0').update(readFileSync(path)).update('\0');
  return hash.digest('hex');
};
const stamp = () => `${JSON.stringify({
  sources: digest(files.map(file => [file, join(crate, file)])), module: digest([['solver.wasm', join(target, 'solver.wasm')]]),
}, null, 2)}\n`;

if (!process.argv.includes('--check')) {
  execFileSync('cargo', ['build', '--release'], { cwd: crate, stdio: 'inherit' });
  copyFileSync(join(crate, 'target/wasm32-unknown-unknown/release/companion_physics.wasm'), join(target, 'solver.wasm'));
  writeFileSync(join(target, 'solver.json'), stamp());
} else if (readFileSync(join(target, 'solver.json'), 'utf8') !== stamp()) {
  console.error('The physics module does not belong to its sources. Run `npm run physics:build`.');
  process.exitCode = 1;
}
