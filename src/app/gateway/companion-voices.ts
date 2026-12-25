import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import { loadSettings, applySettings, splitSettingsByDomain, type EditableSettings } from '../../system/settings.js';
import { SETTINGS_FILE_NAME } from '../../system/settings/contracts.js';
import type { ResolvedCompanionFleetEntry } from '../../system/config/companions-config.js';
import type { CompanionVoices, SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { applyMissingRuntimeSettingsDefaults } from '../../system/config/settings-owner-backfill.js';
import {
  COMPANION_VOICE_SETTINGS_OVERLAY_KEYS,
  resolveEffectiveRuntimeSettings,
} from '../../system/config/settings-overlay.js';

const log = createComponentLogger('Gateway');

/**
 * The voice of each companion: her own from settings.overlay.json, or the
 * shared one. Read from the files, because the gateway's own config already
 * carries what the companion it is rooted at has set for herself. With a broken
 * file nobody knows her voice: she has none, not even the shared one, and the
 * others speak.
 */
export function loadGatewayCompanionVoices(input: {
  config: SubstrateConfig;
  companions: readonly Pick<ResolvedCompanionFleetEntry, 'companionId' | 'companionDataDir'>[];
  systemDataDir: string;
  env: NodeJS.ProcessEnv;
}): ReadonlyMap<string, CompanionVoices> {
  const loadOptions = input.env.CONFIG_DIR ? { seedDir: input.env.CONFIG_DIR } : {};
  const shared = splitSettingsByDomain(applyMissingRuntimeSettingsDefaults(
    loadSettings(input.systemDataDir, loadOptions),
    { ...loadOptions, sourceLabel: SETTINGS_FILE_NAME },
  )).runtime;
  return new Map(input.companions.map(({ companionId, companionDataDir }): [string, CompanionVoices] => {
    let settings: EditableSettings;
    try {
      settings = resolveEffectiveRuntimeSettings(shared, companionDataDir);
    } catch (error) {
      // The log leaves out what an error says; the preflight tells it.
      log.error('This companion has no voice on this gateway: her settings.overlay.json is broken. '
        + 'Run preflight-startup-owner-files to see what it refuses, then repair it and restart the gateway', {
        companionId, error: toErrorMessage(error),
      });
      return [companionId, { elevenLabsVoiceId: undefined, echoTtsVoice: undefined, speechServerVoice: undefined }];
    }
    const own: SubstrateConfig = {
      ...input.config,
      elevenLabsVoiceId: input.env.ELEVENLABS_VOICE_ID,
      echoTtsVoice: undefined,
      speechServerVoice: undefined,
    };
    applySettings(own, Object.fromEntries(
      COMPANION_VOICE_SETTINGS_OVERLAY_KEYS.filter(key => Object.hasOwn(settings, key)).map(key => [key, settings[key]]),
    ));
    return [companionId, {
      elevenLabsVoiceId: own.elevenLabsVoiceId,
      echoTtsVoice: own.echoTtsVoice,
      speechServerVoice: own.speechServerVoice,
    }];
  }));
}
