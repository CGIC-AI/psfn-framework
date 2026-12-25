import { EMBODIMENT_HOLD_MS, type EmbodimentActionPayload } from './embodiment-action.js';

type Hold = Pick<EmbodimentActionPayload, 'holdMs' | 'keepMs'>;

/** How an action says that it holds for this long. A screen that is older than `keepMs` refuses a longer `holdMs`. */
export function holdFor(ms: number): Hold {
  return ms > EMBODIMENT_HOLD_MS.longest ? { holdMs: EMBODIMENT_HOLD_MS.longest, keepMs: ms } : { holdMs: ms };
}

/** How long an action holds. */
export function heldFor({ holdMs, keepMs = holdMs }: Hold): number {
  return keepMs;
}
