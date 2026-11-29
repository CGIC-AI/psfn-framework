import { JSONRPCErrorException } from 'json-rpc-2.0';
import { isRecord } from '../../../shared/utils/types.js';
import { GatewayErrors } from '../protocol.js';

/**
 * 6lkdw: rebuild the provider's credential refusal with its HTTP status, so the
 * agent's fallback runner demotes the refused slot rather than walking into it
 * on every call.
 */
export function credentialRejectedErrorFromRpc(error: unknown): Error | undefined {
  if (
    !(error instanceof JSONRPCErrorException)
    || error.code !== GatewayErrors.MODEL_CREDENTIAL_REJECTED
    || !isRecord(error.data)
    || (error.data.httpStatus !== 401 && error.data.httpStatus !== 403)
  ) {
    return undefined;
  }
  return Object.assign(new Error(error.message), { status: error.data.httpStatus });
}
