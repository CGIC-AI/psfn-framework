import { createElevenLabsStreamingTtsConnector, type ElevenLabsStreamingTtsConfig } from './elevenlabs-stream.js';
import { createEchoStreamingTtsConnector } from './echo-stream.js';
import {
  createSpeechServerTtsConnector,
  isSpeechServerConfigured,
  requireSpeechServerSetting,
  resolveSpeechServerConfig,
  type SpeechServerTtsConfig,
} from '../speech-server.js';
import type { EligibilityRequirements } from '../../../../system/capabilities/eligibility.js';
import {
  registerStreamingTtsProviderId,
  type StreamingTtsProvider,
} from '../../../../shared/contracts/voice-provider-registry.js';
import type { StreamingTtsConnector } from './types.js';

export * from './types.js';
export * from './elevenlabs-stream.js';
export * from './echo-stream.js';
export {
  isStreamingTtsProvider,
  type StreamingTtsProvider,
} from '../../../../shared/contracts/voice-provider-registry.js';

export interface EchoTtsProviderSettings {
  url: string;
  voice: string;
  preset?: string;
  model?: string;
}

export interface StreamingTtsConfigByProvider {
  elevenlabs: ElevenLabsStreamingTtsConfig;
  echo: EchoTtsProviderSettings;
  speech_server: SpeechServerTtsConfig;
  [provider: string]: unknown;
}

/**
 * Provider runtime config as the *shared* connector index sees it
 * (psfn-framework-mp1pf).
 *
 * Every credential here is already resolved: `hydrateSecretBearingConfig` on
 * the gateway side asks the credential vault (or the process environment) and
 * writes the plain value onto the substrate config before any connector is
 * built. This index therefore holds no vault reference and performs no
 * credential lookup of its own, which is what keeps the secret-bearing
 * `boundary/custody/credential-vault` module out of the agent process's import
 * closure. An unresolved credential reads as "not configured" — fail closed.
 */
export interface StreamingTtsProviderRuntimeConfig {
  [key: string]: unknown;
  elevenLabsApiKey?: string;
  elevenLabsVoiceId?: string;
  elevenLabsModelId?: string;
  elevenLabsEndpointBase?: string;
  echoTtsUrl?: string;
  echoTtsVoice?: string;
  echoTtsPreset?: string;
  echoTtsModel?: string;
  speechServerUrl?: string;
  speechServerApiKey?: string;
  speechServerTtsModel?: string;
  speechServerVoice?: string;
}

export interface StreamingTtsProviderMetadataOptions {
  allowEchoDefaults?: boolean;
  requireElevenLabsVoiceId?: boolean;
}

export interface StreamingTtsProviderMetadata {
  isConfigured(
    config: StreamingTtsProviderRuntimeConfig,
    options?: StreamingTtsProviderMetadataOptions,
  ): boolean;
  eligibility?: EligibilityRequirements;
}

export interface StreamingTtsProviderRegistration<TConfig = unknown> {
  createConnector: (config: TConfig) => StreamingTtsConnector;
  metadata: StreamingTtsProviderMetadata;
  resolveRuntimeConfig?: (config: StreamingTtsProviderRuntimeConfig) => TConfig;
}

type AnyStreamingTtsProviderRegistration = StreamingTtsProviderRegistration<any>;

function resolveElevenLabsApiKey(config: StreamingTtsProviderRuntimeConfig): string | undefined {
  const apiKey = typeof config.elevenLabsApiKey === 'string' ? config.elevenLabsApiKey.trim() : '';
  return apiKey || undefined;
}

const providerRegistrations = new Map<string, AnyStreamingTtsProviderRegistration>([
  ['elevenlabs', {
    createConnector: createElevenLabsStreamingTtsConnector,
    metadata: {
      isConfigured: (config, options) => (
        options?.requireElevenLabsVoiceId === true
          ? Boolean(resolveElevenLabsApiKey(config) && config.elevenLabsVoiceId)
          : Boolean(resolveElevenLabsApiKey(config))
      ),
      eligibility: { requiredTokens: ['external.web'] },
    },
    resolveRuntimeConfig: (config) => {
      const apiKey = resolveElevenLabsApiKey(config) ?? '';
      const voiceId = typeof config.elevenLabsVoiceId === 'string'
        ? config.elevenLabsVoiceId.trim()
        : '';
      if (!apiKey || !voiceId) {
        throw new Error(
          'ElevenLabs TTS provider selected but ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are not configured',
        );
      }

      const modelId = typeof config.elevenLabsModelId === 'string'
        ? config.elevenLabsModelId.trim()
        : '';
      if (!modelId) {
        throw new Error('ElevenLabs TTS provider selected but elevenLabsModelId is not configured in settings.json');
      }
      const endpointBase = typeof config.elevenLabsEndpointBase === 'string'
        ? config.elevenLabsEndpointBase.trim()
        : '';
      if (!endpointBase) {
        throw new Error('ElevenLabs TTS provider selected but elevenLabsEndpointBase is not configured in settings.json');
      }

      return {
        apiKey,
        voiceId,
        modelId,
        endpointBase,
      };
    },
  }],
  ['echo', {
    createConnector: (config: EchoTtsProviderSettings) => createEchoStreamingTtsConnector({
      baseUrl: toEchoBaseUrl(config.url),
      voice: config.voice,
      preset: config.preset,
      model: config.model,
    }),
    metadata: {
      isConfigured: (config, options) => (
        options?.allowEchoDefaults === true
          || Boolean(config.echoTtsUrl && config.echoTtsVoice)
      ),
      eligibility: { requiredTokens: ['external.web'] },
    },
    resolveRuntimeConfig: (config) => {
      const url = typeof config.echoTtsUrl === 'string'
        ? config.echoTtsUrl.trim()
        : '';
      const voice = typeof config.echoTtsVoice === 'string'
        ? config.echoTtsVoice.trim()
        : '';
      if (!url || !voice) {
        throw new Error('Echo TTS provider selected but ECHO_TTS_URL and ECHO_TTS_VOICE are not configured');
      }

      const preset = typeof config.echoTtsPreset === 'string'
        ? config.echoTtsPreset.trim()
        : '';
      const model = typeof config.echoTtsModel === 'string'
        ? config.echoTtsModel.trim()
        : '';

      return {
        url,
        voice,
        ...(preset ? { preset } : {}),
        ...(model ? { model } : {}),
      };
    },
  }],
  ['speech_server', {
    createConnector: createSpeechServerTtsConnector,
    metadata: {
      isConfigured: config => isSpeechServerConfigured(config),
      eligibility: { requiredTokens: ['external.web'] },
    },
    resolveRuntimeConfig: (config) => ({
      ...resolveSpeechServerConfig(config, 'speechServerTtsModel'),
      voice: requireSpeechServerSetting(config, 'speechServerVoice'),
    }),
  }],
]);

