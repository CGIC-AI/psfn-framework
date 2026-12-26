import { toErrorMessage } from './utils/errors.js';

/**
 * A channel send failed before any part of it can have been delivered, so it is
 * safe to send again. Any other send failure leaves that open.
 */
export class ChannelSendRefusedError extends Error {
  /** The channel would refuse the same send again. Otherwise a later try may work. */
  readonly permanent: boolean;

  constructor(cause: unknown, options: { permanent?: boolean } = {}) {
    super(toErrorMessage(cause), { cause });
    this.name = 'ChannelSendRefusedError';
    this.permanent = options.permanent === true;
  }
}
