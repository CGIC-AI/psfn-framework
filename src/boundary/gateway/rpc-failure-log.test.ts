import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { JSONRPCErrorException } from 'json-rpc-2.0';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { transports } from 'winston';
import { logger } from '../../shared/logger.js';
import { GatewayClientTransportRuntime } from './client/transport-runtime.js';
import type { GatewayRpcConnection } from './transport.js';

describe('failures of methods the gateway calls on the agent', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('log the method and the kind of failure, and print no error text or rejected message', async () => {
    const lines: string[] = [];
    const sink = new transports.Stream({ stream: new Writable({ write(chunk, _encoding, done) { lines.push(String(chunk)); done(); } }) });
    logger.add(sink);
    const printed = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const wire = new EventEmitter();
    const answers: Array<{ id?: number; error?: { message: string } }> = [];
    let sendFailure: Error | undefined;
    const { target } = new GatewayClientTransportRuntime({
      send(frame: unknown) {
        if (sendFailure) throw sendFailure;
        answers.push(frame as typeof answers[number]);
        return true;
      },
      sendHeartbeat: () => true,
      onHeartbeat: () => undefined,
      onMessage: (handler: (message: unknown) => void) => wire.on('message', handler),
      on: () => undefined,
      destroy: () => undefined,
      destroyed: false,
    } as unknown as GatewayRpcConnection, { onChunkNotification: vi.fn(), onFirstOutputNotification: vi.fn(), onClose: vi.fn() });
    try {
      target.addMethod('test.broken', () => {
        throw Object.assign(new TypeError('could not answer "private words"'), { code: 'ECONNRESET' });
      });
      target.addMethod('test.refused', () => {
        throw new JSONRPCErrorException('private refusal', -32001);
      });
      wire.emit('message', { jsonrpc: '2.0', id: 1, method: 'test.broken', params: {} });
      wire.emit('message', { jsonrpc: '2.0', id: 2, method: 'test.refused', params: {} });
      wire.emit('message', { jsonrpc: '1.0', private: 'private frame' });
      await vi.waitFor(() => expect(lines).toHaveLength(4));
      sendFailure = Object.assign(new RangeError('private socket'), { code: 'EPIPE' });
      target.addMethod('test.answered', () => 'private answer');
      wire.emit('message', { jsonrpc: '2.0', id: 3, method: 'test.answered', params: {} });
      await vi.waitFor(() => expect(lines).toHaveLength(5));
      const output = lines.join('');
      expect(output).toMatch(/ERROR \[GatewayClient\] Gateway RPC method execution failed \{"method":"test\.broken","error":"TypeError ECONNRESET \[REDACTED_ERROR_DETAIL\]"\}/);
      expect(output).toMatch(/WARN {2}\[GatewayClient\] Gateway RPC method execution failed \{"method":"test\.refused"/);
      expect(output).toContain('Gateway RPC message processing failed');
      expect(output).toContain('Gateway RPC dispatch failed {"error":"RangeError EPIPE [REDACTED_ERROR_DETAIL]"}');
      expect(output).not.toMatch(/private/);
      expect(printed).not.toHaveBeenCalled();
      // The caller still gets the full answer; only the log is reduced.
      expect(answers.find(answer => answer.id === 2)?.error?.message).toBe('private refusal');
    } finally {
      logger.remove(sink);
    }
  });
});
