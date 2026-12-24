import { describe, expect, it, vi } from 'vitest';
import { fromAny } from '@total-typescript/shoehorn';
import { CompanionUiInteractionCancelledError } from '../../channels/api/companion-ui-action-failure.js';
import type { HubDeviceAttachmentSnapshot } from '../../shared/contracts/hub-device-ingress.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { compileCompanionUiAction } from '../fleet-auth/companion-ui-action.js';
import { CompanionUiActionDeniedError } from './companion-ui-action-broker.js';
import { dispatchCompanionUiShard } from './companion-ui-shards.js';

const companionId = createCompanionId('11111111-1111-4111-8111-111111111111');
const operatorKey = { principal: { id: 'operator-key-principal', mode: 'api_key' as const }, headers: {} };
const hubHuman = {
  principal: { id: 'satellite-key-principal', mode: 'api_key' as const, scope: 'satellite' as const },
  headers: { 'x-psfn-satellite-id': 'office' },
  hubDevicePrincipal: fromAny({ kind: 'hub_device' }),
  hubDeviceAttachment: fromAny<HubDeviceAttachmentSnapshot, unknown>({ actor: { kind: 'human' } }),
  companionUiCapability: fromAny({ token: 'child-token' }),
};

function compiled(resource: string, body: Record<string, unknown> = {}) {
  return compileCompanionUiAction(Buffer.from(JSON.stringify({
    schemaVersion: 1,
    requestId: 'request-1',
    action: resource === 'shards.interact' || resource === 'shards.interrupt'
      ? 'companion.interact'
      : 'companion.read',
    resource,
    body,
  })), companionId, { capabilities: ['text', 'audio_output'], telemetryScopes: ['status'] });
}

function runtime(result: unknown = { ok: true, response: [] }) {
  return {
    handleCompanionUiShardAction: vi.fn(async () => fromAny<never, unknown>(result)),
    handleCompanionUiKeyShardAction: vi.fn(async () => fromAny<never, unknown>(result)),
  };
}

const socket = { interrupt: () => false };

describe('Companion UI agent-owned frames', () => {
  it('sends an operator key frame as its principal, its socket and the exact raw body', async () => {
    const port = runtime();
    const frame = compiled('shards.list');
    await expect(dispatchCompanionUiShard({
      compiled: frame, authority: operatorKey, socket: { ...socket, connectionId: 'key-socket' }, runtime: port,
    })).resolves.toEqual({ handled: true, result: [] });
    expect(port.handleCompanionUiKeyShardAction).toHaveBeenCalledWith(companionId, {
      principal: operatorKey.principal,
      connectionId: 'key-socket',
      rawBodyBase64Url: Buffer.from(frame.target.body).toString('base64url'),
    });
    expect(port.handleCompanionUiShardAction).not.toHaveBeenCalled();
  });

  it('sends a Hub human frame with its attachment and signed capability, never on the key route', async () => {
    const port = runtime();
    await dispatchCompanionUiShard({ compiled: compiled('shards.list'), authority: hubHuman, socket, runtime: port });
    expect(port.handleCompanionUiShardAction).toHaveBeenCalledWith(companionId, hubHuman);
    const { companionUiCapability: _signed, ...unsigned } = hubHuman;
    await expect(dispatchCompanionUiShard({
      compiled: compiled('shards.list'), authority: unsigned, socket, runtime: port,
    })).rejects.toBeInstanceOf(CompanionUiActionDeniedError);
    expect(port.handleCompanionUiKeyShardAction).not.toHaveBeenCalled();
  });

  it('refuses to read a history for a per-connection Hub channel', async () => {
    const port = runtime();
    await expect(dispatchCompanionUiShard({
      compiled: compiled('conversation.history'), authority: hubHuman, socket, runtime: port,
    })).rejects.toBeInstanceOf(CompanionUiActionDeniedError);
    expect(port.handleCompanionUiShardAction).not.toHaveBeenCalled();
  });

  it('leaves other frames to their dispatchers', async () => {
    const port = runtime();
    await expect(dispatchCompanionUiShard({
      compiled: compiled('conversation.status'), authority: operatorKey, socket, runtime: port,
    })).resolves.toEqual({ handled: false });
    expect(port.handleCompanionUiKeyShardAction).not.toHaveBeenCalled();
  });

  it('fails closed on an agent denial and on anything but a key on a named socket', async () => {
    await expect(dispatchCompanionUiShard({
      compiled: compiled('shards.list'), authority: operatorKey, socket: { ...socket, connectionId: 'key-socket' },
      runtime: runtime({ ok: false, error: { status: 403, type: 'companion_ui_shard_action_denied', message: 'no' } }),
    })).rejects.toThrow('companion_ui_shard_action_denied');
    const port = runtime();
    await expect(dispatchCompanionUiShard({
      compiled: compiled('shards.list'),
      authority: { principal: { id: 'local', mode: 'insecure_local' }, headers: {} },
      socket: { ...socket, connectionId: 'key-socket' },
      runtime: port,
    })).rejects.toThrow('api_key principal');
    await expect(dispatchCompanionUiShard({
      compiled: compiled('shards.list'), authority: operatorKey, socket, runtime: port,
    }), 'a key whose socket has no name').rejects.toThrow('named socket');
    expect(port.handleCompanionUiKeyShardAction).not.toHaveBeenCalled();
  });

  it('asks the agent to stop a shard turn only for the socket that started it', async () => {
    const port = runtime({ ok: true, response: { interrupted: true, interactionId: 'turn-1' } });
    const frame = compiled('shards.interrupt', { shardId: 'shard-1', interactionId: 'turn-1' });
    await expect(dispatchCompanionUiShard({ compiled: frame, authority: hubHuman, socket, runtime: port }))
      .resolves.toEqual({
        handled: true,
        result: {
          interrupted: false,
          interactionId: 'turn-1',
          attribution: { parentCompanionId: companionId, shardId: 'shard-1' },
        },
      });
    expect(port.handleCompanionUiShardAction).not.toHaveBeenCalled();

    const interrupt = vi.fn(() => true);
    await expect(dispatchCompanionUiShard({
      compiled: frame, authority: hubHuman, socket: { interrupt }, runtime: port,
    })).resolves.toEqual({ handled: true, result: { interrupted: true, interactionId: 'turn-1' } });
    expect(interrupt).toHaveBeenCalledWith('turn-1');
  });

  it('ends an interrupted shard turn as a cancellation', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(dispatchCompanionUiShard({
      compiled: compiled('shards.interact', { shardId: 'shard-1', content: 'hello' }),
      authority: hubHuman,
      socket: { ...socket, signal: controller.signal },
      runtime: runtime({
        ok: false, error: { status: 503, type: 'companion_ui_shard_action_unavailable', message: 'stopped' },
      }),
    })).rejects.toBeInstanceOf(CompanionUiInteractionCancelledError);
  });
});
