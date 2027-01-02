// Puts together what can be handed out: the package for npm, the app as an archive, the program for the desktop where it has been
// built, and the digests of all of them. Nothing is published or signed.
//
//   npm run release      --desktop   builds the program for the desktop first
//
// It lies in `artifacts/release/<run>/`. `sha256sum -c SHA256SUMS` there checks it.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { ARTIFACTS, digestOf, evidenceOf, folderOf, INTERFACE, newRun, PACKAGE, provenance, REPOSITORY, requireThere, table, worstOf, writeEvidence } from './evidence.mjs';
import { keep } from './tests.mjs';

const { values } = parseArgs({ options: { desktop: { type: 'boolean', default: false } } });
const made = await provenance();
const run = newRun(made);
const folder = folderOf('release', run);
const work = join(ARTIFACTS, 'release-work', run);
for (const path of [join(folder, 'logs'), work]) mkdirSync(path, { recursive: true });
const { version } = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8'));
const checks = [];

async function step(name, task) {
  const began = performance.now();
  try {
    const why = await task(join(folder, 'logs', `${name.replaceAll(/\W+/gu, '-')}.txt`));
    checks.push({ name, outcome: why ? 'skipped' : 'passed', ...why && { why }, ms: Math.round(performance.now() - began) });
  } catch (error) { checks.push({ name, outcome: 'failed', why: String(error.message), ms: Math.round(performance.now() - began) }); }
}
/** The engine packs worlds with this, the same way every time, so the archive of the app needs no other program. */
async function packer() {
  const { outputFiles: [{ text }] } = await requireThere('esbuild').build({ entryPoints: [join(INTERFACE, 'src/lib/embodiment/storage/zip.ts')], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node24' });
  return (await import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`)).writeZip;
}
const does = async (log, command, args) => { if (await keep(log, command, args) !== 0) throw new Error(`${basename(log)} says why.`); };

await Promise.all([
  step('the package for npm', async (log) => {
    await does(log, process.execPath, ['build.mjs']);
    await does(log, 'npm', ['pack', '--pack-destination', folder]);
  }),
  step('the app', async (log) => {
    const out = join(work, 'app');
    await does(log, process.execPath, [join(INTERFACE, 'node_modules/vite/bin/vite.js'), 'build', '--config', 'app/vite.config.ts', '--outDir', out, '--emptyOutDir']);
    const files = readdirSync(out, { recursive: true, encoding: 'utf8' }).filter(file => statSync(join(out, file)).isFile());
    const entries = files.map(file => ({ name: file.replaceAll('\\', '/'), bytes: new Uint8Array(readFileSync(join(out, file))) }));
    const writeZip = await packer();
    const licence = { name: 'LICENSE', bytes: new Uint8Array(readFileSync(join(REPOSITORY, 'LICENSE'))) };
    writeFileSync(join(folder, `psfn-embodiment-app-${version}.zip`), new Uint8Array(await (await writeZip([...entries, licence])).arrayBuffer()));
  }),
  step('the program for the desktop', async (log) => {
    if (values.desktop) await does(log, process.execPath, ['desktop/build.mjs']);
    const built = evidenceOf('desktop-build').find(({ outcome, source }) => outcome === 'passed' && source.sources === made.source.sources);
    if (!built) return 'It has not been built from these sources. npm run desktop:build does that, and so does --desktop here.';
    for (const { file } of built.packages) copyFileSync(join(ARTIFACTS, 'desktop-build', built.run, file), join(folder, basename(file)));
    return null;
  }),
]);

const files = await Promise.all(readdirSync(folder).filter(file => statSync(join(folder, file)).isFile()).sort().map(async file => ({ file, bytes: statSync(join(folder, file)).size, sha256: await digestOf(join(folder, file)) })));
writeFileSync(join(folder, 'SHA256SUMS'), files.map(({ file, sha256 }) => `${sha256}  ${file}\n`).join(''));
const outcome = worstOf(checks.map(one => one.outcome));
writeEvidence('release', run, made, { title: 'What can be handed out', outcome, version, signed: false, published: false, checks, files });
console.log(`${table([['file', 'KiB', 'sha256'], ...files.map(({ file, bytes, sha256 }) => [file, Math.round(bytes / 1024), sha256])])}\n`);
for (const { name, outcome: one, why } of checks) console.log(`${one}  ${name}${why ? `: ${why}` : ''}`);
if (made.source.dirty) console.log('The checkout has changes that no commit has. What is handed out comes from a clean one: npm run clean-checkout.');
console.log(folder);
process.exitCode = outcome === 'failed' ? 1 : 0;
