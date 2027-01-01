// node tools/lint-avatar.mjs <folder> …   Checks avatar packages exactly as the engine does when it opens them.
// Needs Node.js 22.18 or later. Ends with 1 when a package is not valid.
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import './sources.mjs';

const { openAvatar, missingIn } = await import('../../../companion-ui/src/lib/embodiment/sidecars/index.ts');

/** Gets a file, but never through a link, which could lead out of the folder. */
const from = folder => async (path) => {
  let at = folder;
  for (const part of path.split('/')) {
    at = join(at, part);
    const found = await lstat(at).catch(() => { throw new Error(`${path}: does not exist`); });
    if (found.isSymbolicLink()) throw new Error(`${path}: is a link, or lies behind one`);
  }
  const bytes = await readFile(at);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
};

const folders = process.argv.slice(2);
if (folders.length === 0) { console.error('Usage: node tools/lint-avatar.mjs <folder> …'); process.exitCode = 1; }
for (const folder of folders) {
  try {
    const { manifest: { id, rigId, files }, names, sidecars } = await openAvatar(from(folder));
    console.log(`ok  ${folder}: "${id}" on the rig "${rigId}", ${files.length} files`);
    console.log(`    ${names.bones.size} bones, ${names.expressions.size} expressions, ${names.springs.size} swinging joints, ${sidecars.outfits?.garments.length ?? 0} garments`);
    for (const what of missingIn(names)) console.log(`    without ${what}`);
    const known = new Set(['avatar.json', ...files.map(({ path }) => path)]);
    const beside = (await readdir(folder, { recursive: true, withFileTypes: true })).filter(one => !one.isDirectory())
      .map(one => relative(folder, join(one.parentPath, one.name))).filter(path => !known.has(path));
    if (beside.length > 0) console.log(`    ${beside.length} more files in the folder do not belong to it and are never opened`);
  } catch (error) {
    console.error(`!!  ${folder}: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
