import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeJsonAtomic } from '../../shared/utils/fs.js';
import { isRecord } from '../../shared/utils/types.js';
import {
  normalizeEditableSettings,
  type EditableSettings,
  type RuntimeSettingKey,
} from '../settings.js';

/**
 * Per-companion settings overlay (bead dnll.1).
 *
 * The single-release fleet topology roots every owner file — settings.json
 * included — at the shared `systemDataDir`, so every semantically per-companion
 * setting is cluster-global by accident (one clock, one voice target, one
 * emo_sim session for all companions). This module gives each companion an
 * OPTIONAL `settings.overlay.json` inside its own `companionDataDir`, deep-merged
 * over the global settings.json for an EXPLICIT whitelist of keys only.
 *
 * Contract:
 * - Absent overlay ⇒ byte-identical behavior to today (returns the base
 *   settings object untouched).
 * - Present overlay ⇒ every top-level key must be on the whitelist. A
 *   non-whitelisted key fails startup closed; it is never silently merged.
 * - Whitelisted keys are deep-merged over the base runtime settings and the
 *   merged result is re-validated through the existing settings normalizer.
 *
 * This is the general mechanism the dnll siblings build on; it deliberately does
 * NOT relocate whole owner files (capability-tier.json / scheduler.json are
 * dnll.2 / dnll.3) and does NOT own workspace isolation (c337).
 */

export const COMPANION_SETTINGS_OVERLAY_FILE_NAME = 'settings.overlay.json';

export const COMPANION_IMAGE_SETTINGS_OVERLAY_KEYS = [
  'imageProvider',
  'imageFalCreateModel',
  'imageFalEditModel',
  'imageSelfieEditModel',
] as const satisfies readonly RuntimeSettingKey[];

export const COMPANION_MODEL_SELECTION_SETTINGS_OVERLAY_KEYS = [
  ...COMPANION_IMAGE_SETTINGS_OVERLAY_KEYS,
  'modelPurposeSelection',
  'moaReferenceModels',
  'moaAggregatorModel',
] as const satisfies readonly RuntimeSettingKey[];

/** The voice a companion speaks with, one setting per TTS provider that has one. */
export const COMPANION_VOICE_SETTINGS_OVERLAY_KEYS = [
  'voiceId',
  'echoTtsVoice',
  'speechServerVoice',
] as const satisfies readonly RuntimeSettingKey[];

/**
 * The only settings.json keys a per-companion overlay may set:
 * activeTimezone (seam 3), voice* (seam 6), observerEvalSidecar and
 * emosimProactivity (seam 1),
 * emotionScoping (seam 9), plus uiThemeId and discordTrigger* per the bead.
 *
 * Every entry is a runtime-owned key (see RUNTIME_SETTINGS_KEYS); no scheduler
 * or capability-tier key is overlay-eligible, and the models.json-owned keys
 * (modelCatalog/modelRegistry/modelRoster/...) stay global — model SELECTION is
 * per-companion via the runtime-owned `modelPurposeSelection` key (23pp) while
 * the catalog and provider credentials remain gateway-global. Keep this the
 * single source of truth — the settings contract derives its per-key scope
 * from it.
 */
export const COMPANION_SETTINGS_OVERLAY_WHITELIST = [
  'activeTimezone',
  'observerEvalSidecar',
  'emosimProactivity',
  'emotionScoping',
  'narrativeEmotionAppraisal',
  'cogSecPersonaConformance',
  // Per-lane reasoning baseline is companion character config (psfn-framework-xzt46).
  'reasoningEffort',
  'uiThemeId',
  // voice* — target guild/user/channel, cue text, and TTS/STT identity
  'voiceEnabled',
  'ttsProvider',
  'voiceTargetGuildId',
  'voiceTargetUserId',
  'voiceReadyCueText',
  'echoTtsUrl',
  'echoTtsPreset',
  'sttProvider',
  'deepgramModel',
  'deepgramSttEndpoint',
  'deepgramListenEndpoint',
  'elevenLabsModelId',
  'elevenLabsSttModelId',
  'elevenLabsEndpointBase',
  // The speech server's URL and models stay global with its one key; each
  // companion only picks a voice.
  ...COMPANION_VOICE_SETTINGS_OVERLAY_KEYS,
  // Model selection (catalog and credentials remain gateway-global).
  // LLM/vision lane selection (23pp) is a purpose → models.json slot key.
  // The models.json catalog/registry and all provider keys stay gateway-global;
  // only WHICH catalog model leads each lane is companion character config.
  // MoA deliberation model choices follow the same rule; moaEnabled/limits
  // remain global.
  ...COMPANION_MODEL_SELECTION_SETTINGS_OVERLAY_KEYS,
  // discordTrigger*
  'discordTriggerWords',
  'discordTriggerReactions',
  'discordTriggerListenWindowMs',
] as const satisfies readonly RuntimeSettingKey[];

