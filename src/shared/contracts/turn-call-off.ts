/**
 * Why a turn was called off; the reason its signal aborts with. `withdrawn`:
 * nobody has heard or read any of the reply, because the person went on
 * speaking and a later turn answers everything at once.
 */
export const TURN_CALL_OFF_REASONS = ['timeout', 'client_disconnected', 'withdrawn'] as const;
export type TurnCallOffReason = typeof TURN_CALL_OFF_REASONS[number];
