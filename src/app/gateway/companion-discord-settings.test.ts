import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import { Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initGatewayChannelSurfaces,
  loadGatewayChannelSurfaces,
  startGatewayChannelSurfaces,
  wireGatewayChannelMessages,
} from '../../boundary/gateway/channel-surfaces.js';
import { loadRuntimeChannelsConfig } from '../../channels/backplane/config.js';
import type { DiscordAdapter } from '../../channels/discord/adapter.js';
import type { StreamingTtsConnector } from '../../primitives/voice/connectors/tts/index.js';
import { EventBus } from '../../shared/event-bus.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { withSettings, type EditableSettings } from '../../system/settings.js';
import { testShadowIntakeScreening } from '../../test-support/intake-screening.js';
import { startFakeSpeechServer, type FakeSpeechServer } from './__tests__/fake-speech-server.js';
import { createGatewayCompanionConfigResolver } from './companion-config-resolver.js';

// The Discord side of the gateway as main composes it for two companions, with a bot account each.
// Only the login is a fake: whoever logs in is written down, and nothing leaves the machine.

const FIRST = createCompanionId('11111111-1111-4111-8111-111111111111');
const SECOND = createCompanionId('22222222-2222-4222-8222-222222222222');

let root: string;
let speech: FakeSpeechServer;
const loggedIn: string[] = [];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'companion-discord-'));
  speech = await startFakeSpeechServer();
  loggedIn.length = 0;
  vi.spyOn(Client.prototype, 'login').mockImplementation(async function (this: Client, token) {
    loggedIn.push(token!);
    this.user = fromAny({ id: `bot-with-${token}`, username: 'Companion', displayName: 'Companion' });
    return token!;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await speech.close();
  rmSync(root, { recursive: true, force: true });
});

async function startDiscord(overlays: { first?: EditableSettings | string; second?: EditableSettings | string }) {
  const companions = ([['first', FIRST], ['second', SECOND]] as const).map(([name, companionId]) => {
    const companionDataDir = join(root, name);
    mkdirSync(companionDataDir);
    const overlay = overlays[name];
    if (overlay !== undefined) {
      writeFileSync(
        join(companionDataDir, 'settings.overlay.json'),
        typeof overlay === 'string' ? overlay : JSON.stringify(overlay),
      );
    }
    return { name, companionId, companionDataDir };
  });
  writeFileSync(join(root, 'channels.json'), JSON.stringify({
    discord: {
      accounts: companions.map(({ name, companionId }) => ({
        accountId: name, companionId, tokenRef: { kind: 'env', envName: `${name.toUpperCase()}_TOKEN` },
      })),
    },
    telegram: { enabled: false, companionId: FIRST },
  }));

  const sharedSettings: EditableSettings = {
    ...speech.settings, speechServerVoice: 'house-voice', discordTriggerReactions: '👆',
  };
  const config = withSettings(fromPartial<SubstrateConfig>({
    multiCompanion: true, discordBackfillOnStartup: false, companionFleet: { companions },
  }), sharedSettings);
  const bootstrap = fromPartial<Parameters<typeof startGatewayChannelSurfaces>[1]>({
    channelsConfig: loadRuntimeChannelsConfig(root, { FIRST_TOKEN: 'first-token', SECOND_TOKEN: 'second-token' }),
    server: {
      multiCompanion: {
        enabled: true,
        personalWorkspaceByCompanionId: Object.fromEntries(companions.map(entry => (
          [entry.companionId, join(entry.companionDataDir, 'workspace')]
        ))),
      },
    },
    channelSurfaceStartRetry: { baseDelayMs: 1, maxDelayMs: 1, maxAttempts: 1 },
    shutdownForceExitTimeoutMs: 1_000,
  });
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const surfaces = await loadGatewayChannelSurfaces({
    config,
    bootstrap,
    eventBus: new EventBus(),
    eligibilityGate: fromPartial({ requireAllowed: () => fromPartial({ allowed: true }) }),
    intakeScreening: null,
    intakeScreeningMode: 'shadow',
    intakeScreeningForCompanion: () => testShadowIntakeScreening(),
    configForCompanion: createGatewayCompanionConfigResolver({ config, sharedSettings, companions }),
    log,
  });
  const woken: Array<string | undefined> = [];
  wireGatewayChannelMessages({
    discord: surfaces.discord,
    discordAccounts: surfaces.discordAccounts,
    gateway: fromPartial({
      notifyChannelMessage: (_channel: string, _event: string, _payload: unknown, accountId?: string) => {
        woken.push(accountId);
        return 1;
      },
    }),
    serializeMessage: message => ({ ...message }),
  });
  await initGatewayChannelSurfaces(surfaces);
  await startGatewayChannelSurfaces(surfaces, bootstrap, log);
  return {
    surfaces,
    /** Shows both bots the same reaction to a message of a person, and names the accounts it woke. */
    react: async (emoji: string): Promise<Array<string | undefined>> => {
      woken.length = 0;
      for (const { adapter } of surfaces.discordAccounts!) {
        await fromAny<{ onReactionAdd: (reaction: unknown, user: unknown) => Promise<void> }, DiscordAdapter>(adapter)
          .onReactionAdd({
            emoji: { name: emoji, id: null }, partial: false, message: roomMessage(), remove: async () => undefined,
          }, { id: 'reactor', bot: false });
      }
      return [...woken];
    },
  };
}

