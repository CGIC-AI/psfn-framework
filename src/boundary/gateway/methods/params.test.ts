import { JSONRPCErrorCode } from 'json-rpc-2.0';
import { describe, expect, it } from 'vitest';

import {
  agentMethodParamDecoders,
  gatewayMethodParamDecoders,
} from './params.js';

type UnknownDecoder = (params: unknown) => unknown;

const expectedGatewayMethods = [
  'llm.chat',
  'llm.complete',
  'llm.embed',
  'llm.cancel',
  'llm.decide',
  'llm.discover_models',
  'llm.invalidate_model_discovery',
  'discord.send',
  'channel.sendRoomReply',
  'discord.sendMedia',
  'discord.typing',
  'confirmation.list',
  'confirmation.history',
  'confirmation.resolve',
  'notify.ntfy',
  'notify.operator',
  'clarify.deliver',
  'runtime.health',
  'runtime.credential_presence',
  'web.fetch',
  'web.fetch_binary',
  'web.request_binary',
  'web.search',
  'shell.exec',
  'shard.backend.request',
  'vault.write',
  'vault.read',
  'vault.search',
  'vault.daily',
  'fs.read',
  'fs.write',
  'fs.list',
  'fs.search',
  'fs.edit',
  'git.status',
  'git.diff',
  'git.create_branch',
  'git.apply_patch',
  'git.commit',
  'git.open_pr',
  'beads.ready',
  'beads.show',
  'beads.create',
  'beads.update',
  'beads.close',
  'beads.sync',
  'image.create',
  'image.edit',
  'home_assistant.get_states',
  'home_assistant.call_service',
  'home_assistant.check_connection',
  'world.avatar_perceive',
  'world.avatar_map',
  'world.avatar_snapshot',
  'world.avatar_move',
  'world.avatar_act',
  'session.hmac.sign',
  'session.hmac.verify',
  'kube.self_management',
] as const;

const expectedAgentMethods = [
  'memory.external.execute',
  'memory.deletion.snapshot',
  'memory.deletion.partner_alerted',
  'memory.deletion.resolve',
  'contact.authority.snapshot',
  'voice.handleMessage',
  'voice.stream.start',
  'voice.stream.chunk',
  'voice.stream.end',
  'voice.stream.cancel',
  'api.chat.completion',
  'api.chat.cancel',
  'api.companion-ui.shard.action',
  'api.companion-ui.key-shard.action',
  'shard.directory.owner',
  'api.telemetry.ingest',
  'api.health',
  'satellite.response.eligibility',
  'telemetry.turn.performance',
] as const;

function expectInvalid(decoder: UnknownDecoder, params: unknown): void {
  expect(() => decoder(params)).toThrow(expect.objectContaining({
    code: JSONRPCErrorCode.InvalidParams,
  }));
}

