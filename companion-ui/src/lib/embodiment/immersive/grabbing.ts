import { Quaternion } from 'three';
import type { Poseable } from '../reach/handling.js';
import { EFFECTORS, type Effector } from '../reach/effectors.js';
import { PERSON } from '../reach/posing.js';
import type { Grabbing } from './host.js';

/** What the handles of the flat page do besides leading her. */
export interface GrabbingTells {
  /** A hand is on this part. */
  readonly taken?: (effector: Effector) => void;
  /** Null while she goes back to her motion when she is let go. In an editor she stays, and this is told once nobody holds her any more. */
  readonly edited?: () => ((effector: Effector) => void) | null;
}

/** Leads somebody by her handles for as long as she is there. Ask for a new one for the next figure. */
export function createGrabbing({ posing, handle }: Poseable, { taken, edited }: GrabbingTells = {}): Grabbing {
  const held = new Set<Effector>();
  /** Let go in an editor while the other hand still held something. Both are one edit. */
  let moved: Effector | null = null;
  return {
    handles: () => EFFECTORS.flatMap((effector) => {
      const at = handle(effector);
      return at ? [{ effector, at, pinned: posing.pinned(effector) }] : [];
    }),
    take(effector) {
      const { q } = posing.parts.get(effector)!.actual;
      held.add(effector);
      taken?.(effector);
      // Led is the joint of her motion, which her body may have kept a little further away.
      return { position: posing.place(effector), rotation: new Quaternion(...q) };
    },
    lead(effector, position, rotation) {
      posing.reach(effector, position, { owner: PERSON, ...(rotation && { rotation: rotation.toArray() }) });
    },
    letGo(effector, meant) {
      held.delete(effector);
      const stays = edited?.() ?? null;
      if (!meant) posing.takeBack(effector, PERSON);
      else if (stays) moved = effector;
      else posing.reach(effector, null, { owner: PERSON });
      if (held.size > 0 || !moved) return;
      const last = moved;
      moved = null;
      stays?.(last);
    },
    pin(effector, on) {
      posing.pin(effector, on);
      // With a hand still on her it is one edit with what that hand does.
      if (held.size === 0) edited?.()?.(effector); else if (edited?.()) moved ??= effector;
    },
  };
}
