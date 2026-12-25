import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { DiscordAdapter } from '../../channels/discord/adapter.js';
import { EventBus } from '../../shared/event-bus.js';
import { clearDiagnosticLogRingBufferForTests, getRecentDiagnosticLogRecords } from '../../shared/logger.js';
import { createRuntimeVoiceTtsConnector, withCompanionVoice } from '../../channels/backplane/voice-provider-runtime.js';
import { mixToPcm, roomNoise, voice } from '../../primitives/voice/connectors/stt/generated-audio.test-support.js';
import { createPcm16leMonoConverter } from '../../primitives/voice/audio.js';
import { parseVoiceWireFrame, serializeVoiceWireFrame } from '../../primitives/voice/transports/websocket/serializer.js';
import { VOICE_WIRE_PROTOCOL, type VoiceWireFrame } from '../../primitives/voice/transports/websocket/types.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { loadSettings, saveSettings } from '../../system/settings.js';
import {
  COMPANION_ONE,
  COMPANION_TWO,
  eventually,
  PERSON_ONE,
  startCompanionUiSurface,
} from './__tests__/companion-ui-surface.js';
import { startFakeSpeechServer, type FakeSpeechServer } from './__tests__/fake-speech-server.js';
import { loadGatewayCompanionVoices } from './companion-voices.js';

type Screen = (message: unknown, companionId: string) => Promise<unknown>;

const SEEDS = join(import.meta.dirname, '../../../config');
const cleanup: Array<() => unknown> = [];
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'companion-voices-'));
  cpSync(join(SEEDS, 'settings.seed.json'), join(root, 'settings.json'));
});

afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
  rmSync(root, { recursive: true, force: true });
});

/** What each of the two has in her own file. */
function voicesOf(
  shared: Record<string, string>,
  own: Readonly<Record<string, Record<string, string>>>,
  config: Partial<SubstrateConfig> = {},
  env: NodeJS.ProcessEnv = {},
) {
  saveSettings(root, { ...loadSettings(root), ...shared });
  const companions = [COMPANION_ONE, COMPANION_TWO].map((companionId) => {
    const companionDataDir = join(root, companionId);
    mkdirSync(companionDataDir, { recursive: true });
    if (own[companionId]) writeFileSync(join(companionDataDir, 'settings.overlay.json'), JSON.stringify(own[companionId]));
    return { companionId, companionDataDir };
  });
  return loadGatewayCompanionVoices({
    config: fromPartial(config), companions, systemDataDir: root, env: { CONFIG_DIR: SEEDS, ...env },
  });
}

