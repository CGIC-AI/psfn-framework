import type { StageMotion } from '@cgic/psfn-embodiment';
import { motionsOf, openAvatar } from '@cgic/psfn-embodiment/worlds';
import { fromPackage, type Candidate } from './candidate.js';

const FOLDER = '../../sample/';
/** Addresses of the files, by their path. */
const ADDRESSES = import.meta.glob<string>(
  ['../../sample/*.{json,vrm}', '../../sample/{motions,garments,sidecars}/*'], { eager: true, query: '?url', import: 'default' },
);

async function read(path: string): Promise<ArrayBuffer> {
  const response = await fetch(ADDRESSES[FOLDER + path] ?? path);
  if (!response.ok) throw new Error(`${path} could not be read.`);
  return response.arrayBuffer();
}

/** The figure that comes with the package, with her clothes and motions. */
export const readSample = (progress: (done: number, of: number) => void): Promise<Candidate> => fromPackage(read, true, progress);

let motions: Promise<readonly StageMotion[]> | undefined;
/** Her motions fit every figure. */
export function readMotions(): Promise<readonly StageMotion[]> {
  motions ??= openAvatar(read).then(motionsOf).catch((error: unknown) => { motions = undefined; throw error; });
  return motions;
}
