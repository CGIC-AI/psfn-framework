import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { EligibilityGate } from '../../system/capabilities/eligibility.js';
import {
  createStreamingSttConnector,
  getStreamingSttProviderMetadata,
  isStreamingSttProvider,
  isStreamingSttProviderConfigured,
  resolveStreamingSttRuntimeConfig,
  type StreamingSttConnector,
  type StreamingSttProvider,
} from '../../primitives/voice/connectors/stt/index.js';
import {
  createStreamingTtsConnector,
  getStreamingTtsProviderMetadata,
  isStreamingTtsProvider,
  isStreamingTtsProviderConfigured,
  resolveStreamingTtsRuntimeConfig,
  type StreamingTtsConnector,
  type StreamingTtsProvider,
} from '../../primitives/voice/connectors/tts/index.js';
import { createComponentLogger } from '../../shared/logger.js';
import {
  requirePluginActivationEligibility,
  wrapStreamingSttConnectorWithEligibility,
  wrapStreamingTtsConnectorWithEligibility,
} from './plugin-eligibility.js';

const log = createComponentLogger('VoiceProviderRuntime');

export type RuntimeVoiceSttProvider = StreamingSttProvider | 'disabled';
export type RuntimeVoiceTtsProvider = StreamingTtsProvider | 'disabled';

export interface RuntimeVoiceProviderGateOptions {
  allowEchoDefaults?: boolean;
  requireElevenLabsVoiceId?: boolean;
}

export interface RuntimeVoiceProviderGate {
  sttProvider: RuntimeVoiceSttProvider;
  ttsProvider: RuntimeVoiceTtsProvider;
  sttEnabled: boolean;
  ttsEnabled: boolean;
}

export interface RuntimeVoiceConnectorBinding<TProvider, TConnector> {
  provider: TProvider;
  connector: TConnector;
}

export interface RuntimeVoiceSttConnectorOptions extends RuntimeVoiceProviderGateOptions {
  provider?: RuntimeVoiceSttProvider;
  eligibilityGate?: EligibilityGate;
  /**
   * an52.5: server/composition-derived companion identity for per-account voice
   * surfaces (the Discord account binding). When set, activation and per-stream
   * eligibility resolve against this companion's own capability tier rather than
   * the gateway root; absent for single-account/global callers.
   */
  companionId?: string;
}

export interface RuntimeVoiceTtsConnectorOptions extends RuntimeVoiceProviderGateOptions {
  provider?: RuntimeVoiceTtsProvider;
  eligibilityGate?: EligibilityGate;
  /**
   * an52.5: server/composition-derived companion identity for per-account voice
   * surfaces (the Discord account binding). When set, activation and per-synthesis
   * eligibility resolve against this companion's own capability tier rather than
   * the gateway root; absent for single-account/global callers.
   */
  companionId?: string;
  fetchImpl?: typeof fetch;
}

function hasExplicitRuntimeProviderSelection(provider: unknown): provider is string {
  if (typeof provider !== 'string') return false;
  const normalized = provider.trim().toLowerCase();
  return normalized.length > 0 && normalized !== 'disabled';
}

function requireConfiguredRuntimeVoiceProvider<TProvider extends string>(
  configured: unknown,
  kind: 'STT' | 'TTS',
  fieldName: 'sttProvider' | 'ttsProvider',
  isSupportedProvider: (provider: string) => provider is TProvider,
): TProvider | 'disabled' {
  if (typeof configured !== 'string') {
    throw new Error(
      `Missing runtime voice ${kind} provider selection: set "${fieldName}" in settings.json to "disabled" or a registered ${kind} provider id`,
    );
  }

  const normalized = configured.trim().toLowerCase();
  if (!normalized) {
    throw new Error(`Invalid runtime voice ${kind} provider: provider id cannot be empty`);
  }
  if (normalized === 'disabled') {
    return 'disabled';
  }
  if (!isSupportedProvider(normalized)) {
    throw new Error(`Unsupported runtime voice ${kind} provider: ${configured}`);
  }

  return normalized;
}

export function resolveRuntimeVoiceSttProvider(config: SubstrateConfig): RuntimeVoiceSttProvider {
  return requireConfiguredRuntimeVoiceProvider(
    config.sttProvider,
    'STT',
    'sttProvider',
    isStreamingSttProvider,
  );
}

export function resolveRuntimeVoiceTtsProvider(config: SubstrateConfig): RuntimeVoiceTtsProvider {
  return requireConfiguredRuntimeVoiceProvider(
    config.ttsProvider,
    'TTS',
    'ttsProvider',
    isStreamingTtsProvider,
  );
}

export function resolveRuntimeVoiceProviderGate(
  config: SubstrateConfig,
  options: RuntimeVoiceProviderGateOptions = {},
): RuntimeVoiceProviderGate {
  const sttProvider = resolveRuntimeVoiceSttProvider(config);
  const ttsProvider = resolveRuntimeVoiceTtsProvider(config);
  const sttEnabled = sttProvider !== 'disabled' && isStreamingSttProviderConfigured(sttProvider, config);
  const ttsEnabled = ttsProvider !== 'disabled'
    && isStreamingTtsProviderConfigured(ttsProvider, config, options);

  return {
    sttProvider,
    ttsProvider,
    sttEnabled,
    ttsEnabled,
  };
}

