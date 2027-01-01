import { looksIn, parseSnapshot, withLooks, type World, type WorldLooks } from '@cgic/psfn-embodiment/worlds';

const NOTHING: WorldLooks = { looks: {}, springs: {} };

/** Whether a world can be saved with them. There may be too many. */
export const canKeep = (world: World, looks: WorldLooks): boolean => parseSnapshot(withLooks(world, looks).snapshot) !== null;

/**
 * Looks that a person has saved, and how her hair and clothes swing. They are saved with the world. An older version of
 * this app kept them in the browser, for every figure with the same rig: a world without any still shows those, and has
 * them for its own from the first change on.
 */
export function looksOf(world: World): WorldLooks {
  const own = looksIn(world);
  if (own) return own;
  try {
    const { looks, springs } = JSON.parse(localStorage.getItem(`psfn-embodiment.looks.${world.avatar.rigId}`) ?? '{}') as Partial<WorldLooks>;
    const kept = { looks: looks ?? {}, springs: springs ?? {} };
    return canKeep(world, kept) ? kept : NOTHING;
  } catch { return NOTHING; }
}
