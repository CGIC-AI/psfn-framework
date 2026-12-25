import { EMBODIMENT_HOLD_MS, type EmbodimentActionPayload } from '../../../../src/shared/contracts/embodiment-action.js';
import { heldFor, holdFor } from '../../../../src/shared/contracts/embodiment-hold.js';

/** Something her body does, and when this page heard of it. */
export interface ArrivedMovement {
  readonly action: EmbodimentActionPayload;
  /** In milliseconds since 1970, by the clock of this device. */
  readonly arrived: number;
}

/**
 * What a stage still has to act out that gets these movements now. What she chose is over with its time. A feeling
 * stays on her face until the next one comes, so only its pose is over.
 */
export function leftOf(movements: readonly ArrivedMovement[]): EmbodimentActionPayload[] {
  return movements.flatMap(({ action, arrived }) => {
    // Never more than the whole of it, also when the clock was set back in the meantime.
    const left = Math.min(heldFor(action), arrived + heldFor(action) - Date.now());
    if (left > 0) return [{ ...action, keepMs: undefined, ...holdFor(left) }];
    if (action.provenance === 'chosen') return [];
    return [{ ...action, pose: undefined, keepMs: undefined, holdMs: EMBODIMENT_HOLD_MS.shortest }];
  });
}
