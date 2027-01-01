import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const HERE = import.meta.dirname;
/** What anybody who uses the stage has to install. */
const PACKAGES = ['three', '@pixiv/three-vrm', '@pixiv/three-vrm-animation'];

it('needs nothing from outside this folder but its packages and the words of the protocol', () => {
  const files = readdirSync(HERE, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'));
  expect(files.length).toBeGreaterThan(50);
  const strange = files.filter(file => file !== 'protocol.ts').flatMap((file) => {
    const path = resolve(HERE, file);
    return ts.preProcessFile(readFileSync(path, 'utf8'), true, true).importedFiles.map(({ fileName }) => fileName)
      .filter(name => (name.startsWith('.') ? relative(HERE, resolve(path, '..', name)).startsWith('..') : !PACKAGES.some(one => name === one || name.startsWith(`${one}/`))))
      .map(name => `${file}: ${name}`);
  });
  expect(strange).toEqual([]);
});
