import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const HERE = import.meta.dirname;
/** What anybody who uses the stage has to install. */
const PACKAGES = ['three', '@pixiv/three-vrm', '@pixiv/three-vrm-animation'];
/** Solid things need it. It is large, so nothing outside `objects/` may ask for it. */
const SOLID = '@dimforge/rapier3d-compat';

/** What a file loads, with everything that loads in turn. Types are gone by then. */
function loaded(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  const source = ts.createSourceFile(file, readFileSync(resolve(HERE, file), 'utf8'), ts.ScriptTarget.ESNext);
  for (const one of source.statements) {
    if (!(ts.isImportDeclaration(one) ? !one.importClause?.isTypeOnly : ts.isExportDeclaration(one) && !one.isTypeOnly)) continue;
    const from = (one as ts.ImportDeclaration).moduleSpecifier;
    if (!from || !ts.isStringLiteral(from)) continue;
    if (from.text.startsWith('.')) loaded(relative(HERE, resolve(HERE, file, '..', from.text.replace(/\.js$/u, '.ts'))), seen); else seen.add(from.text);
  }
  return seen;
}

it.each(['actions', 'speech', 'documents', 'storage', 'sidecars'])('loads no package for %s', (folder) => {
  expect([...loaded(`${folder}/index.ts`)].filter(file => !file.endsWith('.ts'))).toEqual([]);
});

it('leaves rooms, things, clothes, editors and headsets to whoever uses them', () => {
  const needed = [...loaded('index.ts')];
  expect(needed).toContain('stage.ts');
  // Of a room only a few sums.
  expect(needed.filter(file => /^(?:world|objects|wardrobe|speech|storage|documents|editing|immersive)\//u.test(file)).sort()).toEqual(['world/place.ts']);
});

it('needs nothing from outside this folder but its packages and the words of the protocol', () => {
  const files = readdirSync(HERE, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'));
  expect(files.length).toBeGreaterThan(50);
  const strange = files.filter(file => file !== 'protocol.ts').flatMap((file) => {
    const path = resolve(HERE, file);
    return ts.preProcessFile(readFileSync(path, 'utf8'), true, true).importedFiles.map(({ fileName }) => fileName)
      .filter(name => (name.startsWith('.') ? relative(HERE, resolve(path, '..', name)).startsWith('..') : !(name === SOLID && file.startsWith('objects/')) && !PACKAGES.some(one => name === one || name.startsWith(`${one}/`))))
      .map(name => `${file}: ${name}`);
  });
  expect(strange).toEqual([]);
});