export function createRuntimeVoiceSttConnector(
  config: SubstrateConfig,
  options: RuntimeVoiceSttConnectorOptions = {},
): RuntimeVoiceConnectorBinding<StreamingSttProvider, StreamingSttConnector> | null {
  const provider = options.provider ?? resolveRuntimeVoiceSttProvider(config);
  if (provider === 'disabled') {
    return null;
  }
  const explicitlySelectedProvider = hasExplicitRuntimeProviderSelection(config.sttProvider)
    ? resolveRuntimeVoiceSttProvider(config)
    : null;
  const shouldFailClosed = explicitlySelectedProvider === provider || options.provider === provider;
  if (!isStreamingSttProviderConfigured(provider, config) && !shouldFailClosed) {
    return null;
  }

  const providerMetadata = getStreamingSttProviderMetadata(provider);
  try {
    requirePluginActivationEligibility(
      options.eligibilityGate,
      'stt',
      provider,
      providerMetadata?.eligibility,
      options.companionId,
    );
  } catch (error) {
    if (shouldFailClosed) {
      throw error;
    }
    return null;
  }

  const connectorConfig = resolveStreamingSttRuntimeConfig(provider, config);
  return {
    provider,
    connector: wrapStreamingSttConnectorWithEligibility(
      createStreamingSttConnector(provider, connectorConfig),
      provider,
      options.eligibilityGate,
      providerMetadata?.eligibility,
      options.companionId,
    ),
  };
}

export function createRuntimeVoiceTtsConnector(
  config: SubstrateConfig,
  options: RuntimeVoiceTtsConnectorOptions = {},
): RuntimeVoiceConnectorBinding<StreamingTtsProvider, StreamingTtsConnector> | null {
  const provider = options.provider ?? resolveRuntimeVoiceTtsProvider(config);
  if (provider === 'disabled') {
    return null;
  }
  const explicitlySelectedProvider = hasExplicitRuntimeProviderSelection(config.ttsProvider)
    ? resolveRuntimeVoiceTtsProvider(config)
    : null;
  if (
    !isStreamingTtsProviderConfigured(provider, config, options)
    && explicitlySelectedProvider !== provider
    && options.provider !== provider
  ) {
    return null;
  }

  const providerMetadata = getStreamingTtsProviderMetadata(provider);
  const shouldFailClosed = explicitlySelectedProvider === provider || options.provider === provider;
  try {
    requirePluginActivationEligibility(
      options.eligibilityGate,
      'tts',
      provider,
      providerMetadata?.eligibility,
      options.companionId,
    );
  } catch (error) {
    if (shouldFailClosed) {
      throw error;
    }
    return null;
  }

  const connectorConfig = resolveStreamingTtsRuntimeConfig(provider, config);
  const resolvedConnectorConfig = options.fetchImpl
    && typeof connectorConfig === 'object'
    && connectorConfig !== null
    ? { ...connectorConfig, fetchImpl: options.fetchImpl }
    : connectorConfig;
  return {
    provider,
    connector: wrapStreamingTtsConnectorWithEligibility(
      createStreamingTtsConnector(provider, resolvedConnectorConfig),
      provider,
      options.eligibilityGate,
      providerMetadata?.eligibility,
      options.companionId,
    ),
  };
}

/** Where each provider keeps the voice, in the config of a gateway. */
const VOICE_SETTINGS: Readonly<Partial<Record<
  string, 'elevenLabsVoiceId' | 'echoTtsVoice' | 'speechServerVoice'
>>> = {
  elevenlabs: 'elevenLabsVoiceId',
  echo: 'echoTtsVoice',
  speech_server: 'speechServerVoice',
};

/**
 * The config of a connection that several companions share. Whoever answers there speaks with her own voice, but the
 * connection cannot be made without one. Where the companions share none, it gets the voice of one of them, which
 * nobody hears. Where nobody has one with the shared provider, speech is off there, and the gateway starts all the same.
 */
export function withVoiceForSharedConnection(
  shared: SubstrateConfig,
  companions: readonly (() => SubstrateConfig)[],
): SubstrateConfig {
  const provider = resolveRuntimeVoiceTtsProvider(shared);
  if (provider === 'disabled') return shared;
  const setting = VOICE_SETTINGS[provider];
  if (!setting || shared[setting]?.trim()) return shared;
  for (const configOf of companions) {
    let voice: string | undefined;
    try {
      voice = configOf()[setting]?.trim();
    } catch {
      // Her settings are broken, as the log has said by now.
    }
    if (voice) return { ...shared, [setting]: voice };
  }
  log.warn('Nobody has a voice with the shared TTS provider, so shared satellites are refused', { provider, setting });
  return { ...shared, ttsProvider: 'disabled' };
}

export function resolveRuntimeVoiceTtsProviderOrder(
  config: SubstrateConfig,
  preferredProvider?: StreamingTtsProvider,
  _options: RuntimeVoiceProviderGateOptions = {},
): StreamingTtsProvider[] {
  void _options;
  const resolvedPreferred = preferredProvider
    ?? (() => {
      const provider = resolveRuntimeVoiceTtsProvider(config);
      return provider === 'disabled' ? null : provider;
    })();
  return resolvedPreferred ? [resolvedPreferred] : [];
}
