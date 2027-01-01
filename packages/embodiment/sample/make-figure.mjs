// node make-figure.mjs [folder]   Makes the sample figure, a sparse one, clothes, motions and what describes them. The same bytes every time.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePackage, makeSparsePackage } from './figure/avatar.mjs';
import { makeGarment } from './figure/garments.mjs';
import { makeModel, ROLES } from './figure/model.mjs';
import { makeMotions } from './figure/motions.mjs';

/** All files of the sample by name. */
export function makeSample() {
  const motions = makeMotions();
  const manifest = { model: 'figure.vrm', materialRoles: ROLES, motions: motions.map(({ id, kind, gesture, expression, loop, file }) => ({ id, kind, gesture, expression, loop, file })) };
  const files = [
    ['figure.vrm', makeModel()], ...motions.map(({ file, data }) => [file, data]),
    ...['jacket', 'dungarees'].map(name => [`garments/${name}.glb`, makeGarment(name)]),
  ];
  return new Map([
    ...makePackage(files, motions), ['manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)],
    ...makeSparsePackage(makeModel({ sparse: true })),
  ]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = process.argv[2] ?? dirname(fileURLToPath(import.meta.url));
  for (const [name, bytes] of makeSample()) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), bytes);
    console.log(`${name}  ${(bytes.length / 1024).toFixed(0)} KiB`);
  }
}
