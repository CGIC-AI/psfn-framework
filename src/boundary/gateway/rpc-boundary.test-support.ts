import { EventEmitter } from 'node:events';
import { JSONRPCServer } from 'json-rpc-2.0';
import { GatewayClient } from './client.js';
import type { GatewayRpcSerializedTransportStats, NdjsonConnection } from './transport.js';

const EMPTY_STATS: GatewayRpcSerializedTransportStats = {
  frameCount: 0,
  serializedBytes: 0,
  rpcCallCount: 0,
  byMethod: {},
};

export interface GatewayRpcBoundary {
  /** The gateway-side server; register real gateway methods on it. */
  server: JSONRPCServer;
  /** The agent-side client, connected to `server`. */
  client: GatewayClient;
  destroy(): void;
}

/**
 * Wire a real agent-side GatewayClient to a real gateway-side JSONRPCServer.
 * Every frame crosses `JSON.parse(JSON.stringify(...))` in both directions, so a
 * test exercises genuine json-rpc-2.0 serialization and the server's default
 * error mapping, not an in-process shortcut.
 */
export function createGatewayRpcBoundary(): GatewayRpcBoundary {
  const server = new JSONRPCServer();
  const emitter = new EventEmitter();
  const conn = {
    send(data: unknown): boolean {
      const request = JSON.parse(JSON.stringify(data)) as { method?: unknown };
      if (typeof request.method === 'string') {
        void server.receive(request as Parameters<typeof server.receive>[0]).then((response) => {
          if (response) {
            emitter.emit('message', JSON.parse(JSON.stringify(response)));
          }
        });
      }
      return true;
    },
    sendHeartbeat(): boolean {
      return true;
    },
    onHeartbeat(): void {},
    onMessage(handler: (message: unknown) => void): void {
      emitter.on('message', handler);
    },
    on(): void {},
    destroy(): void {
      emitter.removeAllListeners();
    },
    get destroyed(): boolean {
      return false;
    },
    get serializedTransportStats(): GatewayRpcSerializedTransportStats {
      return EMPTY_STATS;
    },
  };
  const client = new GatewayClient(conn as unknown as NdjsonConnection, 1024);
  return {
    server,
    client,
    destroy: () => {
      client.destroy();
      emitter.removeAllListeners();
    },
  };
}
