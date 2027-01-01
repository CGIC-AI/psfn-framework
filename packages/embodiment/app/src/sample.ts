import type { StageMotion } from '@cgic/psfn-embodiment';
import { motionsOf, openAvatar, type AvatarPackage } from '@cgic/psfn-embodiment/worlds';

const FOLDER = '../../sample/';
/** Addresses of the files, by their path. */
const ADDRESSES = import.meta.glob<string>(
  ['../../sample/*.{json,vrm}', '../../sample/{motions,garments,sidecars}/*'], { eager: true, query: '?url', import: 'default' },
);

/** The figure that comes with the package, with her clothes and motions. */
export async function readSample(): Promise<{ readonly avatar: AvatarPackage; readonly motions: readonly StageMotion[] }> {
  const avatar = await openAvatar(async (path) => {
    const response = await fetch(ADDRESSES[FOLDER + path] ?? path);
    if (!response.ok) throw new Error(`${path} could not be read.`);
    return response.arrayBuffer();
  });
  return { avatar, motions: motionsOf(avatar) };
}
