import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearDiagnosticLogRingBufferForTests,
  getRecentDiagnosticLogRecords,
} from '../../shared/logger.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { resolveActiveTimezone } from '../../shared/time/active-timezone.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { withSettings, type EditableSettings } from '../../system/settings.js';
import { createGatewayCompanionConfigResolver } from './companion-config-resolver.js';

const FIRST = createCompanionId('11111111-1111-4111-8111-111111111111');
const SECOND = createCompanionId('22222222-2222-4222-8222-222222222222');

const sharedSettings: EditableSettings = {
  ttsProvider: 'speech_server',
  sttProvider: 'speech_server',
  speechServerVoice: 'house-voice',
  voiceId: 'house-elevenlabs-voice',
  discordTriggerWords: 'hey you',
  modelPurposeSelection: { chat: 'primary', background: 'extraction' },
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'companion-config-'));
  clearDiagnosticLogRingBufferForTests();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A gateway for two companions. An overlay given as text is written as it is. */
function startGateway(overlays: Record<string, EditableSettings | string>, shared = sharedSettings) {
  const companions = [FIRST, SECOND].map((companionId) => {
    const companionDataDir = join(root, companionId);
    mkdirSync(companionDataDir);
    const overlay = overlays[companionId];
    if (overlay !== undefined) {
      writeFileSync(
        join(companionDataDir, 'settings.overlay.json'),
        typeof overlay === 'string' ? overlay : JSON.stringify(overlay),
      );
    }
    return { companionId, companionDataDir };
  });
  const config = withSettings(fromPartial<SubstrateConfig>({
    multiCompanion: true,
    speechServerUrl: 'http://127.0.0.1:18990',
    speechServerApiKey: 'shared-key',
  }), shared);
  return { config, configFor: createGatewayCompanionConfigResolver({ config, sharedSettings: shared, companions }) };
}

/** What the gateway has written into its log about the companions. */
const said = () => getRecentDiagnosticLogRecords().filter(({ component }) => component === 'Gateway');

describe('createGatewayCompanionConfigResolver', () => {
  it('gives each companion what she has chosen, and what all share for the rest', () => {
    const { config, configFor } = startGateway({
      [FIRST]: {
        speechServerVoice: 'first-voice',
        voiceId: 'first-elevenlabs-voice',
        modelPurposeSelection: { chat: 'quick' },
      },
      [SECOND]: { ttsProvider: 'disabled', discordTriggerWords: 'robin, little bird' },
    });

    expect(configFor(FIRST)).toEqual({
      ...config,
      speechServerVoice: 'first-voice',
      elevenLabsVoiceId: 'first-elevenlabs-voice',
      modelPurposeSelection: { chat: 'quick', background: 'extraction' },
    });
    expect(configFor(SECOND)).toEqual({
      ...config,
      ttsProvider: 'disabled',
      discordTriggerWords: ['robin', 'little bird'],
    });
    expect(config).toMatchObject({ speechServerVoice: 'house-voice', ttsProvider: 'speech_server' });
  });

  it('is the shared config for a companion who has chosen nothing', () => {
    const { config, configFor } = startGateway({ [FIRST]: { speechServerVoice: 'first-voice' } });

    expect(configFor(SECOND)).toEqual(config);
  });

  it('does not bring back a shared value that she has cleared', () => {
    const { configFor } = startGateway({
      [FIRST]: fromAny({ voiceId: null, modelPurposeSelection: null }),
    });

    expect(configFor(FIRST)).toMatchObject({
      elevenLabsVoiceId: undefined, modelPurposeSelection: undefined, speechServerVoice: 'house-voice',
    });
  });

  it('passes on what the gateway learns about the shared config later', () => {
    const { config, configFor } = startGateway({ [FIRST]: { speechServerVoice: 'first-voice' } });
    config.speechServerTtsModel = 'another-model';

    expect(configFor(FIRST)).toMatchObject({
      speechServerTtsModel: 'another-model', speechServerVoice: 'first-voice',
    });
  });

  it('knows the timezone of a companion without moving the clock of the gateway', () => {
    const clock = resolveActiveTimezone();
    const { configFor } = startGateway({ [FIRST]: { activeTimezone: 'Pacific/Auckland' } });

    expect(configFor(FIRST).activeTimezone).toBe('Pacific/Auckland');
    expect(resolveActiveTimezone()).toBe(clock);
  });

  it.each([
    ['is not JSON', '{ "speechServerVoice": '],
    ['holds a key that is not hers to choose', { speechServerVoice: 'first-voice', speechServerUrl: 'http://elsewhere.invalid' }],
    ['holds a value the setting does not allow', { modelPurposeSelection: 'quick' }],
    ['holds a timezone nobody knows', { activeTimezone: 'Nowhere/Land' }],
    ['names a voice provider nobody knows', { ttsProvider: 'a-parrot' }],
    ['names no provider for hearing', { sttProvider: null }],
  ])('never lends the shared choices to a companion whose file %s, and goes on for the others', (_what, broken) => {
    const { configFor } = startGateway({
      [FIRST]: fromAny(broken),
      [SECOND]: { speechServerVoice: 'second-voice' },
    });

    expect(() => configFor(FIRST)).toThrow('was broken when the gateway started');
    expect(() => configFor(FIRST)).toThrow('was broken when the gateway started');
    expect(configFor(SECOND).speechServerVoice).toBe('second-voice');
    expect(said()).toEqual([expect.objectContaining({
      level: 'error', message: expect.stringContaining('preflight-startup-owner-files'),
    })]);
  });

  it('does not blame a companion for a provider that the shared settings name', () => {
    const { config, configFor } = startGateway(
      { [SECOND]: { ttsProvider: 'speech_server' } },
      { ...sharedSettings, ttsProvider: 'a-parrot' },
    );

    expect(configFor(FIRST)).toEqual(config);
    expect(configFor(SECOND).ttsProvider).toBe('speech_server');
    expect(said()).toEqual([]);
  });

  it('refuses a companion the gateway does not serve', () => {
    const { configFor } = startGateway({});

    expect(() => configFor('33333333-3333-4333-8333-333333333333')).toThrow('does not serve');
  });
});
