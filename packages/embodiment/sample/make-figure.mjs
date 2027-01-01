// node make-figure.mjs [folder]   Makes the sample figure, its motions and its manifest. The same bytes every time.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeModel, ROLES } from './figure/model.mjs';
import { makeMotions } from './figure/motions.mjs';

/** All files of the sample by name. */
export function makeSample() {
  const motions = makeMotions();
  const manifest = { model: 'figure.vrm', materialRoles: ROLES, motions: motions.map(({ id, kind, gesture, expression, loop, file }) => ({ id, kind, gesture, expression, loop, file })) };
  return new Map([
    ['figure.vrm', makeModel()], ...motions.map(({ file, data }) => [file, data]), ['manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)],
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
