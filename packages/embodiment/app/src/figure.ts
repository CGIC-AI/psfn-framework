import type { StageModel, StageMotion } from '@cgic/psfn-embodiment';
import { missingIn, motionsOf, openAvatar, type Assets, type AvatarPackage, type World } from '@cgic/psfn-embodiment/worlds';
import { readMotions } from './sample.js';

const textBytes = (value: unknown): ArrayBuffer => new TextEncoder().encode(JSON.stringify(value)).buffer;

/** Her package, put together again from the files of a world. */
export function packageOf({ avatar }: World, assets: Assets): Promise<AvatarPackage> {
  const digests = new Map(avatar.files.map(({ path, sha256 }) => [path, sha256]));
  return openAvatar(async (path) => {
    const bytes = path === 'avatar.json' ? textBytes(avatar) : assets.get(digests.get(path) ?? '');
    return bytes ?? Promise.reject(new Error(`"${path}" is missing.`));
  });
}

/** What the stage needs to show her. Somebody who came as a single file borrows the motions of the sample, which fit everybody. */
export async function modelOf(world: World, assets: Assets): Promise<StageModel> {
  const { avatar: { extensions, files, model } } = world;
  if (extensions) {
    const avatar = await packageOf(world, assets);
    const own = motionsOf(avatar);
    return { data: avatar.model, avatar, motions: own.length > 0 ? own : await borrowed() };
  }
  const data = assets.get(files.find(({ path }) => path === model)!.sha256);
  if (!data) throw new Error('The file of this figure is missing.');
  return { data, motions: await borrowed() };
}

async function borrowed(): Promise<readonly StageMotion[]> {
  // She can stand there without them.
  return readMotions().catch((error: unknown) => { console.error('The motions could not be read.', error); return []; });
}

/** What she has to do without, in plain words. */
export async function lacks(world: World, assets: Assets): Promise<readonly string[]> {
  try {
    const { names, sidecars } = await packageOf(world, assets);
    return missingIn(names, sidecars);
  } catch (error) {
    return [`some of its details could not be checked (${error instanceof Error ? error.message : 'unknown reason'})`];
  }
}