describe('the voices of two companions on one gateway', () => {
  it('takes her own voice, and the shared one where she has none', () => {
    const voices = voicesOf(
      { voiceId: 'shared-eleven', echoTtsVoice: 'shared-echo', speechServerVoice: 'shared-server' },
      { [COMPANION_ONE]: { voiceId: 'one-eleven' }, [COMPANION_TWO]: { echoTtsVoice: 'two-echo', speechServerVoice: 'two-server' } },
      // The gateway is rooted at the first companion and carries her voice already.
      { elevenLabsVoiceId: 'one-eleven' },
    );
    expect(voices.get(COMPANION_ONE)).toEqual({
      elevenLabsVoiceId: 'one-eleven', echoTtsVoice: 'shared-echo', speechServerVoice: 'shared-server',
    });
    expect(voices.get(COMPANION_TWO)).toEqual({
      elevenLabsVoiceId: 'shared-eleven', echoTtsVoice: 'two-echo', speechServerVoice: 'two-server',
    });
  });

  it('takes the shared ElevenLabs voice of the environment, and never the one of another companion', () => {
    const own = { [COMPANION_ONE]: { voiceId: 'one-eleven' } };
    const config = { elevenLabsVoiceId: 'one-eleven' };
    expect(voicesOf({}, own, config, { ELEVENLABS_VOICE_ID: 'env-eleven' }).get(COMPANION_TWO)?.elevenLabsVoiceId).toBe('env-eleven');
    expect(voicesOf({}, own, config).get(COMPANION_TWO)?.elevenLabsVoiceId).toBeUndefined();
  });

  it.each([
    ['no JSON', '{'],
    ['a list', '[]'],
    ['a setting that is not hers', '{"speechServerUrl":"http://127.0.0.1:1"}'],
  ])('leaves only her voice off when her file has %s, and says so', (_name, file) => {
    clearDiagnosticLogRingBufferForTests();
    mkdirSync(join(root, COMPANION_TWO));
    writeFileSync(join(root, COMPANION_TWO, 'settings.overlay.json'), file);

    const config = { ttsProvider: 'elevenlabs', elevenLabsVoiceId: 'one-eleven' };
    const companionVoices = voicesOf({ voiceId: 'shared-eleven' }, { [COMPANION_ONE]: { voiceId: 'one-eleven' } }, config);

    const broken = fromPartial<SubstrateConfig>({ ...config, companionVoices });
    expect(withCompanionVoice(broken, COMPANION_ONE).elevenLabsVoiceId).toBe('one-eleven');
    // Not the voice of the first one, which the gateway carries, nor the shared one: nobody knows whether she has her own.
    expect(withCompanionVoice(broken, COMPANION_TWO)).toMatchObject({
      elevenLabsVoiceId: undefined, echoTtsVoice: undefined, speechServerVoice: undefined,
    });
    const complaints = getRecentDiagnosticLogRecords().filter(record => record.level === 'error');
    expect(complaints).toHaveLength(1);
    expect(complaints[0]!.message).toContain('settings.overlay.json is broken. Run preflight-startup-owner-files');
    expect(complaints[0]!.context).toMatchObject({ companionId: COMPANION_TWO });
  });

  it('does not start with a broken file that all of them share', () => {
    expect(() => {
      voicesOf({}, {});
      writeFileSync(join(root, 'settings.json'), '{');
      loadGatewayCompanionVoices({ config: fromPartial({}), companions: [], systemDataDir: root, env: { CONFIG_DIR: SEEDS } });
    }).toThrow('settings.json');
  });

  it.each(['speech_server', 'echo', 'elevenlabs'])('starts with %s when the file of each of them is broken', async (ttsProvider) => {
    const provider = await startFakeSpeechServer();
    cleanup.push(provider.close);
    for (const companionId of [COMPANION_ONE, COMPANION_TWO]) {
      mkdirSync(join(root, companionId));
      writeFileSync(join(root, companionId, 'settings.overlay.json'), '{');
    }
    const config = fromPartial<SubstrateConfig>({
      ...provider.settings, ttsProvider, speechServerVoice: undefined,
      echoTtsUrl: provider.settings.speechServerUrl, elevenLabsApiKey: 'test-key',
      companionVoices: voicesOf({}, {}),
    });
    const surface = await startCompanionUiSurface({ env: { API_KEY: randomBytes(32).toString('base64url') }, config });
    cleanup.push(surface.close);
    expect((await fetch(`http://127.0.0.1:${surface.port}/health`)).status).toBeLessThan(500);
    expect(() => new DiscordAdapter({ ...config, voiceEnabled: true, voiceTargetGuildId: 'guild', voiceTargetUserId: 'user' }, new EventBus(), {
      account: { accountId: 'one', companionId: COMPANION_ONE, token: 'token-one' },
    })).not.toThrow();
  });

  it.each([
    ['elevenlabs', { elevenLabsApiKey: 'test-key', elevenLabsModelId: 'test-model' }],
    ['echo', {}],
    ['speech_server', { speechServerTtsModel: 'test-model' }],
  ])('asks %s for the voice of the one who speaks', async (provider, settings) => {
    const asked: string[] = [];
    const server = createServer((request, response) => {
      void (async () => {
        const parts: Buffer[] = [];
        for await (const part of request) parts.push(part as Buffer);
        const body = JSON.parse(Buffer.concat(parts).toString()) as { voice?: string };
        asked.push(body.voice ?? /text-to-speech\/([^/?]+)/u.exec(request.url!)![1]!);
        response.writeHead(200, { 'content-type': 'audio/pcm', 'x-sample-rate': '24000' }).end(Buffer.alloc(480));
      })();
    }).listen(0, '127.0.0.1');
    cleanup.push(() => { server.closeAllConnections(); server.close(); });
    await once(server, 'listening');
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const config = fromPartial<SubstrateConfig>({
      ttsProvider: provider, elevenLabsEndpointBase: address, echoTtsUrl: address, speechServerUrl: address, ...settings,
      companionVoices: voicesOf({}, {
        [COMPANION_ONE]: { voiceId: 'voice-one', echoTtsVoice: 'voice-one', speechServerVoice: 'voice-one' },
        [COMPANION_TWO]: { voiceId: 'voice-two', echoTtsVoice: 'voice-two', speechServerVoice: 'voice-two' },
      }),
    });
    for (const companionId of [COMPANION_ONE, COMPANION_TWO]) {
      const { connector } = createRuntimeVoiceTtsConnector(withCompanionVoice(config, companionId), { companionId })!;
      const session = await connector.synthesizeStream({ text: 'Good morning.' });
      for await (const _chunk of session.audio) { /* to the end */ }
    }
    expect(asked).toEqual(['voice-one', 'voice-two']);
  });

  it('speaks in the browser with the voice of the companion of the page', async () => {
    const provider = await startFakeSpeechServer();
    cleanup.push(provider.close);
    const surface = await startCompanionUiSurface({
      config: {
        ...provider.settings,
        companionVoices: voicesOf({ speechServerVoice: 'shared' }, { [COMPANION_TWO]: { speechServerVoice: 'voice-two' } }),
      },
    });
    cleanup.push(surface.close);
    for (const companionId of [COMPANION_ONE, COMPANION_TWO]) {
      surface.authority.grant(PERSON_ONE, companionId, 'owner');
      const socket = await surface.openBrowser(companionId, surface.authority.signIn(PERSON_ONE));
      await socket.configure('reply.deltas.v1', 'speech.v1');
      await socket.say('Good morning.');
      await eventually(() => expect(JSON.stringify(socket.frames)).toContain('audio-end'));
    }
    expect(provider.voices).toEqual(['shared', 'voice-two']);
  });

  /** Somebody on the voice socket, who says one thing after another. */
  async function openVoiceSocket(
    provider: FakeSpeechServer,
    config: Partial<SubstrateConfig>,
    requestAgentVoiceStream: (message: unknown, options: { screenMessageForCompanion: Screen }) => Promise<unknown>,
  ) {
    const key = randomBytes(32).toString('base64url');
    const surface = await startCompanionUiSurface({
      env: { API_KEY: key }, config: { ...provider.settings, ...config }, gateway: { requestAgentVoiceStream },
    });
    cleanup.push(surface.close);
    const socket = new WebSocket(`ws://127.0.0.1:${surface.port}/v1/voice/ws`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    cleanup.push(() => { socket.terminate(); });
    const frames: VoiceWireFrame[] = [];
    socket.on('message', (data: Buffer, isBinary) => {
      frames.push(parseVoiceWireFrame(isBinary ? data : data.toString(), 1_000_000));
    });
    await once(socket, 'open');
    const microphone = createPcm16leMonoConverter({ sampleRateHz: 16_000, channels: 1 }, 48_000)(
      mixToPcm(roomNoise(2.5, -62), [[0.5, voice(1, -24)]]),
    );
    let turn = 0;
    const say = async (heard: string, end: Record<string, unknown> = { type: 'ack', ackType: 'session.end' }): Promise<void> => {
      provider.state.hears = heard;
      turn += 1;
      const sessionId = `voice-${turn}`;
      const send = (frame: Record<string, unknown>) => {
        socket.send(serializeVoiceWireFrame(fromPartial({ wire: VOICE_WIRE_PROTOCOL, sessionId, ...frame })));
      };
      send({ type: 'session.start' });
      let seq = 0;
      for (let at = 0; at < microphone.length; at += 96_000) {
        send({ type: 'audio.chunk', seq: seq += 1, audio: microphone.subarray(at, at + 96_000) });
      }
      send({ type: 'session.end' });
      await eventually(() => expect(frames).toContainEqual(expect.objectContaining({ ...end, sessionId })));
    };
    return { say };
  }

  it('speaks on the voice socket with the voice of the one who answers, also when it repeats', async () => {
    const provider = await startFakeSpeechServer();
    cleanup.push(provider.close);
    let answers = COMPANION_ONE;
    const { say } = await openVoiceSocket(provider, {
      // Nobody has set a shared one.
      speechServerVoice: undefined,
      companionVoices: voicesOf({}, {
        [COMPANION_ONE]: { speechServerVoice: 'voice-one' }, [COMPANION_TWO]: { speechServerVoice: 'voice-two' },
      }),
    }, async (message, { screenMessageForCompanion }) => {
      await screenMessageForCompanion(message, answers);
      return { content: 'I am here.' };
    });
    await say('Are you there?');
    answers = COMPANION_TWO;
    await say('Are you there?');
    await say('repeat');
    expect(provider.voices).toEqual(['voice-one', 'voice-two', 'voice-two']);
  }, 20_000);

  it.each([
    ['has none', true],
    ['is not known', false],
  ])('asks her nothing on the voice socket when her voice %s, and does not try again', async (_name, listed) => {
    const provider = await startFakeSpeechServer();
    cleanup.push(provider.close);
    // An error that names her looks like a passing HTTP 502.
    const mute = '22222222-2222-4222-8222-222222502222';
    const voices = new Map(voicesOf({}, { [COMPANION_ONE]: { speechServerVoice: 'voice-one' } }));
    if (listed) voices.set(mute, {});
    let turns = 0;
    let asked = 0;
    const { say } = await openVoiceSocket(provider, {
      speechServerVoice: undefined, companionVoices: voices,
    }, async (message, { screenMessageForCompanion }) => {
      turns += 1;
      await screenMessageForCompanion(message, mute);
      asked += 1;
      return { content: 'I am here.' };
    });
    await say('Are you there?', { type: 'error' });
    expect({ turns, asked }).toEqual({ turns: 1, asked: 0 });
    expect(provider.spoken).toEqual([]);
  }, 20_000);
});
