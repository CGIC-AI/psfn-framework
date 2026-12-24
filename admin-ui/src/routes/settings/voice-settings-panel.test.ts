import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { expect, test } from 'vitest';
import type { AdminSettingsData } from '$lib/types';
import { CURATED_RENDERED_FIELD_KEYS } from '$lib/components/settings/settings-search';
import SettingsIntegrationsPanels from './SettingsIntegrationsPanels.svelte';
import {
  CURATED_SETTINGS_FIELD_KEYS,
  collectSimpleSettingsPayload,
  populateSimpleSettingsForm,
  settingControlId,
  syncCuratedSettingsField,
} from './settings-page-helpers';

const VOICE_SETTINGS = {
  ttsProvider: 'speech_server',
  sttProvider: 'speech_server',
  speechServerUrl: 'http://speech.example.test:19200',
  speechServerVoice: 'example-voice',
  speechServerSttModel: 'example-ears',
  speechServerTtsModel: 'example-mouth',
  voiceId: 'example-elevenlabs-voice',
  elevenLabsSttModelId: 'example-scribe',
  deepgramModel: 'example-nova',
  echoTtsUrl: 'http://echo.example.test:19201/v1/audio/speech',
  echoTtsVoice: 'example-echo-voice',
  echoTtsPreset: 'example-preset',
};

const form = populateSimpleSettingsForm({ config: VOICE_SETTINGS } as unknown as AdminSettingsData);
const panel = render(SettingsIntegrationsPanels, {
  props: {
    ...form,
    openSections: new Set(['voice']),
    inputClass: '',
    labelClass: '',
    toggleClass: '',
    fieldErrors: () => [],
    toggleSection: () => {},
  },
}).body;
const controller = readFileSync(new URL('./SettingsPageController.svelte', import.meta.url), 'utf8');

test.each(Object.entries(VOICE_SETTINGS))('%s is shown, followed and saved', (key, value) => {
  const input = panel.split('<input').find((markup) => markup.includes(`id="${settingControlId(key)}"`));
  expect(input).toContain(`value="${value}"`);

  expect(CURATED_SETTINGS_FIELD_KEYS.has(key)).toBe(true);
  expect(CURATED_RENDERED_FIELD_KEYS.has(key)).toBe(true);
  expect(syncCuratedSettingsField(key, 'edited', form)).toEqual({ [key]: 'edited' });

  const compositionalPolicy = { enabled: false, allowedTiers: [], allowedChannelTypes: [], allowedPurposes: [] };
  expect(collectSimpleSettingsPayload(form, compositionalPolicy)).toMatchObject({ [key]: value });

  // Neither the compiler nor the page complains when one of these is missing:
  // the field then never saves, or saves blank over the stored value.
  expect(controller).toMatch(new RegExp(`\\bbind:${key}\\b`));
  expect(controller).toMatch(new RegExp(`\\b${key} = next\\.${key};`));
});

test('names the environment variable of every voice credential', () => {
  for (const name of ['ELEVENLABS_API_KEY', 'DEEPGRAM_API_KEY', 'SPEECH_SERVER_API_KEY']) {
    expect(panel).toContain(name);
  }
});
