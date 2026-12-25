import { GATEWAY_RPC_GLOBAL_WORK_BYTES, GATEWAY_RPC_GLOBAL_WORK_REQUESTS } from '../transport-flow-limits.js';

/**
 * Every retained queued/active frame is charged before admission. Active
 * handler charges survive disconnect until the actual promise settles. Only
 * requests are counted, because they take long. A connection may hold many more
 * short frames, and two that flood with them must not cost a third one hers.
 */
export class GatewayRpcWorkBudget {
  private retainedCount = 0;
  private retainedBytes = 0;

  reserve(bytes: number, isRequest: boolean): (() => void) | undefined {
    const requests = isRequest ? 1 : 0;
    if (this.retainedCount + requests > GATEWAY_RPC_GLOBAL_WORK_REQUESTS
      || bytes > GATEWAY_RPC_GLOBAL_WORK_BYTES - this.retainedBytes) return undefined;
    this.retainedCount += requests;
    this.retainedBytes += bytes;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.retainedCount -= requests;
      this.retainedBytes -= bytes;
    };
  }
}
