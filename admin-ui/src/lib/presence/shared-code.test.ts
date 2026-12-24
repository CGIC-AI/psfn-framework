import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { alias, dedupe } from '../../../shared-code.ts';

const GARDEN = resolve(import.meta.dirname, '../../..');
const REPO = resolve(GARDEN, '..');
const SHARED = resolve(GARDEN, alias.$companion);
const read = (...path: string[]): string => readFileSync(resolve(...path), 'utf8');

/** Everything a file imports, without Vite's `?worker&url`. */
function importsOf(file: string): string[] {
  // A Svelte file is not TypeScript, but its import statements are.
  return ts.preProcessFile(read(file), true, true).importedFiles.map(({ fileName }) => fileName.replace(/\?.*$/u, ''));
}

function resolveSource(base: string, specifier: string): string {
  const path = resolve(base, specifier);
  return path.endsWith('.js') ? path.replace(/\.js$/u, '.ts') : path;
}

/** The files behind the Garden's `$companion` imports, and the packages those of the PWA need. */
function sharedClosure(): { files: string[]; packages: string[] } {
  const pending = readdirSync(resolve(GARDEN, 'src'), { recursive: true, encoding: 'utf8' })
    .filter(path => /\.(?:svelte|ts)$/u.test(path))
    .flatMap(path => importsOf(resolve(GARDEN, 'src', path)))
    .filter(specifier => specifier.startsWith('$companion/'))
    .map(specifier => resolveSource(SHARED, specifier.slice('$companion/'.length)));
  const files = new Set<string>();
  const packages = new Set<string>();
  for (let file = pending.pop(); file; file = pending.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    for (const specifier of importsOf(file)) {
      if (specifier.startsWith('.')) pending.push(resolveSource(resolve(file, '..'), specifier));
      else if (file.startsWith(SHARED)) packages.add(/^(?:@[^/]+\/)?[^/]+/u.exec(specifier)![0]);
    }
  }
  return { files: [...files].map(file => relative(REPO, file)).sort(), packages: [...packages].sort() };
}

describe('the files the Garden shares with the PWA', () => {
  const { files, packages } = sharedClosure();

  it('are all in the image that builds the Garden', () => {
    expect(files).toContain('companion-ui/src/lib/embodiment/stage.ts');
    // The build stage copies the whole of `src` for the runtime.
    expect(files.filter(file => !/^(?:companion-ui\/src\/lib|src)\//u.test(file))).toEqual([]);

    const steps = read(REPO, 'docker/Dockerfile.agent').split('\n');
    const build = steps.indexOf('RUN npm run garden:build');
    for (const copy of ['COPY src/ ./src/', 'COPY companion-ui/src/lib/ ./companion-ui/src/lib/']) {
      expect(steps.slice(0, build)).toContain(copy);
    }
  });

  it('need no package that Vite does not take from the Garden', () => {
    expect(packages.filter(name => !dedupe.includes(name))).toEqual([]);
  });

  it('run on the same versions of three.js and the VRM libraries in both apps', () => {
    const versions = (app: string) => {
      const { dependencies, devDependencies } = JSON.parse(read(REPO, app, 'package.json')) as Record<string, Record<string, string>>;
      const all = { ...dependencies, ...devDependencies };
      return Object.fromEntries([...dedupe, '@types/three'].map(name => [name, all[name]]));
    };

    expect(versions('admin-ui')).toEqual(versions('companion-ui'));
    for (const version of Object.values(versions('admin-ui'))) expect(version).toMatch(/^\d+\.\d+\.\d+$/u);
  });
});
