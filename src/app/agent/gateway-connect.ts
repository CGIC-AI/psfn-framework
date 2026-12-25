import type { GatewayClient } from '../../boundary/gateway/client.js';
import { computeReconnectDelayMs } from '../../boundary/gateway/transport.js';
import { createComponentLogger } from '../../shared/logger.js';
import { sleep } from '../../shared/utils/timing.js';

const log = createComponentLogger('Agent');

interface ConnectAsAgentOptions {
  connect: () => Promise<GatewayClient>;
  /** There was no gateway for as long as it is worth waiting in this process. */
  onUnreachable: (error: unknown) => never;
  wait?: (delayMs: number) => Promise<void>;
  maxAttempts?: number;
}

/**
 * Connects and says who this agent is before any other traffic: a multi-companion gateway serves nobody
 * it does not know. What it answers is final. A gateway that closes the connection without an answer is
 * about to stop or has no room yet. That is as good as no gateway: wait and try again.
 */
export async function connectAsAgent(
  { connect, onUnreachable, wait = sleep, maxAttempts = 30 }: ConnectAsAgentOptions,
): Promise<GatewayClient> {
  for (let attempt = 1; ; attempt += 1) {
    const gateway = await connect().catch(onUnreachable);
    try {
      await gateway.identifyAsAgent();
    } catch (error) {
      if (!gateway.disconnected) throw error;
    }
    if (!gateway.disconnected) return gateway;

    gateway.destroy();
    if (attempt >= maxAttempts) {
      return onUnreachable(new Error('Gateway closed every connection before it let the agent in'));
    }
    const delayMs = computeReconnectDelayMs(attempt);
    log.info(`Gateway closed the connection before it let the agent in (${attempt}/${maxAttempts}); retrying in ${delayMs}ms...`);
    await wait(delayMs);
  }
}
