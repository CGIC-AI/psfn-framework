/**
 * In-flight model budget reservations (psfn-framework-z18rx).
 *
 * Budget admission reads booked spend from the usage ledger, but a call is
 * booked only after it finishes. Without a reservation every call admitted
 * while others wait at the model-call gate or stream from the provider is
 * admitted against the same snapshot, so the limit is overshot by the sum of
 * their bookings. Each admitted call therefore holds its worst-case estimate
 * here until the booking of its usage has begun, and admission counts what is
 * held. The booking goes on beside the call's answer; a spend query waits for
 * every booking that began before it.
 *
 * Booking and release are not atomic with an admission's spend query: a call
 * can begin its booking after a concurrent admission's query has begun, then
 * release before that admission counts reservations. A released reservation
 * therefore stays counted for every admission whose spend query began before the
 * release, so the call is in the snapshot, in the reservations, or both; never
 * in neither.
 *
 * The ledger is process-local: it bounds calls admitted through one
 * controller, not calls admitted by another process against the same budget.
 */

interface HeldReservation {
  readonly scope: string;
  readonly amountUsd: number;
  /** Sequence number of the release; undefined while the call is in flight. */
  releasedAt?: number;
}

export interface ModelBudgetReservation {
  readonly amountUsd: number;
  /** Idempotent: the first call returns the hold, later calls do nothing. */
  release(): void;
}

export interface ModelBudgetSpendRead {
  /** Worst-case USD held for in-flight calls this read's snapshot may not include. */
  reservedUsd(): number;
  /** Hold `amountUsd` for an admitted call; ends this read. */
  reserve(amountUsd: number): ModelBudgetReservation;
  /** End this read without holding anything. */
  close(): void;
}

/** A scope is a companion id; the empty scope is the store tenant and overlaps every scope. */
function scopesOverlap(left: string, right: string): boolean {
  return left === right || left === '' || right === '';
}

export class InFlightReservationLedger {
  private sequence = 0;
  private readonly held = new Set<HeldReservation>();
  /** Start sequence of every read still open; a multiset by read identity. */
  private readonly openReads = new Map<object, number>();

  /**
   * Open a read before querying booked spend. Count `reservedUsd()` and
   * `reserve()` after the query with no await between them, so no other
   * admission can interleave.
   */
  beginSpendRead(scope: string | undefined): ModelBudgetSpendRead {
    const normalizedScope = scope?.trim() ?? '';
    const startedAt = this.sequence;
    const identity = {};
    this.openReads.set(identity, startedAt);
    let open = true;
    const end = () => {
      if (!open) return;
      open = false;
      this.openReads.delete(identity);
      this.prune();
    };
    return {
      reservedUsd: () => {
        let total = 0;
        for (const reservation of this.held) {
          if (!scopesOverlap(reservation.scope, normalizedScope)) continue;
          if (reservation.releasedAt !== undefined && reservation.releasedAt <= startedAt) continue;
          total += reservation.amountUsd;
        }
        return total;
      },
      reserve: (amountUsd) => {
        const reservation = this.hold(normalizedScope, amountUsd);
        end();
        return reservation;
      },
      close: end,
    };
  }

  private hold(scope: string, amountUsd: number): ModelBudgetReservation {
    if (!Number.isFinite(amountUsd) || amountUsd < 0) {
      throw new Error('Model budget reservation amount must be a finite number >= 0');
    }
    const reservation: HeldReservation = { scope, amountUsd };
    this.held.add(reservation);
    return {
      amountUsd,
      release: () => {
        if (reservation.releasedAt !== undefined) return;
        this.sequence += 1;
        reservation.releasedAt = this.sequence;
        this.prune();
      },
    };
  }

  /** Forget released reservations no open read can still need. */
  private prune(): void {
    let oldestOpenRead = Number.POSITIVE_INFINITY;
    for (const startedAt of this.openReads.values()) {
      oldestOpenRead = Math.min(oldestOpenRead, startedAt);
    }
    for (const reservation of this.held) {
      if (reservation.releasedAt !== undefined && reservation.releasedAt <= oldestOpenRead) {
        this.held.delete(reservation);
      }
    }
  }
}