function toEchoBaseUrl(url: string): string {
  const trimmed = url.replace(/\/+$/, '');
  const echoSpeechPath = '/v1/audio/speech';
  if (trimmed.endsWith(echoSpeechPath)) {
    return trimmed.slice(0, -echoSpeechPath.length);
  }
  return trimmed;
}

function normalizeProviderId(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  if (!normalized) {
    throw new Error('Streaming TTS provider id must be a non-empty string');
  }
  if (normalized === 'disabled') {
    throw new Error('Streaming TTS provider id "disabled" is reserved');
  }
  return normalized;
}

export function listStreamingTtsProviders(): StreamingTtsProvider[] {
  return [...providerRegistrations.keys()] as StreamingTtsProvider[];
}

export function registerStreamingTtsProvider<TProvider extends StreamingTtsProvider>(
  provider: TProvider,
  registration: StreamingTtsProviderRegistration<StreamingTtsConfigByProvider[TProvider]>,
): () => void {
  const providerId = normalizeProviderId(provider);
  const previousRegistration = providerRegistrations.get(providerId);
  const unregisterId = registerStreamingTtsProviderId(providerId);
  providerRegistrations.set(providerId, registration as AnyStreamingTtsProviderRegistration);

  return () => {
    if (previousRegistration) {
      providerRegistrations.set(providerId, previousRegistration);
      return;
    }
    providerRegistrations.delete(providerId);
    unregisterId();
  };
}

export function registerStreamingTtsConnectorFactory<TProvider extends StreamingTtsProvider>(
  provider: TProvider,
  factory: StreamingTtsProviderRegistration<StreamingTtsConfigByProvider[TProvider]>['createConnector'],
): () => void {
  const providerId = normalizeProviderId(provider);
  const previousRegistration = providerRegistrations.get(providerId);

  return registerStreamingTtsProvider(provider, {
    createConnector: factory,
    metadata: previousRegistration?.metadata ?? {
      isConfigured: () => false,
    },
    resolveRuntimeConfig: previousRegistration?.resolveRuntimeConfig,
  });
}

export function getStreamingTtsProviderMetadata(
  provider: StreamingTtsProvider,
): StreamingTtsProviderMetadata | null {
  return providerRegistrations.get(normalizeProviderId(provider))?.metadata ?? null;
}

export function getStreamingTtsProviderEligibility(
  provider: StreamingTtsProvider,
): EligibilityRequirements | null {
  return getStreamingTtsProviderMetadata(provider)?.eligibility ?? null;
}

export function isStreamingTtsProviderConfigured(
  provider: StreamingTtsProvider,
  config: StreamingTtsProviderRuntimeConfig,
  options?: StreamingTtsProviderMetadataOptions,
): boolean {
  const metadata = getStreamingTtsProviderMetadata(provider);
  return metadata?.isConfigured(config, options) ?? false;
}

export function createStreamingTtsConnector<TProvider extends StreamingTtsProvider>(
  provider: TProvider,
  config: StreamingTtsConfigByProvider[TProvider],
): StreamingTtsConnector {
  const registration = providerRegistrations.get(normalizeProviderId(provider));
  if (registration) {
    return registration.createConnector(config);
  }

  throw new Error(`Unsupported streaming TTS provider: ${provider}`);
}

export function resolveStreamingTtsRuntimeConfig<TProvider extends StreamingTtsProvider>(
  provider: TProvider,
  config: StreamingTtsProviderRuntimeConfig,
): StreamingTtsConfigByProvider[TProvider] {
  const registration = providerRegistrations.get(normalizeProviderId(provider));
  if (!registration) {
    throw new Error(`Unsupported streaming TTS provider: ${provider}`);
  }
  if (!registration.resolveRuntimeConfig) {
    throw new Error(`Streaming TTS provider "${provider}" does not expose runtime bootstrap config`);
  }

  return registration.resolveRuntimeConfig(config);
}
