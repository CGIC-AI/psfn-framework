/**
 * Why a turn was called off; the reason its signal aborts with. `withdrawn`:
 * nobody has heard any of the reply, because the person went on speaking, or
 * seemed to, and a later turn answers everything that was said.
 */
export const TURN_CALL_OFF_REASONS = ['timeout', 'client_disconnected', 'withdrawn'] as const;
export type TurnCallOffReason = typeof TURN_CALL_OFF_REASONS[number];
