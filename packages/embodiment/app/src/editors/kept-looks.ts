import type { SavedLook, SpringTuning } from '@cgic/psfn-embodiment';

/**
 * Looks that a person has saved, and how her hair and clothes swing. A world knows only what she wears right now, so
 * these stay on this device, for every figure with the same rig.
 */
export interface KeptLooks { readonly looks: Readonly<Record<string, SavedLook>>; readonly springs: Readonly<Record<string, SpringTuning>> }

const NOTHING: KeptLooks = { looks: {}, springs: {} };
const keyOf = (rigId: string): string => `psfn-embodiment.looks.${rigId}`;
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What is inside a look is checked by the wardrobe when she puts it on. */
export function readLooks(rigId: string): KeptLooks {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(keyOf(rigId)) ?? 'null');
    if (!isObject(kept) || !isObject(kept.looks) || !isObject(kept.springs)) return NOTHING;
    return { looks: kept.looks as KeptLooks['looks'], springs: kept.springs as KeptLooks['springs'] };
  } catch { return NOTHING; }
}

/** False when this browser keeps nothing. */
export function writeLooks(rigId: string, kept: KeptLooks): boolean {
  try { localStorage.setItem(keyOf(rigId), JSON.stringify(kept)); return true; } catch { return false; }
}
