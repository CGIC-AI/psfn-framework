import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { COMPANION_SETTINGS_OVERLAY_WHITELIST } from '../../system/config/settings-overlay.js';

const source = join(import.meta.dirname, '../..');

// Whoever reads a setting here is handed the config of the companion in
// question (companion-config-resolver.ts), whatever the setting is.
const GIVEN_HER_CONFIG = [
  'app/gateway/shared-device-quiet-hours.ts',
  'channels/api/voice-websocket-runtime.ts',
  'channels/backplane/voice-provider-runtime.ts',
  'channels/discord/adapter.ts',
  'channels/discord/voice-preflight.ts',
  'channels/discord/voice.ts',
  'primitives/voice/connectors/speech-server.ts',
  'primitives/voice/connectors/stt/index.ts',
  'primitives/voice/connectors/tts/index.ts',
];

// Here her value arrives in another way, which was made for these settings.
const REACHED_OTHERWISE = {
  // This makes her config, and checks the providers she names.
  'app/gateway/companion-config-resolver.ts': ['ttsProvider', 'sttProvider'],
  // Her agent sends them with its requests.
  'primitives/images/service.ts': ['imageProvider', 'imageFalCreateModel', 'imageFalEditModel'],
  // Her agent names the slot it has chosen, and the gateway of several goes by that.
  'boundary/gateway/client.ts': ['modelPurposeSelection'],
  'primitives/llm/model-hint-routing.ts': ['modelPurposeSelection'],
};

it('the code of the gateway reads what a companion may choose only where her value arrives', () => {
  const read = globSync('{app/gateway,boundary,channels,primitives}/**/*.ts', { cwd: source })
    .filter(file => !/\.test(-support)?\.ts$|\/__tests__\//.test(file))
    .map((file) => {
      const text = readFileSync(join(source, file), 'utf8');
      const keys = COMPANION_SETTINGS_OVERLAY_WHITELIST.filter((key) => {
        const name = key === 'voiceId' ? 'elevenLabsVoiceId' : key;
        // Read from a config, or named to a function that reads it.
        return new RegExp(`\\.${name}\\b|'${name}'`).test(text);
      });
      return [file, keys] as const;
    })
    .filter(([, keys]) => keys.length > 0);

  expect(
    Object.fromEntries(read),
    'The config of a gateway for several companions holds what they share. A new place has to take '
    + 'the value from the config of the companion (configForCompanion); then it belongs in the lists above.',
  ).toEqual({
    ...Object.fromEntries(GIVEN_HER_CONFIG.map(file => [file, expect.any(Array)])),
    ...REACHED_OTHERWISE,
  });
});
