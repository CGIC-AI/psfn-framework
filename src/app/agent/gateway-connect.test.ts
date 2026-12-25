import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayClient } from '../../boundary/gateway/client.js';
import { createSocketServer, type GatewayRpcConnection } from '../../boundary/gateway/transport.js';
import { connectAsAgent } from './gateway-connect.js';

type Treatment = (connection: GatewayRpcConnection) => void;

const answer = (reply: Record<string, unknown>, then: Treatment = () => undefined): Treatment => connection => {
  connection.onMessage(message => {
    connection.send({ jsonrpc: '2.0', id: (message as { id: unknown }).id, ...reply });
    then(connection);
  });
};
const letIn = { result: { success: true, role: 'agent' } };
const close: Treatment = connection => connection.destroy();
const closeWhenAsked: Treatment = connection => connection.onMessage(() => connection.destroy());

describe('connectAsAgent', () => {
  const left = new Error('left the process');
  const onUnreachable = vi.fn((): never => { throw left; });
  const wait = vi.fn(async () => undefined);
  let directory: string;
  let server: Server | undefined;
  let clients: GatewayClient[];

  beforeEach(() => {
    vi.clearAllMocks();
    directory = mkdtempSync(join(tmpdir(), 'psfn-agent-connect-'));
    clients = [];
  });

  afterEach(async () => {
    for (const client of clients) client.destroy();
    await new Promise<void>(resolve => { if (server) server.close(() => resolve()); else resolve(); });
    server = undefined;
    rmSync(directory, { recursive: true, force: true });
  });

  /** A gateway that treats one connection after the other as the list says. */
  async function gatewayThat(...treatments: Treatment[]): Promise<() => Promise<GatewayClient>> {
    const socketPath = join(directory, 's');
    server = createSocketServer(socketPath, connection => treatments.shift()?.(connection));
    await new Promise(resolve => server!.once('listening', resolve));
    return async () => {
      const client = await GatewayClient.connect(socketPath, 8);
      clients.push(client);
      return client;
    };
  }

  it('tries again when the gateway closes the connection instead of answering', async () => {
    const connect = await gatewayThat(close, closeWhenAsked, answer(letIn));

    const gateway = await connectAsAgent({ connect, onUnreachable, wait });

    expect(clients).toHaveLength(3);
    expect(gateway).toBe(clients[2]);
    expect(gateway.disconnected).toBe(false);
    expect(wait).toHaveBeenCalledTimes(2);
    expect(onUnreachable).not.toHaveBeenCalled();
  });

  it('takes a refusal that the gateway answers for final', async () => {
    const connect = await gatewayThat(answer({ error: { code: 0, message: 'companion is not in the fleet' } }));

    await expect(connectAsAgent({ connect, onUnreachable, wait })).rejects.toThrow('companion is not in the fleet');

    expect(clients).toHaveLength(1);
    expect(wait).not.toHaveBeenCalled();
    expect(onUnreachable).not.toHaveBeenCalled();
  });

  it('leaves no gap in which a lost connection goes unheard', async () => {
    const connect = await gatewayThat(answer(letIn, close));

    const gateway = await connectAsAgent({ connect, onUnreachable, wait });
    const lost = new Promise(resolve => gateway.onDisconnect(resolve));

    await expect(lost).resolves.toEqual({ source: 'close' });
  });

  it('does not keep a connection that was gone by the time the answer was read', async () => {
    const gone = fromPartial<GatewayClient>({
      identifyAsAgent: async () => undefined, disconnected: true, destroy: vi.fn(),
    });
    const open = fromPartial<GatewayClient>({ identifyAsAgent: async () => undefined, disconnected: false });
    const connect = vi.fn(async () => open).mockResolvedValueOnce(gone);

    await expect(connectAsAgent({ connect, onUnreachable, wait })).resolves.toBe(open);

    expect(gone.destroy).toHaveBeenCalledOnce();
  });

  it('gives up like for a gateway that is not there when it is never let in', async () => {
    const connect = vi.fn(async () => fromPartial<GatewayClient>({
      identifyAsAgent: async () => { throw new Error('Gateway connection closed'); },
      disconnected: true,
      destroy: () => undefined,
    }));

    await expect(connectAsAgent({ connect, onUnreachable, wait, maxAttempts: 3 })).rejects.toBe(left);

    expect(connect).toHaveBeenCalledTimes(3);
    expect(wait).toHaveBeenCalledTimes(2);
    expect(onUnreachable).toHaveBeenCalledOnce();
  });

  it('gives up when there is no connection at all', async () => {
    const refused = new Error('connect ECONNREFUSED');

    await expect(connectAsAgent({
      connect: async () => { throw refused; }, onUnreachable, wait,
    })).rejects.toBe(left);

    expect(onUnreachable).toHaveBeenCalledExactlyOnceWith(refused);
  });
});
