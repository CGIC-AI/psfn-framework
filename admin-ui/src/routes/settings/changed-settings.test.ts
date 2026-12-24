import { expect, it } from 'vitest';
import type { AdminSettingsData } from '$lib/types';
import {
  collectSimpleSettingsPayload,
  pickChangedSettings,
  populateSimpleSettingsForm,
} from './settings-page-helpers';

const policy = { enabled: false, allowedTiers: [], allowedChannelTypes: [], allowedPurposes: [] };
const form = populateSimpleSettingsForm({
  // The form rounds the listen window to seconds, and this companion has a voice of its own.
  config: { extractionInterval: 5, voiceId: 'lighthouse-voice', discordTriggerListenWindowMs: 1_500 },
} as unknown as AdminSettingsData);
const loaded = collectSimpleSettingsPayload(form, policy);

it('sends the settings the operator changed and no others', () => {
  const edited = collectSimpleSettingsPayload(
    { ...form, extractionInterval: 3, webFetchDomainAllowlist: 'harbour.example.test' },
    policy,
  );

  expect(pickChangedSettings(edited, loaded)).toEqual({
    extractionInterval: 3,
    webFetchDomainAllowlist: ['harbour.example.test'],
  });
  expect(pickChangedSettings(loaded, loaded)).toEqual({});
});
