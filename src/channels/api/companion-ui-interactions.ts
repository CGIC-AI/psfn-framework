import type { TurnCallOffReason } from '../../shared/contracts/channel-prompt-port.js';
/**
 * The prompt turns one Companion UI socket is running, by request id. Each
 * socket holds its own instance, so a turn is keyed by its owning socket as
 * well: no other tab, person or companion can stop it or collide with it by
 * choosing the same id (psfn-framework-13otc).
 */
export class CompanionUiInteractions {
  private readonly active = new Map<string, AbortController>();

  /** Runs one typed, touch or spoken turn; only this socket's `interrupt` aborts its signal. */
  async run<T>(interactionId: string, turn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    this.active.set(interactionId, controller);
    try {
      return await turn(controller.signal);
    } finally {
      this.active.delete(interactionId);
    }
  }

  /** False when this socket is not running that turn, whoever else may be. */
  interrupt(interactionId: string, reason: TurnCallOffReason = 'client_disconnected'): boolean {
    const controller = this.active.get(interactionId);
    controller?.abort(reason);
    return controller !== undefined;
  }
}
