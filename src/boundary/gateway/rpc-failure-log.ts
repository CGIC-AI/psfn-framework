import { JSONRPCErrorException } from 'json-rpc-2.0';
import type { createComponentLogger } from '../../shared/logger.js';
import { GatewayLLMRequestCancelledError } from './llm-request-cancellation.js';

type RpcFailureLogger = Pick<ReturnType<typeof createComponentLogger>, 'info' | 'warn' | 'error'>;

/**
 * json-rpc-2.0 reports failures with console.warn unless told otherwise. That
 * prints the raw error with its stack, or a whole rejected message, past log
 * privacy. Both ends of the gateway link report here instead. A JSON-RPC error
 * is an answer the method chose to give, so it is only a warning. A request its
 * own caller cancelled did not fail at all.
 */
export function createRpcFailureListeners(log: RpcFailureLogger): {
  method: { errorListener: (message: string, error: unknown) => void };
  message: { errorListener: () => void };
} {
  return {
    method: {
      errorListener: (message, error) => {
        const method = /"([^"]+)" JSON-RPC method/.exec(message)?.[1];
        if (error instanceof GatewayLLMRequestCancelledError) {
          log.info('Gateway RPC method cancelled by its caller', { method });
          return;
        }
        log[error instanceof JSONRPCErrorException ? 'warn' : 'error']('Gateway RPC method execution failed', { method, error });
      },
    },
    message: { errorListener: () => log.error('Gateway RPC message processing failed') },
  };
}