function roomMessage() {
  const channel = {
    isTextBased: () => true, isThread: () => false, parentId: null,
    messages: { fetch: async () => new Map() }, sendTyping: async () => undefined, send: async () => undefined,
  };
  return {
    id: 'message-1', channelId: 'room', channel, guild: { id: 'guild' }, content: 'a fine evening', createdAt: new Date(),
    author: { id: 'person', bot: false, username: 'Person', displayName: 'Person' },
    mentions: { has: () => false, users: new Map(), repliedUser: null },
    reference: null, attachments: new Map(), reply: async () => undefined, partial: false,
  };
}

/** What the voice of an account would do in a call. Joining one needs Discord itself. */
function voiceOf(adapter: DiscordAdapter) {
  const { voice } = fromAny<{ voice: {
    enabled: boolean; targetGuildId: string; targetUserId: string; ttsConnectors: StreamingTtsConnector[];
  } }, DiscordAdapter>(adapter);
  return voice;
}

describe('Discord accounts of two companions', () => {
  it('wakes each one with the reaction she has chosen', async () => {
    const { react } = await startDiscord({ first: { discordTriggerReactions: '🌙' } });

    expect(await react('🌙')).toEqual(['first']);
    expect(await react('👆')).toEqual(['second']);
  });

  it('lets each one join the call she has chosen and speak with her own voice', async () => {
    const { surfaces } = await startDiscord({
      first: fromAny({
        voiceEnabled: true, voiceTargetGuildId: 'guild-of-first', voiceTargetUserId: 'person-of-first',
        speechServerVoice: 'first-voice',
      }),
      second: fromAny({
        voiceEnabled: true, voiceTargetGuildId: 'guild-of-second', voiceTargetUserId: 'person-of-second',
        speechServerVoice: 'second-voice',
      }),
    });
    const [first, second] = surfaces.discordAccounts!.map(({ adapter }) => voiceOf(adapter));

    expect(first).toMatchObject({ enabled: true, targetGuildId: 'guild-of-first', targetUserId: 'person-of-first' });
    expect(second).toMatchObject({ enabled: true, targetGuildId: 'guild-of-second', targetUserId: 'person-of-second' });
    for (const { ttsConnectors } of [first!, second!]) await ttsConnectors[0]!.synthesizeBuffer({ text: 'Good evening.' });
    expect(speech.voices).toEqual(['first-voice', 'second-voice']);
  });

  it('keeps the voice of the others off when only one has switched it on', async () => {
    const { surfaces } = await startDiscord({
      second: fromAny({ voiceEnabled: true, voiceTargetGuildId: 'guild', voiceTargetUserId: 'person' }),
    });

    expect(surfaces.discordAccounts!.map(({ adapter }) => voiceOf(adapter).enabled)).toEqual([false, true]);
  });

  it.each([
    ['cannot be read', '{ "speechServerVoice": '],
    ['names a voice provider nobody knows', { ttsProvider: 'a-parrot' }],
  ])('keeps an account off whose companion has an overlay that %s, and starts the other', async (_what, second) => {
    const { surfaces } = await startDiscord({ second });

    expect(loggedIn).toEqual(['first-token']);
    expect(surfaces.isolation.stateOf('discord:first')).toBe('running');
    expect(surfaces.isolation.stateOf('discord:second')).toBe('disabled');
  });
});
