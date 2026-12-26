import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import type { ResolvedCompanionFleetEntry } from '../../system/config/companions-config.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import {
  COMPANION_SETTINGS_OVERLAY_WHITELIST,
  resolveEffectiveRuntimeSettings,
} from '../../system/config/settings-overlay.js';
import { withSettings, type EditableSettings } from '../../system/settings.js';

const log = createComponentLogger('Gateway');

/**
 * The config of each companion of a gateway that serves several: what they
 * share, with what she has chosen in her settings.overlay.json. Her file is
 * read when the gateway starts, as her agent reads it at its own start.
 *
 * With a broken file nobody knows her choices. Asking for her config is then an
 * error, so that she never gets the voice of somebody else; the others go on.
 */
export function createGatewayCompanionConfigResolver(input: {
  /** What they share. A later change of it reaches every companion. */
  config: SubstrateConfig;
  /** The settings.json values this config was started with. */
  sharedSettings: EditableSettings;
  companions: readonly Pick<ResolvedCompanionFleetEntry, 'companionId' | 'companionDataDir'>[];
}): (companionId: string) => SubstrateConfig {
  const choices = new Map<string, Partial<SubstrateConfig> | null>();
  for (const { companionId, companionDataDir } of input.companions) {
    try {
      const settings: Record<string, unknown> = {
        ...resolveEffectiveRuntimeSettings(input.sharedSettings, companionDataDir),
      };
      // Also what she cleared: the merge may drop such a key, and the shared value would count again.
      const hers = COMPANION_SETTINGS_OVERLAY_WHITELIST
        .filter(key => key in settings || key in input.sharedSettings)
        .map(key => [key, settings[key]]);
      choices.set(companionId, withSettings({} as SubstrateConfig, Object.fromEntries(hers)));
    } catch (error) {
      // The log leaves out what an error says; the preflight tells it.
      log.error('This companion cannot hear, speak or use Discord here: her settings.overlay.json is broken. '
        + 'Run preflight-startup-owner-files to see what it refuses, then repair it and restart the gateway', {
        companionId, error: toErrorMessage(error),
      });
      choices.set(companionId, null);
    }
  }

  return (companionId) => {
    const own = choices.get(companionId);
    if (own === undefined) throw new Error('This gateway does not serve that companion');
    if (own === null) {
      throw new Error('The settings.overlay.json of this companion was broken when the gateway started');
    }
    return { ...input.config, ...own };
  };
}
