import type { StageModel, StageMotion } from '@cgic/psfn-embodiment';

/** What `sample/manifest.json` says. */
interface Manifest {
  readonly model: string;
  readonly materialRoles: Readonly<Record<string, string>>;
  readonly motions: readonly (Omit<StageMotion, 'data'> & { readonly file: string })[];
}

/** Addresses of the files, by their path. Without the sample they are empty, and the page asks for a file. */
const DESCRIPTION = import.meta.glob<Manifest>('../sample/manifest.json', { eager: true, import: 'default' });
const ADDRESSES = import.meta.glob<string>(['../sample/*.vrm', '../sample/motions/*.vrma'], { eager: true, query: '?url', import: 'default' });
const [manifest] = Object.values(DESCRIPTION);

async function read(file: string): Promise<ArrayBuffer> {
  const response = await fetch(ADDRESSES[`../sample/${file}`] ?? file);
  if (!response.ok) throw new Error(`${file} could not be read.`);
  return response.arrayBuffer();
}

export const hasSample = manifest !== undefined;

export async function readFigure(): Promise<StageModel> {
  if (!manifest) throw new Error('There is no sample figure.');
  return { data: await read(manifest.model), materialRoles: manifest.materialRoles };
}

/** The motions fit every figure, so one that somebody brings along gets them too. One that cannot be read is left out. */
export async function readMotions(): Promise<readonly StageMotion[]> {
  const motions = await Promise.all((manifest?.motions ?? []).map(async ({ file, ...motion }) => {
    try { return { ...motion, data: await read(file) }; } catch (error) { console.error(error); return null; }
  }));
  return motions.filter(motion => motion !== null);
}
