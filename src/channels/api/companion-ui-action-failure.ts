import { CompanionUiActionDeniedError } from '../../boundary/gateway/companion-ui-action-broker.js';
import { FleetAuthorizationDeniedError } from '../../boundary/gateway/fleet-authorization-context.js';
import { CompanionUiProtocolError } from '../../boundary/fleet-auth/companion-ui-action.js';

/**
 * How a failed Companion UI action frame is reported to the browser
 * (psfn-framework-u42t5). `denied` is an authority or protocol refusal the
 * client caused or cannot overcome by retrying; `internal_error` is a server
 * fault (provider outage, preview crash) behind an admitted action. Both close
 * the socket; only the code differs, and neither carries error text.
 * `cancelled` (psfn-framework-mg891) is the terminal of an admitted turn that
 * an interrupt stopped: it is an expected outcome, so the socket stays open
 * and the next request on it proceeds normally. `contact_unlinked` is the refusal
 * of a sign-in that is linked to no contact here. Only the operator can repair
 * that, and a new connection changes nothing, so the socket stays open too.
 */
export type CompanionUiActionFailureCode = 'denied' | 'internal_error' | 'cancelled' | 'contact_unlinked';

/** A socket-local authority or protocol refusal (duplicate request id, closed session, ...). */
export class CompanionUiSocketDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * An admitted conversation turn ended because its interaction was interrupted.
 * Unless it had `reachedHer`, nothing of it is on record, and she does not know what was said.
 */
export class CompanionUiInteractionCancelledError extends Error {
  constructor(readonly reachedHer = true) {
    super('Companion UI interaction was cancelled');
    this.name = new.target.name;
  }
}

/** The agent does not know whose words these are, and took none of them. */
export class CompanionUiContactUnlinkedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = new.target.name;
  }
}

function isDenial(error: unknown): boolean {
  return error instanceof CompanionUiSocketDeniedError
    || error instanceof CompanionUiActionDeniedError
    || error instanceof CompanionUiProtocolError
    // A store that cannot answer is our fault, not a refusal.
    || (error instanceof FleetAuthorizationDeniedError && error.code !== 'authorization_store_error');
}

/**
 * Anything that failed before the frame reached its dispatcher is a protocol
 * refusal. Inside dispatch, only a typed refusal is a denial; every other
 * error is an internal failure the operator must see in the log.
 */
export function classifyCompanionUiActionFailure(
  error: unknown,
  dispatching: boolean,
): CompanionUiActionFailureCode {
  if (!dispatching) return 'denied';
  if (error instanceof CompanionUiInteractionCancelledError) return 'cancelled';
  if (error instanceof CompanionUiContactUnlinkedError) return 'contact_unlinked';
  return isDenial(error) ? 'denied' : 'internal_error';
}

export function companionUiActionFailureFrame(
  requestId: string,
  code: CompanionUiActionFailureCode,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    type: 'result',
    requestId,
    ok: false,
    error: { code },
  };
}
