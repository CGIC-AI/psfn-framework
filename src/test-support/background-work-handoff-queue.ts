import type {
  BackgroundWorkHandoffQueue,
} from '../core/agent/background-work/handoff-recovery-runtime.js';

/** A queue that holds nothing yet, so every recorded handoff reaches `recoverHandoff`. */
export function emptyHandoffQueue(
  recoverHandoff: BackgroundWorkHandoffQueue['recoverHandoff'] = async () => undefined,
): BackgroundWorkHandoffQueue {
  return { recoverHandoff, acceptedHandoffs: async inputs => inputs.map(() => false) };
}
