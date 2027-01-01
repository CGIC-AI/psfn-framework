import type { Assets, World } from '@cgic/psfn-embodiment/worlds';

interface Bounds { readonly min: number; readonly max: number }
/** What may be changed about one group of things that swing, as factors on how they were made. */
export interface Chain { readonly id: string; readonly stiffness: Bounds; readonly drag: Bounds; readonly gravity: Bounds }

/** Reads from her package which chains a person may tune, and how far. The package was checked when she came on the stage. */
export function chainsOf({ avatar }: World, assets: Assets): readonly Chain[] {
  const path = avatar.extensions?.physics;
  const bytes = assets.get(avatar.files.find(file => file.path === path)?.sha256 ?? '');
  return bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as { readonly chains: readonly Chain[] }).chains : [];
}
