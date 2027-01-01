// node tools/ledger.mjs [--write]   Compares assets.json with the files that go out to others: pictures, models, motions, sounds and
// what describes them. Says what is missing or different and ends with 1 then. --write takes over new fingerprints of files that
// are listed. A file that is not listed has to be added by hand, because only a person knows who made it and what is allowed.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(import.meta.dirname, '../../..');
const LEDGER = resolve(import.meta.dirname, '../assets.json');
/** Where the package, the app, the demo, the program for the desktop and the example controller take their files from. */
const PLACES = [
  'companion-ui/src/lib/embodiment', 'packages/embodiment/sample', 'packages/embodiment/src', 'packages/embodiment/app',
  'packages/embodiment/demo', 'packages/embodiment/desktop', 'packages/embodiment/peer',
];
const BUILT = new Set(['node_modules', 'dist', 'target', 'gen']);
/** Programs, pages and words. Everything else is an asset, also a kind of file that nobody has thought of. */
const WRITTEN = /\.(?:[cm]?[jt]sx?|css|html|md|py|rs|toml|lock|webmanifest)$|^(?:Dockerfile|LICENSE|\.gitignore)$/u;
/** Of the files that only hold data, those that belong to a figure or a sound. */
const DESCRIBES = /^packages\/embodiment\/(?:sample\/|peer\/line)/u;

export const isAsset = path => !WRITTEN.test(path.split('/').at(-1)) && (!path.endsWith('.json') || DESCRIBES.test(path));
export const digestOf = bytes => createHash('sha256').update(bytes).digest('hex');
export const readLedger = () => JSON.parse(readFileSync(LEDGER, 'utf8'));
export const assets = () => PLACES.flatMap(place => readdirSync(join(ROOT, place), { recursive: true, withFileTypes: true })
  .filter(one => one.isFile()).map(one => join(one.parentPath, one.name).slice(ROOT.length + 1))
  .filter(path => !path.split('/').some(part => BUILT.has(part)) && isAsset(path))).sort();

const ABOUT = ['creator', 'origin', 'license', 'uses', 'redistribution'];

/** Everything that is wrong with a ledger for these files, as sentences. `read` gives the bytes of a path, or null. */
export function problemsOf({ grants, files }, paths, read) {
  const problems = Object.entries(grants).flatMap(([id, grant]) => [
    ...ABOUT.filter(name => !grant[name]?.trim()).map(name => `The grant "${id}" does not say its ${name}`),
    ...(files.some(file => file.grant === id) ? [] : [`No file has the grant "${id}"`]),
  ]);
  const listed = new Set(files.map(({ path }) => path));
  if (listed.size < files.length) problems.push('A file is listed twice');
  for (const path of paths) if (!listed.has(path)) problems.push(`${path} is not listed: add who made it and what is allowed`);
  for (const { path, grant, sha256, shows } of files) {
    const bytes = read(path);
    if (!bytes) { problems.push(`${path} does not exist`); continue; }
    if (!(grant in grants)) problems.push(`${path} has the grant "${grant}", which nobody describes`);
    if (digestOf(bytes) !== sha256) problems.push(`${path} is not the file that is listed`);
    for (const [other, digest] of Object.entries(shows ?? {})) {
      const shown = read(other);
      if (!shown || digestOf(shown) !== digest) problems.push(`${path} shows another ${other} than there is`);
    }
  }
  return problems;
}

/** Takes over the bytes of files that are listed. `shows` names the files that a picture was just taken of. */
export function rewrite(shows = {}) {
  const ledger = readLedger();
  const digest = path => digestOf(readFileSync(join(ROOT, path)));
  const files = ledger.files.filter(({ path }) => existsSync(join(ROOT, path))).map(file => ({
    ...file, sha256: digest(file.path),
    ...(shows[file.path] && { shows: Object.fromEntries(shows[file.path].map(path => [path, digest(path)])) }),
  })).sort((a, b) => (a.path < b.path ? -1 : 1));
  const head = JSON.stringify({ ...ledger, files: [] }, null, 2).replace(/\[\]\n\}$/u, '');
  writeFileSync(LEDGER, `${head}[\n${files.map(file => `    ${JSON.stringify(file)}`).join(',\n')}\n  ]\n}\n`);
}

export const check = () => problemsOf(readLedger(), assets(), path => (existsSync(join(ROOT, path)) ? readFileSync(join(ROOT, path)) : null));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--write')) rewrite();
  const problems = check();
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
  else console.log(`${readLedger().files.length} files are as listed`);
}
