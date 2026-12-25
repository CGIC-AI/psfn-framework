import { createDeepgramStreamingSttConnector, type DeepgramStreamingSttConfig } from './deepgram-stream.js';
import {
  createElevenLabsStreamingSttConnector,
  type ElevenLabsStreamingSttConfig,
} from './elevenlabs-stream.js';
import { createPipecatSttConnector } from './pipecat-stream.js';
import {
  createSpeechServerSttConnector,
  isSpeechServerConfigured,
  resolveSpeechServerConfig,
  type SpeechServerConfig,
} from '../speech-server.js';
import type { EligibilityRequirements } from '../../../../system/capabilities/eligibility.js';
import {
  registerStreamingSttProviderId,
  type StreamingSttProvider,
} from '../../../../shared/contracts/voice-provider-registry.js';
import type { StreamingSttConnector } from './types.js';

export * from './types.js';
export * from './deepgram-stream.js';
export {
  isStreamingSttProvider,
  type StreamingSttProvider,
} from '../../../../shared/contracts/voice-provider-registry.js';

export interface StreamingSttConfigByProvider {
  deepgram: DeepgramStreamingSttConfig;
  elevenlabs: ElevenLabsStreamingSttConfig;
  pipecat: SpeechServerConfig;
  speech_server: SpeechServerConfig;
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
export interface StreamingSttProviderRuntimeConfig {
  [key: string]: unknown;
  deepgramApiKey?: string;
  deepgramModel?: string;
  deepgramSttEndpoint?: string;
  elevenLabsApiKey?: string;
  elevenLabsSttModelId?: string;
  elevenLabsEndpointBase?: string;
  speechServerUrl?: string;
  speechServerApiKey?: string;
  speechServerSttModel?: string;
}

export interface StreamingSttProviderMetadata {
  isConfigured(config: StreamingSttProviderRuntimeConfig): boolean;
  eligibility?: EligibilityRequirements;
}

export interface StreamingSttProviderRegistration<TConfig = unknown> {
  createConnector: (config: TConfig) => StreamingSttConnector;
  metadata: StreamingSttProviderMetadata;
  resolveRuntimeConfig?: (config: StreamingSttProviderRuntimeConfig) => TConfig;
}

type AnyStreamingSttProviderRegistration = StreamingSttProviderRegistration<any>;

function resolveDeepgramApiKey(config: StreamingSttProviderRuntimeConfig): string | undefined {
  const apiKey = typeof config.deepgramApiKey === 'string' ? config.deepgramApiKey.trim() : '';
  return apiKey || undefined;
}

const providerRegistrations = new Map<string, AnyStreamingSttProviderRegistration>([
  ['deepgram', {
    createConnector: createDeepgramStreamingSttConnector,
    metadata: {
      isConfigured: (config) => Boolean(resolveDeepgramApiKey(config)),
      eligibility: { requiredTokens: ['external.web'] },
    },
    resolveRuntimeConfig: (config) => {
      const apiKey = resolveDeepgramApiKey(config) ?? '';
      if (!apiKey) {
        throw new Error('Deepgram STT provider selected but DEEPGRAM_API_KEY is not configured');
      }

      const model = typeof config.deepgramModel === 'string'
        ? config.deepgramModel.trim()
        : '';
      if (!model) {
        throw new Error('Deepgram STT provider selected but deepgramModel is not configured in settings.json');
      }
      const endpoint = typeof config.deepgramSttEndpoint === 'string'
        ? config.deepgramSttEndpoint.trim()
        : '';
      if (!endpoint) {
        throw new Error('Deepgram STT provider selected but deepgramSttEndpoint is not configured in settings.json');
      }

      return {
        apiKey,
        model,
        endpoint,
      };
    },
  }],
  ['elevenlabs', {
    createConnector: createElevenLabsStreamingSttConnector,
    metadata: {
      isConfigured: (config) => Boolean(config.elevenLabsApiKey?.trim()),
      eligibility: { requiredTokens: ['external.web'] },
    },
    resolveRuntimeConfig: (config) => {
      const apiKey = config.elevenLabsApiKey?.trim();
      if (!apiKey) {
        throw new Error('ElevenLabs STT provider selected but ELEVENLABS_API_KEY is not configured');
      }
      const model = config.elevenLabsSttModelId?.trim();
      if (!model) {
        throw new Error('ElevenLabs STT provider selected but elevenLabsSttModelId is not configured in settings.json');
      }
      const endpointBase = config.elevenLabsEndpointBase?.trim();
      if (!endpointBase) {
        throw new Error('ElevenLabs STT provider selected but elevenLabsEndpointBase is not configured in settings.json');
      }
      return { apiKey, model, endpointBase };
    },
  }],
  ['pipecat', {
    createConnector: createPipecatSttConnector,
    metadata: {
      isConfigured: isSpeechServerConfigured,
      eligibility: { requiredTokens: ['external.web'] },
    },
    resolveRuntimeConfig: (config) => resolveSpeechServerConfig(config, 'speechServerSttModel'),
  }],
  ['speech_server', {
    createConnector: createSpeechServerSttConnector,
    metadata: {
      isConfigured: isSpeechServerConfigured,
      eligibility: { requiredTokens: ['external.web'] },
    },
    resolveRuntimeConfig: (config) => resolveSpeechServerConfig(config, 'speechServerSttModel'),
  }],
]);

function normalizeProviderId(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  if (!normalized) {
    throw new Error('Streaming STT provider id must be a non-empty string');
  }
  if (normalized === 'disabled') {
    throw new Error('Streaming STT provider id "disabled" is reserved');
  }
  return normalized;
}

export function listStreamingSttProviders(): StreamingSttProvider[] {
  return [...providerRegistrations.keys()] as StreamingSttProvider[];
}

export function registerStreamingSttProvider<TProvider extends StreamingSttProvider>(
  provider: TProvider,
  registration: StreamingSttProviderRegistration<StreamingSttConfigByProvider[TProvider]>,
): () => void {
  const providerId = normalizeProviderId(provider);
  const previousRegistration = providerRegistrations.get(providerId);
  const unregisterId = registerStreamingSttProviderId(providerId);
  providerRegistrations.set(providerId, registration as AnyStreamingSttProviderRegistration);

  return () => {
    if (previousRegistration) {
      providerRegistrations.set(providerId, previousRegistration);
      return;
    }
    providerRegistrations.delete(providerId);
    unregisterId();
  };
}

export function getStreamingSttProviderMetadata(
  provider: StreamingSttProvider,
): StreamingSttProviderMetadata | null {
  return providerRegistrations.get(normalizeProviderId(provider))?.metadata ?? null;
}

export function isStreamingSttProviderConfigured(
  provider: StreamingSttProvider,
  config: StreamingSttProviderRuntimeConfig,
): boolean {
  const metadata = getStreamingSttProviderMetadata(provider);
  return metadata?.isConfigured(config) ?? false;
}

export function getStreamingSttProviderEligibility(
  provider: StreamingSttProvider,
): EligibilityRequirements | null {
  return getStreamingSttProviderMetadata(provider)?.eligibility ?? null;
}

export function createStreamingSttConnector<TProvider extends StreamingSttProvider>(
  provider: TProvider,
  config: StreamingSttConfigByProvider[TProvider],
): StreamingSttConnector {
  const registration = providerRegistrations.get(normalizeProviderId(provider));
  if (registration) {
    return registration.createConnector(config);
  }

  throw new Error(`Unsupported streaming STT provider: ${provider}`);
}

export function resolveStreamingSttRuntimeConfig<TProvider extends StreamingSttProvider>(
  provider: TProvider,
  config: StreamingSttProviderRuntimeConfig,
): StreamingSttConfigByProvider[TProvider] {
  const registration = providerRegistrations.get(normalizeProviderId(provider));
  if (!registration) {
    throw new Error(`Unsupported streaming STT provider: ${provider}`);
  }
  if (!registration.resolveRuntimeConfig) {
    throw new Error(`Streaming STT provider "${provider}" does not expose runtime bootstrap config`);
  }

  return registration.resolveRuntimeConfig(config);
}
