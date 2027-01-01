// node tools/lint-avatar.mjs [--phone] <folder> …   Checks avatar packages exactly as the engine does when it opens them.
// Then it says how much a phone has to draw of her, and what the export got wrong although the file is valid. With --phone
// those two count as errors as well. Needs Node.js 22.18 or later. Ends with 1 when something is wrong.
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { PHONE, slipsOf, weigh } from './rules.mjs';
import './sources.mjs';

const { openAvatar, missingIn } = await import('../../../companion-ui/src/lib/embodiment/sidecars/index.ts');
const { sizeOfPicture } = await import('../../../companion-ui/src/lib/embodiment/storage/model-limits.ts');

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

const { values: { phone }, positionals: folders } = parseArgs({ options: { phone: { type: 'boolean', default: false } }, allowPositionals: true });
if (folders.length === 0) { console.error('Usage: node tools/lint-avatar.mjs [--phone] <folder> …'); process.exitCode = 1; }
for (const folder of folders) {
  try {
    const { manifest: { id, rigId, files }, names, sidecars, model, file } = await openAvatar(from(folder));
    console.log(`ok  ${folder}: "${id}" on the rig "${rigId}", ${files.length} files`);
    console.log(`    ${names.bones.size} bones, ${names.expressions.size} expressions, ${names.springs.size} swinging joints, ${sidecars.outfits?.garments.length ?? 0} garments`);
    for (const what of missingIn(names)) console.log(`    without ${what}`);
    const garments = new Map((sidecars.outfits?.garments ?? []).map(one => [one.id, file(one.path)]));
    const { outfits, side } = weigh(model, garments, sidecars, sizeOfPicture);
    for (const { wears, triangles } of outfits) console.log(`    ${triangles} triangles ${wears.length > 0 ? `with ${wears.join(' and ')}` : 'as she is made'}`);
    console.log(`    pictures of at most ${side} points on a side`);
    const wrong = [
      ...(outfits[0].triangles > PHONE.triangles ? [`more than the ${PHONE.triangles} triangles that a phone is given`] : []),
      ...(side > PHONE.side ? [`pictures larger than the ${PHONE.side} points that a phone is given`] : []), ...slipsOf(model),
    ];
    for (const what of wrong) console.error(`${phone ? '!!' : ' ?'}  ${folder}: ${what}`);
    if (phone && wrong.length > 0) process.exitCode = 1;
    const known = new Set(['avatar.json', ...files.map(({ path }) => path)]);
    const beside = (await readdir(folder, { recursive: true, withFileTypes: true })).filter(one => !one.isDirectory())
      .map(one => relative(folder, join(one.parentPath, one.name))).filter(path => !known.has(path));
    if (beside.length > 0) console.log(`    ${beside.length} more files in the folder do not belong to it and are never opened`);
  } catch (error) {
    console.error(`!!  ${folder}: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
