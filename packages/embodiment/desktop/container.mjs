/* The container in which the desktop program is built and tried. Its name holds a sum of its recipe, so that a new recipe is a new one. */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const RECIPE = readFileSync(join(import.meta.dirname, 'Dockerfile'));
const SUM = createHash('sha256').update(RECIPE).digest('hex').slice(0, 12);
/** Who owns what the container writes. */
export const PERSON = [process.getuid?.() ?? 1000, process.getgid?.() ?? 1000];

/** The name of an image, which is made when it is not there. That takes some minutes. `others` also knows Windows and macOS. */
export function image(stage = 'linux') {
  const name = `embodiment-desktop-${stage}:${SUM}`;
  const known = spawnSync('docker', ['image', 'inspect', name], { stdio: 'ignore' });
  if (known.error) throw new Error('This needs docker.');
  if (known.status !== 0) execFileSync('docker', ['build', '--target', stage, '-t', name, '-'], { input: RECIPE, stdio: ['pipe', 'inherit', 'inherit'] });
  return name;
}
