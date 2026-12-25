import {
  EMBODIMENT_HOLD_MS,
  parseEmbodimentAction,
  type EmbodimentActionPayload,
} from '../../../shared/contracts/embodiment-action.js';
import { heldFor, holdFor } from '../../../shared/contracts/embodiment-hold.js';

/** What a screen that connects later cannot know about the body of one companion. */
export class EmbodimentMemory {
  /** Her last automatic expression: how she looks between her movements. */
  private resting: EmbodimentActionPayload | null = null;
  /**
   * The decisions that her last backdrop and her last light come from: one or two. They stay apart, because the
   * person may have picked another backdrop before she changed only the light.
   */
  private pictures: Pick<EmbodimentActionPayload, 'id' | 'timestamp' | 'backdrop' | 'light'>[] = [];
  private held: { action: EmbodimentActionPayload; until: number } | null = null;

  remember(action: EmbodimentActionPayload): void {
    const { id, timestamp, backdrop, light } = action;
    if (backdrop || light) {
      const older = this.pictures.map(picture => ({
        ...picture, ...(backdrop ? { backdrop: undefined } : {}), ...(light ? { light: undefined } : {}),
      }));
      this.pictures = [...older.filter(picture => picture.backdrop || picture.light), { id, timestamp, backdrop, light }];
    }
    if (action.provenance === 'automatic') {
      this.resting = action;
      // Her feelings move her body only while she holds nothing. So this is also how she lets go.
      this.held = null;
    } else {
      this.held = { action, until: Date.now() + heldFor(action) };
    }
  }

  /**
   * In the order in which a screen has to apply them. A screen that comes back
   * tells by the `id` what it knows already, so each keeps the one of the
   * decision it comes from. What happens only once is left out: it is over.
   * A choice whose time is over still says so, because the screen may go on
   * with the longer hold that this one has replaced.
   */
  recall(): EmbodimentActionPayload[] {
    const { resting } = this;
    const newest = this.held?.action;
    // Never more than the whole of it, also when the clock was set back in the meantime.
    const leftMs = this.held ? Math.min(heldFor(this.held.action), this.held.until - Date.now()) : 0;
    const held = newest && leftMs > 0 ? {
      ...newest,
      gesture: undefined,
      pose: newest.pose === 'mood' ? undefined : newest.pose,
      ears: newest.ears === 'twitch' ? undefined : newest.ears,
      keepMs: undefined,
      ...holdFor(Math.max(leftMs, EMBODIMENT_HOLD_MS.shortest)),
    } : undefined;
    const isPicture = this.pictures.some(({ id }) => id === newest?.id);
    const shortest = holdFor(EMBODIMENT_HOLD_MS.shortest);
    // A screen may know what she holds, but not the older decision that her light comes from. It takes that one for
    // a new choice then, which replaces the hold. So an older decision says as well what she does now.
    const now = held ?? {
      provenance: 'chosen', expression: resting?.expression ?? 'neutral', intensity: resting?.intensity ?? 0, ...shortest,
    };
    return [
      ...(resting ? [{ ...resting, pose: undefined, ...shortest }] : []),
      // A screen takes a second action with the same id for a repeat, so what came with the hold goes with it.
      ...[
        ...this.pictures.filter(({ id }) => id !== held?.id),
        ...(newest && !held && !isPicture ? [{ id: newest.id, timestamp: newest.timestamp }] : []),
      ].map(decision => ({ ...now, backdrop: undefined, light: undefined, ...decision })),
      ...(held ? [held] : []),
    ].map(parseEmbodimentAction);
  }
}