export type CompanionSettingsOverlayKey = typeof COMPANION_SETTINGS_OVERLAY_WHITELIST[number];

export const COMPANION_SETTINGS_OVERLAY_KEY_SET: ReadonlySet<string> = new Set(
  COMPANION_SETTINGS_OVERLAY_WHITELIST,
);

/** Fail-closed check used by the settings contract to tag per-key scope. */
export function isCompanionSettingsOverlayKey(key: string): key is CompanionSettingsOverlayKey {
  return COMPANION_SETTINGS_OVERLAY_KEY_SET.has(key);
}

function isEnoent(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function validateCompanionSettingsOverlay(
  overlay: unknown,
  path: string,
): EditableSettings {
  if (!isRecord(overlay)) {
    throw new Error(
      `Companion settings overlay at ${path} must be a JSON object of whitelisted settings keys.`,
    );
  }

  const offendingKeys = Object.keys(overlay).filter(
    (key) => !COMPANION_SETTINGS_OVERLAY_KEY_SET.has(key),
  );
  if (offendingKeys.length > 0) {
    throw new Error(
      `Companion settings overlay at ${path} contains non-whitelisted keys: `
      + `${offendingKeys.join(', ')}. Per-companion overlays may only set `
      + `${COMPANION_SETTINGS_OVERLAY_WHITELIST.join(', ')}.`,
    );
  }

  return overlay as EditableSettings;
}

/**
 * Deep-merge two plain records. Nested plain objects merge recursively; arrays
 * and scalars from the overlay replace the base wholesale (a per-companion list
 * override is a replacement, not an append). Overlay values are structurally
 * cloned so the merged result never aliases the parsed overlay.
 */
function deepMergeRecords(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, overlayValue] of Object.entries(overlay)) {
    const baseValue = merged[key];
    if (isRecord(baseValue) && isRecord(overlayValue)) {
      merged[key] = deepMergeRecords(baseValue, overlayValue);
    } else {
      merged[key] = structuredClone(overlayValue);
    }
  }
  return merged;
}

/**
 * Merge a partial Garden mutation into the persisted companion overlay.
 * Object-valued settings merge recursively so changing one model-purpose lane
 * does not discard the companion's other lane choices. Arrays and scalar/null
 * values replace the prior value, allowing an operator to clear a selection.
 */
export function mergeCompanionSettingsOverlayPatch(
  currentOverlay: EditableSettings,
  patch: EditableSettings,
): EditableSettings {
  return deepMergeRecords(
    currentOverlay as Record<string, unknown>,
    patch as Record<string, unknown>,
  ) as EditableSettings;
}

/**
 * Takes a companion's pinned values out of what its Garden is about to save for all companions.
 * The Garden shows the effective settings and sends a nested one back whole. A pinned part that
 * comes back as it was shown keeps its shared value; one that was changed is meant for the file.
 */
export function keepPinnedValuesOutOfSharedSettings(
  patch: EditableSettings,
  { overlay, effective, shared }: Record<'overlay' | 'effective' | 'shared', EditableSettings>,
): EditableSettings {
  const result: Record<string, unknown> = { ...patch };
  for (const [key, pinned] of Object.entries(overlay)) {
    if (!isRecord(pinned) || !isRecord(result[key])) continue;
    result[key] = restoreSharedValues(result[key], {
      pinned,
      shown: recordOf(effective, key),
      shared: recordOf(shared, key),
    });
  }
  return result as EditableSettings;
}

