import type { StageModel, StageMotion } from '@cgic/psfn-embodiment';
import { openAvatar } from '@cgic/psfn-embodiment/worlds';

/** What `sample/manifest.json` says. */
interface Manifest {
  readonly motions: readonly (Omit<StageMotion, 'data'> & { readonly file: string })[];
}

/** Addresses of the files, by their path. Without the sample they are empty, and the page asks for a file. */
const DESCRIPTION = import.meta.glob<Manifest>('../sample/manifest.json', { eager: true, import: 'default' });
const ADDRESSES = import.meta.glob<string>(['../sample/avatar.json', '../sample/*.vrm', '../sample/motions/*.vrma', '../sample/garments/*.glb', '../sample/sidecars/*.json'], { eager: true, query: '?url', import: 'default' });
const [manifest] = Object.values(DESCRIPTION);

async function read(file: string): Promise<ArrayBuffer> {
  const response = await fetch(ADDRESSES[`../sample/${file}`] ?? file);
  if (!response.ok) throw new Error(`${file} could not be read.`);
  return response.arrayBuffer();
}

export const hasSample = manifest !== undefined;

/** With her clothes. */
export async function readFigure(): Promise<StageModel> {
  if (!manifest) throw new Error('There is no sample figure.');
  const avatar = await openAvatar(read);
  return { data: avatar.model, avatar };
}

/** The motions fit every figure, so one that somebody brings along gets them too. One that cannot be read is left out. */
export async function readMotions(): Promise<readonly StageMotion[]> {
  const motions = await Promise.all((manifest?.motions ?? []).map(async ({ file, ...motion }) => {
    try { return { ...motion, data: await read(file) }; } catch (error) { console.error(error); return null; }
  }));
  return motions.filter(motion => motion !== null);
}
