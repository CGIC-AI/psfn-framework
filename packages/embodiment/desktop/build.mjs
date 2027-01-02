// Packs the app as a program for the desktop of this computer, and writes down what came out.
//
//   npm run desktop:build              on Linux in a container, so that it needs nothing but docker
//   npm run desktop:build -- --others  also an installer for Windows, and whether the compiler takes the program for macOS
//   npm run desktop:build -- --native  with Rust and cargo-tauri of this computer: the way on Windows and macOS
//
// The packages and their evidence lie in `artifacts/desktop-build/<run>/`. The sources are copied first, so nothing is written beside them.
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { ARTIFACTS, digestOf, folderOf, INTERFACE, newRun, PACKAGE, provenance, writeEvidence } from '../proof/evidence.mjs';
import { image, PERSON } from './container.mjs';

const { values: { native, others } } = parseArgs({ options: { native: { type: 'boolean', default: process.platform !== 'linux' }, others: { type: 'boolean' } } });
const WORK = join(ARTIFACTS, 'desktop-work');
const BUNDLES = { linux: 'deb,rpm,appimage', win32: 'nsis', darwin: 'dmg' }[process.platform];
const FILES = ['Cargo.toml', 'Cargo.lock', 'build.rs', 'tauri.conf.json', 'src', 'icons'];

const made = await provenance();
const run = newRun(made);
const folder = folderOf('desktop-build', run);
const log = [];
const checks = [];

function step(name, command, args, options = {}) {
  console.log(`${name} …`);
  const began = Date.now();
  const { status, stdout, stderr, error } = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...options });
  const text = `${stdout ?? ''}${stderr ?? ''}${error ?? ''}`;
  log.push(`== ${name}`, text);
  checks.push({ name, outcome: status === 0 ? 'passed' : 'failed', ms: Date.now() - began });
  if (status === 0) return text;
  console.error(text.split('\n').slice(-40).join('\n'));
  throw new Error(`This has not worked: ${name}.`);
}
/** Runs in the copy of the sources, where the program belongs. */
const cargo = (name, ...args) => (native
  ? step(name, 'cargo', args, { cwd: join(WORK, 'desktop'), env: { ...process.env, CARGO_TARGET_DIR: join(WORK, 'target') } }) : inContainer(name, 'linux', 'cargo', ...args));
function inContainer(name, stage, ...command) {
  return step(name, 'docker', [
    'run', '--rm', '--init', '--user', PERSON.join(':'), '-v', `${WORK}:/work`, '-w', '/work/desktop',
    ...Object.entries({ HOME: '/tmp', CARGO_HOME: '/work/cargo', CARGO_TARGET_DIR: '/work/target', APPIMAGE_EXTRACT_AND_RUN: '1' }).flatMap(pair => ['-e', pair.join('=')]),
    image(stage), ...command,
  ]);
}

const WINDOWS = 'x86_64-pc-windows-gnu';
const packagesIn = folder => readdirSync(folder, { recursive: true, encoding: 'utf8' })
  .filter(file => /^(?:deb|rpm|appimage|nsis|dmg)[\\/][^\\/]+\.(?:deb|rpm|AppImage|exe|dmg)$/u.test(file)).map(file => join(folder, file));
/** No compiler for the C parts of macOS is here. They stay empty, because nothing is put together of them. */
const EMPTY_C = `printf '#!/bin/sh\\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && : > "$2"; shift; done\\n' > /tmp/cc; printf '#!/bin/sh\\n' > /tmp/ar; chmod +x /tmp/cc /tmp/ar;`;

let packages = [];
let outcome = 'failed';
try {
  mkdirSync(join(WORK, 'desktop'), { recursive: true });
  for (const file of FILES) {
    rmSync(join(WORK, 'desktop', file), { recursive: true, force: true });
    cpSync(join(import.meta.dirname, file), join(WORK, 'desktop', file), { recursive: true });
  }
  step('the page', process.execPath, [join(INTERFACE, 'node_modules/vite/bin/vite.js'), 'build', '--config', join(PACKAGE, 'app/vite.config.ts'), '--outDir', join(WORK, 'app/dist'), '--emptyOutDir']);
  for (const old of ['', WINDOWS]) rmSync(join(WORK, 'target', old, 'release/bundle'), { recursive: true, force: true });
  cargo('the tests of the program', 'test', '--locked');
  cargo(`the packages ${BUNDLES}`, 'tauri', 'build', '--bundles', BUNDLES, '--', '--locked');
  const found = packagesIn(join(WORK, 'target/release/bundle'));
  if (others && !native) {
    inContainer('an installer for Windows', 'others', 'cargo', 'tauri', 'build', '--target', WINDOWS, '--bundles', 'nsis', '--', '--locked');
    found.push(...packagesIn(join(WORK, 'target', WINDOWS, 'release/bundle')));
    inContainer('what the compiler says to it for macOS', 'others', 'sh', '-c', `${EMPTY_C} CC=/tmp/cc AR=/tmp/ar cargo check --tests --locked --target aarch64-apple-darwin`);
  }
  for (const file of found) copyFileSync(file, join(folder, basename(file)));
  packages = await Promise.all(found.map(async (file) => {
    const copy = join(folder, basename(file));
    return { file: basename(file), bytes: statSync(copy).size, sha256: await digestOf(copy) };
  }));
  if (packages.length !== BUNDLES.split(',').length + (others && !native ? 1 : 0)) throw new Error(`Only these packages were made: ${packages.map(({ file }) => file).join(', ')}.`);
  outcome = 'passed';
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  // The folders of this computer are nobody's business.
  writeFileSync(join(folder, 'build.log'), log.join('\n').replaceAll(WORK, '<work>').replaceAll(PACKAGE, '<package>'));
  const host = native ? 'this computer' : `container ${image()}`;
  writeEvidence('desktop-build', run, made, {
    title: 'The app packed as a program', outcome, host, checks, packages, signed: false, log: 'build.log',
    open: native ? [] : [others ? 'pending-device: the installer for Windows, which was never started' : 'skipped: Windows. Run it with --others', 'pending-device: a package for macOS, which only a Mac can make'],
  });
}
for (const { file, bytes } of packages) console.log(`${(bytes / 1e6).toFixed(1).padStart(6)} MB  ${file}`);
console.log(`${outcome}: artifacts/desktop-build/${run}`);