function recordOf(parent: object, key: string): Record<string, unknown> {
  const value = (parent as Record<string, unknown>)[key];
  return isRecord(value) ? value : {};
}

function restoreSharedValues(
  submitted: Record<string, unknown>,
  { pinned, shown, shared }: Record<'pinned' | 'shown' | 'shared', Record<string, unknown>>,
): Record<string, unknown> {
  const result = { ...submitted };
  for (const [key, pin] of Object.entries(pinned)) {
    if (!Object.hasOwn(submitted, key)) continue;
    const value = submitted[key];
    if (isDeepStrictEqual(value, shown[key])) {
      if (Object.hasOwn(shared, key)) result[key] = shared[key];
      else delete result[key];
    } else if (isRecord(value) && isRecord(pin)) {
      result[key] = restoreSharedValues(value, {
        pinned: pin,
        shown: recordOf(shown, key),
        shared: recordOf(shared, key),
      });
    }
  }
  return result;
}

/**
 * Load and validate a companion's `settings.overlay.json`.
 *
 * Returns `undefined` when the file is absent (the byte-identical path).
 * Throws fail-closed when the file exists but is malformed JSON, is not a JSON
 * object, or contains any key outside {@link COMPANION_SETTINGS_OVERLAY_WHITELIST}.
 */
export function loadCompanionSettingsOverlay(
  companionDataDir: string,
): EditableSettings | undefined {
  const path = join(companionDataDir, COMPANION_SETTINGS_OVERLAY_FILE_NAME);

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    if (isEnoent(error)) {
      return undefined;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Invalid companion settings overlay at ${path}. Repair it in place; `
      + `The runtime will not fall back to global settings for a malformed overlay. Cause: ${reason}`,
    );
  }

  return validateCompanionSettingsOverlay(parsed, path);
}

/**
 * Validate and atomically persist one companion's settings overlay.
 *
 * Garden mutations use this writer instead of writing per-companion fields
 * into the fleet-global settings.json owner.
 */
export function saveCompanionSettingsOverlay(
  companionDataDir: string,
  overlay: EditableSettings,
  baseRuntimeSettings: EditableSettings,
): EditableSettings {
  const path = join(companionDataDir, COMPANION_SETTINGS_OVERLAY_FILE_NAME);
  const validated = validateCompanionSettingsOverlay(overlay, path);
  // Overlay objects may intentionally contain partial nested settings. Their
  // semantic validation therefore happens after merging with the global base,
  // matching startup hydration.
  mergeCompanionSettingsOverlay(baseRuntimeSettings, validated);
  writeJsonAtomic(path, validated);
  return validated;
}

/**
 * Deep-merge a validated overlay over the base runtime settings and re-validate
 * the result through the existing normalizer. The overlay is assumed to already
 * be whitelist-validated by {@link loadCompanionSettingsOverlay}.
 */
export function mergeCompanionSettingsOverlay(
  baseRuntimeSettings: EditableSettings,
  overlay: EditableSettings,
): EditableSettings {
  const merged = deepMergeRecords(
    baseRuntimeSettings as Record<string, unknown>,
    overlay as Record<string, unknown>,
  ) as EditableSettings;
  return normalizeEditableSettings(merged);
}

/**
 * Resolve the effective runtime settings for a companion: the global runtime
 * settings with any per-companion overlay deep-merged on top. When no overlay
 * file is present the base object is returned unchanged (byte-identical path).
 *
 * This is the single entry point the startup config-hydration paths call before
 * `applySettings`.
 */
export function resolveEffectiveRuntimeSettings(
  baseRuntimeSettings: EditableSettings,
  companionDataDir: string,
): EditableSettings {
  const overlay = loadCompanionSettingsOverlay(companionDataDir);
  if (!overlay) {
    return baseRuntimeSettings;
  }
  return mergeCompanionSettingsOverlay(baseRuntimeSettings, overlay);
}
