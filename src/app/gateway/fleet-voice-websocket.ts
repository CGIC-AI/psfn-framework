import type { IncomingMessage } from 'node:http';
import type { VoiceWebSocketRuntime } from '../../channels/api/voice-websocket.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';

const log = createComponentLogger('GatewayApiSurface');

/** The gateway cannot do what the connection is for. */
const CLOSE_CODE_UNAVAILABLE = 1011;

/**
 * The API voice websocket of a gateway with several companions. A connection is
 * with the companion of the API channel, so it hears and speaks with her
 * settings. A satellite is shared: who answers is known only when the words are
 * there, so it hears with the settings that all of them share.
 */
export function createFleetVoiceWebSocketRuntime(options: {
  /** With the settings that all share. Undefined where these have no speech. */
  shared: VoiceWebSocketRuntime | undefined;
  companionId: string;
  /** With the settings of that companion. */
  createHers: () => VoiceWebSocketRuntime | undefined;
  isSatellite: (request: IncomingMessage) => boolean;
}): VoiceWebSocketRuntime | undefined {
  const { shared, companionId, isSatellite } = options;
  let hers: VoiceWebSocketRuntime | undefined;
  try {
    hers = options.createHers();
  } catch (error) {
    // What is wrong with her settings must not silence the satellites.
    log.warn('The companion of the API channel cannot be spoken with on the API voice websocket', {
      companionId, error: toErrorMessage(error),
    });
  }
  const runtimes = [shared, hers].filter(runtime => runtime !== undefined);
  if (runtimes.length === 0) return undefined;
  return {
    maxFrameBytes: runtimes[0]!.maxFrameBytes,
    attach(connection, context) {
      const runtime = isSatellite(context.request) ? shared : hers;
      if (runtime) return runtime.attach(connection, context);
      connection.close(CLOSE_CODE_UNAVAILABLE, 'speech is not available');
      return () => undefined;
    },
    async stop() {
      await Promise.all(runtimes.map(async runtime => { await runtime.stop(); }));
    },
  };
}
