import { JSONRPCErrorException } from 'json-rpc-2.0';
import type { createComponentLogger } from '../../shared/logger.js';

type RpcFailureLogger = Pick<ReturnType<typeof createComponentLogger>, 'warn' | 'error'>;

/**
 * json-rpc-2.0 reports failures with console.warn unless told otherwise. That
 * prints the raw error with its stack, or a whole rejected message, past log
 * privacy. Both ends of the gateway link report here instead. A JSON-RPC error
 * is an answer the method chose to give, so it is only a warning.
 */
export function createRpcFailureListeners(log: RpcFailureLogger): {
  method: { errorListener: (message: string, error: unknown) => void };
  message: { errorListener: () => void };
} {
  return {
    method: {
      errorListener: (message, error) => {
        const method = /"([^"]+)" JSON-RPC method/.exec(message)?.[1];
        log[error instanceof JSONRPCErrorException ? 'warn' : 'error']('Gateway RPC method execution failed', { method, error });
      },
    },
    message: { errorListener: () => log.error('Gateway RPC message processing failed') },
  };
}
