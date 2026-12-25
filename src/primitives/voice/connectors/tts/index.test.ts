import { describe, expect, it, vi } from 'vitest';
import { createEnvCredentialVault } from '../../../../boundary/custody/credential-vault.js';
import { ElevenLabsStreamingTtsConnector } from './elevenlabs-stream.js';
import { EchoStreamingTtsConnector } from './echo-stream.js';
import {
  createStreamingTtsConnector,
  getStreamingTtsProviderEligibility,
  getStreamingTtsProviderMetadata,
  registerStreamingTtsConnectorFactory,
  registerStreamingTtsProvider,
  resolveStreamingTtsRuntimeConfig,
  type EchoTtsProviderSettings,
} from './index.js';
import type { StreamingTtsConnector, TtsAudioChunk } from './types.js';

function createStubConnector(id: string): StreamingTtsConnector {
  return {
    id,
    synthesizeStream: vi.fn(async () => ({
      audio: (async function* emptyAudio(): AsyncGenerator<TtsAudioChunk> {})(),
      cancel: async (): Promise<void> => {},
    })),
    synthesizeBuffer: vi.fn(async () => Buffer.alloc(0)),
  };
}

describe('createStreamingTtsConnector', () => {
  it('creates the ElevenLabs connector for provider "elevenlabs"', () => {
    const connector = createStreamingTtsConnector('elevenlabs', {
      apiKey: 'test-key',
      voiceId: 'test-voice',
      modelId: 'eleven_turbo_v2_5',
      endpointBase: 'https://api.elevenlabs.io/v1',
    });

    expect(connector).toBeInstanceOf(ElevenLabsStreamingTtsConnector);
    expect(connector.id).toBe('elevenlabs');
  });

  it('creates the Echo connector for provider "echo"', () => {
    const connector = createStreamingTtsConnector('echo', {
      url: 'http://127.0.0.1:5050/v1/audio/speech',
      voice: 'echo-voice-1',
      preset: 'normal',
      model: 'echo-v1',
    });

    expect(connector).toBeInstanceOf(EchoStreamingTtsConnector);
    expect(connector.id).toBe('echo');
  });

  it('dispatches to a registered factory for provider "echo"', () => {
    const connector = createStubConnector('echo-test');
    const factory = vi.fn((config: EchoTtsProviderSettings) => {
      expect(config).toMatchObject({
        url: 'http://127.0.0.1:5050/v1/audio/speech',
        voice: 'echo-voice-1',
        preset: 'normal',
        model: 'echo-v1',
      });
      return connector;
    });
    const restoreFactory = registerStreamingTtsConnectorFactory('echo', factory);

    try {
      const result = createStreamingTtsConnector('echo', {
        url: 'http://127.0.0.1:5050/v1/audio/speech',
        voice: 'echo-voice-1',
        preset: 'normal',
        model: 'echo-v1',
      });

      expect(factory).toHaveBeenCalledTimes(1);
      expect(result).toBe(connector);
    } finally {
      restoreFactory();
    }
  });

  it('throws a deterministic error for invalid providers', () => {
    expect(() => createStreamingTtsConnector('invalid-provider' as never, {} as never)).toThrow(
      'Unsupported streaming TTS provider: invalid-provider',
    );
  });

  it('dispatches to a registered provider without core switch edits', () => {
    const connector = createStubConnector('plugin-test');
    const factory = vi.fn((config: { endpoint: string }) => {
      expect(config).toEqual({ endpoint: 'https://plugin-tts.invalid' });
      return connector;
    });
    const restoreProvider = registerStreamingTtsProvider('plugin-test', {
      createConnector: factory,
      metadata: {
        isConfigured: (config) => Boolean(config.pluginTtsToken),
      },
    });

    try {
      const result = createStreamingTtsConnector('plugin-test', {
        endpoint: 'https://plugin-tts.invalid',
      });

      expect(factory).toHaveBeenCalledTimes(1);
      expect(result).toBe(connector);
    } finally {
      restoreProvider();
    }
  });

  it('exposes provider metadata without runtime auto-selection', () => {
    const restoreProvider = registerStreamingTtsProvider('plugin-test', {
      createConnector: vi.fn(() => createStubConnector('plugin-test')),
      metadata: {
        isConfigured: (config) => Boolean(config.pluginTtsToken),
        eligibility: {},
      },
    });

    try {
      expect(getStreamingTtsProviderMetadata('elevenlabs')?.isConfigured({
        elevenLabsApiKey: 'elevenlabs-key',
      })).toBe(true);
      expect(getStreamingTtsProviderEligibility('elevenlabs')).toEqual({
        requiredTokens: ['external.web'],
      });
      expect(getStreamingTtsProviderMetadata('plugin-test')?.isConfigured({ pluginTtsToken: 'plugin-key' })).toBe(true);
    } finally {
      restoreProvider();
    }
  });

  it('resolves built-in runtime config without entrypoint switch logic', () => {
    expect(resolveStreamingTtsRuntimeConfig('echo', {
      echoTtsUrl: 'http://127.0.0.1:5050/v1/audio/speech',
      echoTtsVoice: 'echo-voice-1',
      echoTtsPreset: 'normal',
      echoTtsModel: 'echo-v1',
    })).toEqual({
      url: 'http://127.0.0.1:5050/v1/audio/speech',
      voice: 'echo-voice-1',
      preset: 'normal',
      model: 'echo-v1',
    });
  });

  it('resolves the speech server from its settings, with or without a key', () => {
    const settings = {
      speechServerUrl: 'http://speech.example.test:9100',
      speechServerTtsModel: 'omnivoice',
      speechServerVoice: 'companion-default',
    };
    expect(resolveStreamingTtsRuntimeConfig('speech_server', settings)).toEqual({
      url: 'http://speech.example.test:9100',
      model: 'omnivoice',
      voice: 'companion-default',
    });
    expect(resolveStreamingTtsRuntimeConfig('speech_server', {
      ...settings, speechServerApiKey: 'gateway-resolved-key',
    })).toMatchObject({ apiKey: 'gateway-resolved-key' });
    expect(() => resolveStreamingTtsRuntimeConfig('speech_server', { ...settings, speechServerVoice: ' ' }))
      .toThrow('Speech server selected but speechServerVoice is not configured in settings.json');
  });

  it('consumes the gateway-resolved credential and never reaches for a vault (mp1pf)', () => {
    // hydrateSecretBearingConfig resolves ELEVENLABS_API_KEY (inline, vault, or
    // env) on the gateway side and writes the plain value onto the substrate
    // config. The shared index only reads that resolved value.
    expect(resolveStreamingTtsRuntimeConfig('elevenlabs', {
      elevenLabsApiKey: 'gateway-resolved-key',
      elevenLabsVoiceId: 'voice-id',
      elevenLabsModelId: 'eleven_turbo_v2_5',
      elevenLabsEndpointBase: 'https://api.elevenlabs.io/v1',
    })).toEqual({
      apiKey: 'gateway-resolved-key',
      voiceId: 'voice-id',
      modelId: 'eleven_turbo_v2_5',
      endpointBase: 'https://api.elevenlabs.io/v1',
    });

    // A config that carries only a vault handle is unconfigured here: the index
    // must not resolve credentials itself, and must fail closed rather than
    // silently importing the secret-bearing custody module.
    const vaultOnlyConfig = {
      credentialVault: createEnvCredentialVault({ ELEVENLABS_API_KEY: 'vault-key' }),
      elevenLabsVoiceId: 'voice-id',
      elevenLabsModelId: 'eleven_turbo_v2_5',
      elevenLabsEndpointBase: 'https://api.elevenlabs.io/v1',
    };
    expect(getStreamingTtsProviderMetadata('elevenlabs')?.isConfigured(vaultOnlyConfig)).toBe(false);
    expect(() => resolveStreamingTtsRuntimeConfig('elevenlabs', vaultOnlyConfig)).toThrow(
      'ElevenLabs TTS provider selected but ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are not configured',
    );
  });

  it('resolves registered provider runtime config without core switch edits', () => {
    const restoreProvider = registerStreamingTtsProvider('plugin-test', {
      createConnector: vi.fn(() => createStubConnector('plugin-test')),
      metadata: {
        isConfigured: (config) => Boolean(config.pluginTtsToken),
      },
      resolveRuntimeConfig: (config) => ({ endpoint: String(config.pluginTtsEndpoint) }),
    });

    try {
      expect(resolveStreamingTtsRuntimeConfig('plugin-test', {
        pluginTtsToken: 'plugin-key',
        pluginTtsEndpoint: 'https://plugin-tts.invalid',
      })).toEqual({
        endpoint: 'https://plugin-tts.invalid',
      });
    } finally {
      restoreProvider();
    }
  });

  it('fails closed when a provider lacks runtime bootstrap config', () => {
    const restoreProvider = registerStreamingTtsProvider('plugin-test', {
      createConnector: vi.fn(() => createStubConnector('plugin-test')),
      metadata: {
        isConfigured: (config) => Boolean(config.pluginTtsToken),
      },
    });

    try {
      expect(() => resolveStreamingTtsRuntimeConfig('plugin-test', {
        pluginTtsToken: 'plugin-key',
      })).toThrow('Streaming TTS provider "plugin-test" does not expose runtime bootstrap config');
    } finally {
      restoreProvider();
    }
  });
});
