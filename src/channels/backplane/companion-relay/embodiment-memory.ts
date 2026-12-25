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
  /** Her last backdrop and her last light, under the id of the newer one. */
  private picture: Pick<EmbodimentActionPayload, 'id' | 'timestamp' | 'backdrop' | 'light'> | null = null;
  private held: { action: EmbodimentActionPayload; until: number } | null = null;

  remember(action: EmbodimentActionPayload): void {
    if (action.backdrop || action.light) {
      const { id, timestamp, backdrop = this.picture?.backdrop, light = this.picture?.light } = action;
      this.picture = { id, timestamp, backdrop, light };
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
   */
  recall(): EmbodimentActionPayload[] {
    const { resting, picture } = this;
    const leftMs = this.held ? this.held.until - Date.now() : 0;
    const held = leftMs > 0 ? this.held?.action : undefined;
    const shortest = holdFor(EMBODIMENT_HOLD_MS.shortest);
    return [
      ...(resting ? [{ ...resting, pose: undefined, ...shortest }] : []),
      // A screen takes a second action with the same id for a repeat. So a picture that came with the hold goes with it.
      ...(picture && picture.id !== held?.id ? [{
        provenance: 'chosen', expression: resting?.expression ?? 'neutral', intensity: resting?.intensity ?? 0,
        ...picture, ...shortest,
      }] : []),
      ...(held ? [{
        ...held,
        ...(picture?.id === held.id ? picture : {}),
        gesture: undefined,
        ears: held.ears === 'twitch' ? undefined : held.ears,
        keepMs: undefined,
        ...holdFor(Math.max(leftMs, EMBODIMENT_HOLD_MS.shortest)),
      }] : []),
    ].map(parseEmbodimentAction);
  }
}
