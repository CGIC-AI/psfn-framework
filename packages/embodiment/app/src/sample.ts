import { parsePose, type SavedPose, type StageMotion } from '@cgic/psfn-embodiment';
import { motionsOf, openAvatar, parseClip, type Clip } from '@cgic/psfn-embodiment/worlds';
import { fromPackage, type Candidate } from './candidate.js';
import prepared from './sample-world.json';

/** How the figure of the package is called in its list. */
export const SAMPLE_ID = 'sampleFigure';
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

const POSES = new Map(Object.entries(prepared.poses).map(([id, pose]): [string, SavedPose] => [id, parsePose(pose)!]));
const CLIPS = prepared.clips.map((clip): Clip => parseClip(clip)!);

/** The figure that comes with the package, with her clothes and motions, and a few poses with a motion made of them to begin with. */
export async function readSample(progress: (done: number, of: number) => void): Promise<Candidate> {
  const candidate = await fromPackage(read, true, progress);
  return { ...candidate, world: { ...candidate.world, poses: POSES, clips: CLIPS } };
}

let motions: Promise<readonly StageMotion[]> | undefined;
/** Her motions fit every figure. */
export function readMotions(): Promise<readonly StageMotion[]> {
  motions ??= openAvatar(read).then(motionsOf).catch((error: unknown) => { motions = undefined; throw error; });
  return motions;
}