describe('gateway RPC parameter decoder catalog', () => {
  it('bounds fs.search raw query characters and UTF-8 bytes in both modes', () => {
    for (const mode of ['literal', 'regex'] as const) {
      for (const query of ['PRIVATE-CONTENT'.repeat(100_000), '界'.repeat(2_731), `${' '.repeat(8_192)}cat`]) {
        expect(() => gatewayMethodParamDecoders['fs.search']({ query, mode }))
          .toThrow(/^fs search query exceeds the supported size limit$/u);
      }
      expect(gatewayMethodParamDecoders['fs.search']({ query: 'cat', mode })).toEqual({ query: 'cat', mode });
    }
  });

  it('keeps the reviewed 59 gateway plus 19 reverse-agent decoder inventory exact', () => {
    expect(Object.keys(gatewayMethodParamDecoders)).toEqual(expectedGatewayMethods);
    expect(Object.keys(agentMethodParamDecoders)).toEqual(expectedAgentMethods);
    expect(expectedGatewayMethods).toHaveLength(59);
    expect(expectedAgentMethods).toHaveLength(19);
  });

  it('rejects non-object params across the complete catalog', () => {
    for (const decoder of Object.values(gatewayMethodParamDecoders)) {
      expectInvalid(decoder, null);
    }
    for (const decoder of Object.values(agentMethodParamDecoders)) {
      expectInvalid(decoder, null);
    }
  });

  it('rejects malformed fields and unexpected top-level properties', () => {
    expectInvalid(gatewayMethodParamDecoders['fs.read'], { path: 42 });
    expectInvalid(gatewayMethodParamDecoders['fs.read'], {
      path: 'notes/today.md',
      unrecognizedAuthority: true,
    });
    expectInvalid(gatewayMethodParamDecoders['llm.chat'], {
      model: 'test-model',
      provider: 'test-provider',
      messages: [{ role: 'user', content: 42 }],
      systemPrompt: '',
    });
    expectInvalid(gatewayMethodParamDecoders['llm.chat'], {
      model: 'test-model',
      provider: 'test-provider',
      messages: [{
        role: 'toolResult',
        toolCallId: 'call-1',
        content: [{ type: 'text', text: 'result' }],
        isError: false,
      }],
      systemPrompt: '',
    });
    expectInvalid(gatewayMethodParamDecoders['notify.ntfy'], {
      message: 'hello',
      sender: { kind: 'operator', provenance: 'test' },
    });
    expectInvalid(agentMethodParamDecoders['voice.stream.chunk'], {
      correlationId: 'correlation-1',
      streamId: 'stream-1',
      sequence: 1,
      text: 42,
    });
    expectInvalid(agentMethodParamDecoders['api.health'], {
      unrecognizedAuthority: true,
    });
    expectInvalid(gatewayMethodParamDecoders['shard.backend.request'], {
      backend: 'container',
      shardId: 'shard-1',
      name: 'worker',
      ownerVersion: 'a'.repeat(64),
      grantDigest: 'b'.repeat(64),
      capabilityTier: 'autonomous',
      customTokens: ['shard.spawn'],
    });
  });

  it('takes a fleet human\'s Companion UI frame from their browser only, never from a Hub device', () => {
    const decode = agentMethodParamDecoders['api.companion-ui.shard.action'];
    const call = {
      requestId: 'request-1',
      principal: { id: 'principal-1', mode: 'api_key' },
      headers: {},
      companionUiCapability: {},
    };
    const hub = { hubDevicePrincipal: {}, hubDeviceAttachment: {} };
    const browser = { ...call, browserAttachment: {} };
    expect(decode(browser)).toBe(browser);
    for (const params of [
      call, { ...call, ...hub }, { ...browser, ...hub }, { ...browser, clientCert: {} },
      { ...browser, hubDeviceAttachment: {} },
    ]) {
      expectInvalid(decode, params);
    }
  });

  it('takes an operator key\'s Companion UI frame only from a named socket', () => {
    const decode = agentMethodParamDecoders['api.companion-ui.key-shard.action'];
    const call = { requestId: 'request-1', principal: { id: 'principal-1', mode: 'api_key' }, rawBodyBase64Url: 'e30' };
    const named = { ...call, connectionId: 'key-socket' };
    expect(decode(named)).toBe(named);
    for (const params of [call, { ...call, connectionId: '' }, { ...named, browserAttachment: {} }]) {
      expectInvalid(decode, params);
    }
  });

  it('returns valid params by identity', () => {
    const fsParams = { path: 'notes/today.md', maxBytes: 1024 };
    const llmParams = {
      model: 'test-model',
      provider: 'test-provider',
      messages: [{ role: 'user' as const, content: 'hello' }],
      systemPrompt: '',
      purpose: 'chat' as const,
    };
    const voiceParams = {
      correlationId: 'correlation-1',
      streamId: 'stream-1',
      sequence: 1,
      text: 'hello',
    };

    expect(gatewayMethodParamDecoders['fs.read'](fsParams)).toBe(fsParams);
    expect(gatewayMethodParamDecoders['llm.complete'](llmParams)).toBe(llmParams);
    expect(agentMethodParamDecoders['voice.stream.chunk'](voiceParams)).toBe(voiceParams);
  });

  it('preserves canonical operator-alert idempotency through the RPC boundary', () => {
    const params = {
      message: 'Budget threshold crossed',
      idempotencyKey: 'model-budget-alert-test-key',
      sender: {
        kind: 'system' as const,
        provenance: 'system.operator_alert.model_budget_threshold',
      },
    };

    expect(gatewayMethodParamDecoders['notify.operator'](params)).toBe(params);
  });

  it('accepts every exact GatewayLLMContentBlock variant', () => {
    const contentBlocks = [
      { type: 'text', text: 'hello', textSignature: 'text-signature' },
      { type: 'image', data: 'base64-data', mimeType: 'image/png' },
      {
        type: 'thinking',
        thinking: 'private reasoning',
        thinkingSignature: 'thinking-signature',
        redacted: true,
      },
      {
        type: 'toolCall',
        id: 'tool-call-1',
        name: 'search',
        arguments: { query: 'hello' },
        thoughtSignature: 'thought-signature',
      },
      { type: 'gateway_image_ref', handle: 'retained-image-1' },
    ];

    for (const block of contentBlocks) {
      const params = {
        messages: [{ role: 'assistant', content: [block] }],
        systemPrompt: 'system',
        purpose: 'background' as const,
      };
      expect(gatewayMethodParamDecoders['llm.complete'](params)).toBe(params);
    }
  });

  it('rejects malformed, unknown, and extended GatewayLLMContentBlock variants', () => {
    const invalidContentBlocks = [
      { type: 'text', text: 42 },
      { type: 'text', text: 'hello', unexpected: true },
      { type: 'image', data: 42, mimeType: false },
      { type: 'thinking', redacted: true },
      { type: 'toolCall', id: 'tool-call-1', name: 'search', arguments: [] },
      { type: 'gateway_image_ref' },
      { type: 'audio', data: 'base64-data' },
    ];

    for (const block of invalidContentBlocks) {
      expectInvalid(gatewayMethodParamDecoders['llm.complete'], {
        messages: [{ role: 'assistant', content: [block] }],
        systemPrompt: 'system',
        purpose: 'background',
      });
    }
  });

  it('takes the model that produced an assistant message whole, and on no other message', () => {
    const produced = { api: 'openai-completions', provider: 'zai', model: 'glm-5.4' };
    const params = (message: Record<string, unknown>) => ({
      messages: [{ content: [{ type: 'thinking', thinking: 'Look it up.', thinkingSignature: 'reasoning_content' }], ...message }],
      systemPrompt: 'system',
      model: '',
      provider: '',
    });
    const valid = params({ role: 'assistant', ...produced });
    expect(gatewayMethodParamDecoders['llm.chat'](valid)).toBe(valid);

    const { model: _model, ...unnamed } = produced;
    for (const message of [
      { role: 'assistant', ...unnamed },
      { role: 'assistant', ...produced, api: '' },
      { role: 'assistant', ...produced, provider: 42 },
      { role: 'assistant', ...produced, responseModel: 'glm-5.4-1201' },
      { role: 'user', ...produced },
    ]) {
      expectInvalid(gatewayMethodParamDecoders['llm.chat'], params(message));
    }
  });

  it('takes the runtime note classes on a conversation message, and no other class', () => {
    const params = (message: Record<string, unknown>) => ({
      messages: [{ content: 'Look around.', ...message }],
      systemPrompt: 'system',
      model: '',
      provider: '',
    });
    for (const message of [{ role: 'user', messageClass: 'systemNote' }, { role: 'assistant', messageClass: 'internalWhisper' }]) {
      const valid = params(message);
      expect(gatewayMethodParamDecoders['llm.chat'](valid)).toBe(valid);
    }
    for (const messageClass of ['outwardSpeech', '', 42]) {
      expectInvalid(gatewayMethodParamDecoders['llm.chat'], params({ role: 'user', messageClass }));
    }
  });

  it('admits only canonical cancellation identifiers', () => {
    const validParams = {
      cancellationId: '44444444-4444-4444-8444-444444444444',
      texts: ['hello'],
    };

    expect(gatewayMethodParamDecoders['llm.embed'](validParams)).toBe(validParams);
    expectInvalid(gatewayMethodParamDecoders['llm.embed'], {
      cancellationId: 'not-a-canonical-uuid',
      texts: ['hello'],
    });
  });

  it('admits complete embedding provenance and rejects partial or invented lanes', () => {
    const usageProvenance = {
      callType: 'background',
      purpose: 'automata_bus.indexing',
      originType: 'background',
      originStage: 'automata_bus.indexing',
      service: 'automata_bus',
      process: 'finding-index',
      runtimeLaneClass: 'background_continuation',
      workloadType: 'automata_bus_indexing',
      workloadId: 'finding-7',
    };
    const valid = { texts: ['hello'], usageProvenance };

    expect(gatewayMethodParamDecoders['llm.embed'](valid)).toBe(valid);
    expectInvalid(gatewayMethodParamDecoders['llm.embed'], {
      texts: ['hello'],
      usageProvenance: { ...usageProvenance, runtimeLaneClass: 'invented_lane' },
    });
    const { workloadId: _missing, ...partial } = usageProvenance;
    expectInvalid(gatewayMethodParamDecoders['llm.embed'], {
      texts: ['hello'],
      usageProvenance: partial,
    });
  });
});
