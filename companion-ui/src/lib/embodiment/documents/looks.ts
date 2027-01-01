import type { SavedLook } from '../sidecars/formats.js';
import { isName } from '../world/scene.js';
import type { World } from './world.js';

/** What a person has saved for her clothes and her build, and how her hair and clothes swing now. */
export interface WorldLooks {
  readonly looks: Readonly<Record<string, SavedLook>>;
  readonly springs: SavedLook['springs'];
}

/** Null for a world that has never had any, such as one of the first version. Whoever kept them elsewhere can hand them over with `withLooks`. */
export function looksIn({ snapshot: { looks, springs } }: World): WorldLooks | null {
  return looks || springs ? { looks: looks ?? {}, springs: springs ?? {} } : null;
}

/** They belong to the world from here on, and travel with it. */
export const withLooks = (world: World, { looks, springs }: WorldLooks): World => ({ ...world, snapshot: { ...world.snapshot, looks, springs } });

/** The world under another name. Its id stays, and with it everything that refers to it. Empty takes the name away; null when this can be no name. */
export function called(world: World, name: string): World | null {
  const { name: _name, ...nameless } = world.snapshot;
  if (name === '') return { ...world, snapshot: nameless };
  return isName(name) ? { ...world, snapshot: { ...nameless, name } } : null;
}
