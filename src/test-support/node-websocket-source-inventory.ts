import { readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
const EXCLUDED_DIRECTORIES = new Set([
  '.git',
  '.svelte-kit',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'test-support',
  '__tests__',
]);

export interface NodeWebSocketDiscoveryOptions {
  readonly rootDir: string;
  readonly sourceRoots: readonly string[];
}

function isProductionSource(path: string): boolean {
  if (!SOURCE_EXTENSIONS.has(extname(path))) return false;
  const name = basename(path);
  return !name.includes('.test.') && !name.includes('.spec.');
}

function sourceFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRECTORIES.has(entry.name)) files.push(...sourceFiles(path));
    } else if (entry.isFile() && isProductionSource(path)) {
      files.push(path);
    }
  }
  return files;
}

function staticString(node: ts.Node | undefined): string | undefined {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined;
}

function mayContainStaticWsSpecifier(source: string): boolean {
  return /(['"`])ws\1/u.test(source);
}

/** True for static ESM, CommonJS, aliased loaders, and dynamic imports of `ws`. */
function importsNodeWebSocket(source: string, path: string): boolean {
  // Every static specifier is quoted. Keep parsing sources with escapes,
  // including worker templates and encoded specifiers, but avoid allocating
  // a TypeScript syntax tree for the rest of the repository.
  if (!source.includes('\\') && !mayContainStaticWsSpecifier(source)) return false;
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && staticString(node.moduleSpecifier) === 'ws') {
      found = true;
      return;
    }
    if (ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
      && staticString(node.moduleReference.expression) === 'ws') {
      found = true;
      return;
    }
    // Matching any statically spelled `*("ws")` call intentionally catches
    // require aliases and createRequire/factory wrappers without depending on
    // the local identifier chosen by the caller.
    if (ts.isCallExpression(node) && staticString(node.arguments[0]) === 'ws') {
      found = true;
      return;
    }
    if (ts.isImportTypeNode(node)
      && ts.isLiteralTypeNode(node.argument)
      && staticString(node.argument.literal) === 'ws') {
      found = true;
      return;
    }
    // Runtime worker programs are kept as template literals in production
    // TypeScript. Parse their contents as source too; interpolation values are
    // replaced with a harmless expression so aliases inside remain visible.
    if (ts.isNoSubstitutionTemplateLiteral(node)
      && mayContainStaticWsSpecifier(node.text)
      && importsNodeWebSocket(node.text, `${path}#embedded`)) {
      found = true;
      return;
    }
    if (ts.isTemplateExpression(node)) {
      const embedded = node.head.text
        + node.templateSpans.map(span => `undefined${span.literal.text}`).join('');
      if (mayContainStaticWsSpecifier(embedded)
        && importsNodeWebSocket(embedded, `${path}#embedded`)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

export function discoverNodeWebSocketModules(
  options: NodeWebSocketDiscoveryOptions,
): string[] {
  const rootDir = resolve(options.rootDir);
  const discovered = new Set<string>();
  for (const sourceRoot of options.sourceRoots) {
    const absoluteRoot = resolve(rootDir, sourceRoot);
    for (const path of sourceFiles(absoluteRoot)) {
      const source = readFileSync(path, 'utf8');
      if (!importsNodeWebSocket(source, path)) continue;
      discovered.add(relative(rootDir, path).replaceAll('\\', '/'));
    }
  }
  return [...discovered].sort();
}
