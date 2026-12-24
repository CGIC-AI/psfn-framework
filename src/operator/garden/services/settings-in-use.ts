import { isDeepStrictEqual } from 'node:util';
import { createComponentLogger } from '../../../shared/logger.js';
import {
  resolveActiveTimezone,
  validateActiveTimezone,
} from '../../../shared/time/active-timezone.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import {
  LIVE_SETTINGS_FIELDS,
  RESTART_REQUIRED_SETTINGS_FIELDS,
  type SettingsFileKey,
} from '../../../system/config/settings-contract.js';
import {
  applySettings,
  getRuntimeSettingsSnapshot,
  type EditableSettings,
} from '../../../system/settings.js';

type SettingsFileValues = Partial<Record<SettingsFileKey, unknown>>;

const log = createComponentLogger('SettingsInUse');

/**
 * The settings this companion uses, next to the ones that are saved (bead psfn-framework-7e2ms).
 * Every process loads settings.json when it starts. After that only the companion can take a saved
 * value, through its settings hook, and only for the keys in LIVE_SETTINGS_FIELDS. The Garden's own
 * config follows the file, so it cannot tell. What the gateway and the other companions of a fleet
 * loaded is not known here.
 */
export class SettingsInUse {
  private readonly startupConfig: SubstrateConfig;

  constructor(
    private readonly config: SubstrateConfig,
    private settings: EditableSettings,
  ) {
    this.startupConfig = {
      ...config,
      // A process without this setting asks the clock, and the clock follows a save at once.
      activeTimezone: config.activeTimezone ?? resolveActiveTimezone(),
    };
  }

  /** The config the companion runs on, as far as settings.json decides it. */
  current(): SubstrateConfig {
    return this.resolve(this.settings);
  }

  /** The config a process would start with. Throws when it would refuse these settings. */
  resolve(settings: EditableSettings): SubstrateConfig {
    // applySettings would move the clock of this whole process, so the timezone is only checked.
    const { activeTimezone, ...rest } = settings;
    const config = { ...this.startupConfig };
    const timezone = activeTimezone?.trim();
    if (timezone) {
      validateActiveTimezone(timezone);
      config.activeTimezone = timezone;
    }
    applySettings(config, rest);
    return config;
  }

  /** After a save, hands the running companion the values it can take. `before` was saved until then. */
  applyLive(saved: EditableSettings, before: EditableSettings): void {
    const applyLiveSettings = this.config.runtimeHooks?.applyLiveSettings;
    if (!applyLiveSettings) return;
    const values: SettingsFileValues = saved;
    const live = Object.fromEntries(LIVE_SETTINGS_FIELDS
      .filter(key => values[key] !== undefined)
      .map(key => [key, values[key]]));
    // The companion promotes tools by itself, and in a fleet the file holds the list of the one that
    // did so last. It keeps its own list, unless this save changed the saved one.
    if (isDeepStrictEqual(saved.promotedExtendedTools, before.promotedExtendedTools)) {
      delete live.promotedExtendedTools;
    }
    try {
      applyLiveSettings(live);
    } catch (error) {
      // Not recorded as in use, so the Garden asks for a restart.
      log.warn('The running companion could not take the saved settings', { error: toErrorMessage(error) });
      return;
    }
    this.settings = { ...this.settings, ...live };
  }

  /** Keys whose saved value this companion does not use yet. */
  findUnused(saved: EditableSettings): SettingsFileKey[] {
    // The companion promotes tools by itself, so another list in the file does not mean it is behind.
    return this.findChanged(this.settings, saved).filter(key => key !== 'promotedExtendedTools');
  }

  /** Keys that mean something else after a start with `next` than after one with `previous`. */
  findChanged(previous: EditableSettings, next: EditableSettings): SettingsFileKey[] {
    const before = getRuntimeSettingsSnapshot(this.resolve(previous));
    const after = getRuntimeSettingsSnapshot(this.resolve(next));
    // Gone from the file, and the seed has none: what a start falls back to is not known here.
    const wasRemoved = (key: SettingsFileKey, from: SettingsFileValues, to: SettingsFileValues) => (
      from[key] !== undefined && to[key] === undefined
    );
    return [...LIVE_SETTINGS_FIELDS, ...RESTART_REQUIRED_SETTINGS_FIELDS].filter(key => (
      !isDeepStrictEqual(before[key], after[key]) || wasRemoved(key, previous, next)
    ));
  }
}
