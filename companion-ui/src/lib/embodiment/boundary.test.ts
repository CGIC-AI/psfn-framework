// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

/** three.js with its add-ons, and the reader of VRM files. */
const DRAWN = ['three', '@pixiv/three-vrm'];
/**
 * What the files of a folder may load from outside of it. A name with a slash at its end is a folder, one without is a
 * file next to the folders or a package. What is not in here needs a decision, and a line. Types are free: they are gone
 * when anything runs.
 */
const MAY: Readonly<Record<string, readonly string[]>> = {
  // Runs without a page, a picture or a sound. `on-stage.ts` is where it meets the stage, and waits for its beat.
  actions: ['speech/', 'protocol', 'json', 'ease', 'beat'],
  speech: ['actions/', 'json', 'ease'],
  documents: ['actions/', 'reach/', 'sidecars/', 'world/', 'json', 'ease'],
  storage: ['documents/', 'world/', 'json', 'model-file'],
  sidecars: ['documents/', 'storage/', 'world/', 'json', 'model-file', 'protocol'],
  world: ['contact/', 'ease', 'hands', 'json', 'resources', ...DRAWN],
  // Her body, and what touches it.
  rig: [...DRAWN],
  contact: ['ease', 'hands', 'roles', ...DRAWN],
  physics: ['contact/', 'ease', 'json', 'roles', ...DRAWN],
  reach: ['world/', 'ease', 'json', ...DRAWN],
  objects: ['reach/', 'ease', 'hands', 'touch', SOLID, ...DRAWN],
  wardrobe: ['sidecars/', 'model-file', 'resources', 'roles', ...DRAWN],
  debug: [...DRAWN],
  // What is drawn around her, and by whom it is changed.
  hifi: ['backdrop', ...DRAWN],
  room: ['scene', ...DRAWN],
  editing: ['documents/', 'reach/', 'world/', 'ease', 'resources', ...DRAWN],
  immersive: ['editing/', 'reach/', 'world/', 'ease', 'headset-pace', ...DRAWN],
};
/** What the stage itself needs from the start, and what it loads when somebody asks for it. */
const STAGE = ['contact/', 'reach/', 'rig/', 'world/'];
const LATER = ['debug/', 'editing/', 'hifi/', 'immersive/', 'objects/', 'physics/', 'room/', 'wardrobe/', 'world/'];
/** Reads files for a test. */
const ONLY_IN_TESTS = /(?:\.test|-fixture|\/fixture|\/trials)\.ts$/u;

/** Everything a file loads, at once or later, as it stands in `MAY`. */
function loads(file: string): { readonly now: readonly string[]; readonly later: readonly string[] } {
  const [now, later]: [string[], string[]] = [[], []];
  const name = (from: string): string => {
    if (!from.startsWith('.')) return [...DRAWN, SOLID].find(one => from === one || from.startsWith(`${one}/`)) ?? from;
    const [first, ...rest] = relative(HERE, resolve(HERE, file, '..', from)).replace(/\.js$/u, '').split('/') as [string, ...string[]];
    return rest.length > 0 ? `${first}/` : first;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const { importClause: clause } = node;
      const names = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : null;
      if (!clause?.isTypeOnly && !(names && !clause?.name && names.length > 0 && names.every(({ isTypeOnly }) => isTypeOnly))) now.push(name(node.moduleSpecifier.text));
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) now.push(name(node.moduleSpecifier.text));
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) later.push(ts.isStringLiteral(node.arguments[0]!) ? name(node.arguments[0].text) : 'something that only turns out later');
    // A worker or a picture next to the file.
    else if (ts.isNewExpression(node) && node.expression.getText() === 'URL' && node.arguments?.[1]?.getText() === 'import.meta.url') now.push(ts.isStringLiteral(node.arguments[0]!) ? name(node.arguments[0].text) : 'something that only turns out later');
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, readFileSync(resolve(HERE, file), 'utf8'), ts.ScriptTarget.ESNext, true));
  return { now, later };
}
const FILES = readdirSync(HERE, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts') && !ONLY_IN_TESTS.test(file));
const FOLDERS = readdirSync(HERE, { withFileTypes: true }).filter(one => one.isDirectory()).map(({ name }) => name).sort();

it('knows every folder', () => { expect(Object.keys(MAY).sort()).toEqual(FOLDERS); });
it.each(FOLDERS)('lets %s load only what stands in the table', (folder) => {
  const wanted = new Set(FILES.filter(file => file.startsWith(`${folder}/`)).flatMap((file) => { const { now, later } = loads(file); return [...now, ...later]; }));
  wanted.delete(`${folder}/`);
  expect([...wanted].filter(one => !MAY[folder]!.includes(one))).toEqual([]);
});
it('lets the stage load the rest only when somebody asks for it', () => {
  const stage = FILES.filter(file => !file.includes('/')).map(loads);
  const folders = (all: readonly string[]): string[] => [...new Set(all.filter(one => one.endsWith('/') && one !== '../'))].sort();
  expect(folders(stage.flatMap(({ now }) => now))).toEqual(STAGE);
  expect(folders(stage.flatMap(({ later }) => later))).toEqual(LATER);
});

/** What is about words, numbers and files has to run where there is no page. */
const WITHOUT_A_PAGE = ['actions', 'speech', 'documents', 'storage', 'world', 'sidecars'];
/** It joins the actions to a stage, which only a page has. */
const ON_A_PAGE = ['actions/on-stage.test.ts'];
it('tries everything that needs no page without one', () => {
  const tests = readdirSync(HERE, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.test.ts') && WITHOUT_A_PAGE.some(folder => file.startsWith(`${folder}/`)));
  expect(tests.length).toBeGreaterThan(15);
  expect(tests.filter(file => !readFileSync(resolve(HERE, file), 'utf8').startsWith('// @vitest-environment node\n'))).toEqual(ON_A_PAGE);
  expect('document' in globalThis || 'window' in globalThis).toBe(false);
});

it('has one three.js, the same for the stage, its loaders and whoever installs the package', () => {
  const repository = resolve(HERE, '../../../..');
  const json = (file: string): { packages: Record<string, { version: string }>; peerDependencies: Record<string, string> } => JSON.parse(readFileSync(resolve(repository, file), 'utf8')) as never;
  const copies = (folder: string): string[] => {
    const file = `${folder}/package-lock.json`;
    return existsSync(resolve(repository, file)) ? Object.entries(json(file).packages).filter(([path]) => /(?:^|\/)node_modules\/three$/u.test(path)).map(([, { version }]) => version) : [];
  };
  const { three } = json('packages/embodiment/package.json').peerDependencies;
  expect(copies('companion-ui')).toEqual([three]);
  // Whoever has one at all has one.
  for (const folder of ['.', 'admin-ui', 'apps/satellite-hub', 'packages/embodiment', 'packages/embodiment/app']) expect(copies(folder).length, folder).toBeLessThanOrEqual(1);
});
