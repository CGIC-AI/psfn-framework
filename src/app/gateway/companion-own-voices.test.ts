import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { SATELLITE_CLAIM_HEADERS } from '../../channels/backplane/satellite-registry.js';
import { createPcm16leMonoConverter } from '../../primitives/voice/audio.js';
import { mixToPcm, roomNoise, voice } from '../../primitives/voice/connectors/stt/generated-audio.test-support.js';
import { parseVoiceWireFrame, serializeVoiceWireFrame } from '../../primitives/voice/transports/websocket/serializer.js';
import { VOICE_WIRE_PROTOCOL, type VoiceWireFrame } from '../../primitives/voice/transports/websocket/types.js';
import type { SubstrateMessage } from '../../shared/contracts/runtime.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import {
  COMPANION_ONE,
  COMPANION_TWO,
  eventually,
  PERSON_ONE,
  startCompanionUiSurface,
  type CompanionUiSurface,
  type CompanionUiSurfaceOptions,
} from './__tests__/companion-ui-surface.js';
import { startFakeSpeechServer, type FakeSpeechServer } from './__tests__/fake-speech-server.js';

// One gateway with two companions: the real API surface, their overlays on disk, and speech providers that write
// down what they were asked for.

const API_KEY = 'synthetic-api-key-for-own-voice-tests';
const LINES = new Map([
  [COMPANION_ONE, 'The first of us says this.'],
  [COMPANION_TWO, 'The second of us says that.'],
]);

const cleanup: Array<() => unknown> = [];
let provider: FakeSpeechServer;

beforeEach(async () => {
  provider = await startFakeSpeechServer();
  cleanup.push(provider.close);
});

afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

async function startGateway(options: CompanionUiSurfaceOptions): Promise<CompanionUiSurface> {
  const surface = await startCompanionUiSurface({
    ...options, config: { ...provider.settings, ...options.config },
  });
  cleanup.push(surface.close);
  for (const [companionId, line] of LINES) surface.agent(companionId).respond = async () => line;
  return surface;
}

/** With whose voice each line was said. */
const voiceOf = (): Record<string, string> => (
  Object.fromEntries(provider.spoken.map((text, index) => [text, provider.voices[index]!]))
);

/** A Deepgram that hears the same words every time, and writes down where it was asked for which model with which key. */
async function startRecognizer() {
  const asked: string[] = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  cleanup.push(() => {
    server.clients.forEach(client => { client.terminate(); });
    server.close();
  });
  server.on('connection', (socket, request) => {
    const { pathname, searchParams } = new URL(request.url!, 'ws://recognizer');
    const [, key] = request.headers['sec-websocket-protocol']!.split(', ');
    asked.push(`${pathname} ${searchParams.get('model')} ${key}`);
    socket.on('message', (data, isBinary) => {
      if (isBinary || !String(data).includes('Finalize')) return;
      socket.send(JSON.stringify({
        type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'Are you there?' }] },
      }));
      socket.close(1000);
    });
  });
  const address = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    asked,
    address,
    /** What the companions share. */
    settings: {
      sttProvider: 'deepgram', deepgramApiKey: 'shared-key', deepgramModel: 'house-model',
      deepgramSttEndpoint: `${address}/house`,
    },
  };
}

describe('Two companions of one gateway in the app', () => {
  /** The page of one of them, and what it was told that she can do. */
  async function open(surface: CompanionUiSurface, companionId: CompanionId) {
    surface.authority.grant(PERSON_ONE, companionId, 'owner');
    const socket = await surface.openBrowser(companionId, surface.authority.signIn(PERSON_ONE));
    const ready = await socket.configure('speech.v1') as { capabilities: string[]; eventCapabilities: string[] };
    expect(ready.capabilities.includes('audio_output')).toBe(ready.eventCapabilities.includes('speech.v1'));
    return {
      socket,
      can: { hear: ready.capabilities.includes('speech_to_text'), speak: ready.capabilities.includes('audio_output') },
    };
  }

  it.each([
    ['each of them has chosen a voice', { speechServerVoice: 'first-voice' }, 'first-voice'],
    ['the other one has chosen none', {}, 'synthetic-voice'],
  ])('she speaks with her own voice when %s', async (_name, first, firstVoice) => {
    const surface = await startGateway({
      overlays: { [COMPANION_ONE]: first, [COMPANION_TWO]: { speechServerVoice: 'second-voice' } },
    });
    const pages = [await open(surface, COMPANION_ONE), await open(surface, COMPANION_TWO)];
    await Promise.all(pages.map(({ socket }) => socket.say('Tell me.')));
    await eventually(() => expect(voiceOf()).toEqual({
      [LINES.get(COMPANION_ONE)!]: firstVoice, [LINES.get(COMPANION_TWO)!]: 'second-voice',
    }));
  });

  it('hears with the model and at the address she has chosen, with the key that all share', async () => {
    const recognizer = await startRecognizer();
    const surface = await startGateway({
      config: recognizer.settings,
      overlays: {
        [COMPANION_ONE]: { deepgramModel: 'first-model' },
        [COMPANION_TWO]: { deepgramModel: 'second-model', deepgramSttEndpoint: `${recognizer.address}/second` },
      },
    });
    for (const companionId of [COMPANION_ONE, COMPANION_TWO]) {
      const { socket } = await open(surface, companionId);
      socket.sendRaw({ schemaVersion: 1, type: 'audio.start', requestId: 'microphone' });
      await socket.next(frame => frame.type === 'audio.ready');
    }
    expect(recognizer.asked).toEqual(['/house first-model shared-key', '/second second-model shared-key']);
  });

  it('the page of a companion without any voice goes on in writing', async () => {
    const surface = await startGateway({
      config: { speechServerVoice: undefined }, overlays: { [COMPANION_TWO]: { speechServerVoice: 'second-voice' } },
    });
    const first = await open(surface, COMPANION_ONE);
    const second = await open(surface, COMPANION_TWO);
    expect([first.can, second.can]).toEqual([{ hear: true, speak: false }, { hear: true, speak: true }]);
    await expect(first.socket.say('Tell me.')).resolves.toMatchObject({ ok: true });
    await second.socket.say('Tell me.');
    await eventually(() => expect(provider.spoken).toEqual([LINES.get(COMPANION_TWO)]));
    expect(provider.voices).toEqual(['second-voice']);
  });

  it.each([
    ['she has switched it off', 'speech_server', { [COMPANION_ONE]: { sttProvider: 'disabled', ttsProvider: 'disabled' } }],
    ['only the other one has switched it on', 'disabled', {
      [COMPANION_TWO]: { sttProvider: 'speech_server', ttsProvider: 'speech_server' },
    }],
    ['her overlay is broken', 'speech_server', { [COMPANION_ONE]: '{ "speechServerVoice": "first-voice"' }],
  ])('the page offers no speech with her when %s, and goes on in writing', async (_name, shared, overlays) => {
    const surface = await startGateway({ config: { sttProvider: shared, ttsProvider: shared }, overlays });
    const first = await open(surface, COMPANION_ONE);
    const second = await open(surface, COMPANION_TWO);
    expect([first.can, second.can]).toEqual([{ hear: false, speak: false }, { hear: true, speak: true }]);

    await expect(first.socket.say('Tell me.')).resolves.toMatchObject({ ok: true });
    await second.socket.say('Tell me.');
    await eventually(() => expect(provider.spoken).toEqual([LINES.get(COMPANION_TWO)]));
  });
});

describe('Two companions of one gateway on the API voice websocket', () => {
  const SATELLITE = {
    [SATELLITE_CLAIM_HEADERS.claimType]: 'voice-pi',
    [SATELLITE_CLAIM_HEADERS.satelliteId]: 'kitchen',
    [SATELLITE_CLAIM_HEADERS.endpointId]: 'microphone',
    [SATELLITE_CLAIM_HEADERS.sessionId]: 'kitchen-session',
  };
  const MICROPHONE = createPcm16leMonoConverter({ sampleRateHz: 16_000, channels: 1 }, 48_000)(
    mixToPcm(roomNoise(2.5, -62), [[0.5, voice(1, -24)]]),
  );
  /** Who answers next on the satellite that both share. */
  let answering: CompanionId;
  let asked: CompanionId[];

  /** A connection is with the first companion; as in the gateway, whoever is asked gets the message screened for her. */
  async function startVoice(options: CompanionUiSurfaceOptions): Promise<CompanionUiSurface> {
    answering = COMPANION_ONE;
    asked = [];
    return await startGateway({
      ...options,
      env: { API_KEY },
      apiCompanion: COMPANION_ONE,
      satellites: [{
        satelliteId: 'kitchen', displayName: 'Kitchen', mobility: 'static', placeId: 'kitchen',
        endpoints: [{
          endpointId: 'microphone', displayName: 'Microphone', claimTypes: ['voice-pi'], promptChannelType: 'voice_satellite',
          auth: { mode: 'api_key' },
          defaultIdentity: {
            authorId: 'person', authorName: 'Person', canonicalContactId: PERSON_ONE.contactId, channelPrivacy: 'private',
          },
          maxCapabilities: ['text', 'audio_input', 'speech_to_text', 'audio_output', 'text_to_speech'],
          telemetryScopes: ['status'],
        }],
      }],
      gateway: {
        requestAgentVoiceStream: async (message: SubstrateMessage, turn: {
          screenMessageForCompanion: (message: SubstrateMessage, companionId: CompanionId) => Promise<SubstrateMessage>;
        }) => {
          const companionId = message.routing?.satellite ? answering : COMPANION_ONE;
          await turn.screenMessageForCompanion(message, companionId);
          asked.push(companionId);
          return { content: LINES.get(companionId), channelId: message.channelId, model: 'test/model', durationMs: 1 };
        },
      },
    });
  }

  async function connect(surface: CompanionUiSurface, headers: Record<string, string> = {}) {
    const socket = new WebSocket(`ws://127.0.0.1:${surface.port}/v1/voice/ws`, {
      headers: { Authorization: `Bearer ${API_KEY}`, ...headers },
    });
    cleanup.push(() => { socket.terminate(); });
    const frames: VoiceWireFrame[] = [];
    socket.on('message', (data: Buffer, isBinary) => {
      frames.push(parseVoiceWireFrame(isBinary ? data : data.toString(), 1_000_000));
    });
    let closeCode: number | undefined;
    socket.on('close', code => { closeCode = code; });
    await once(socket, 'open');
    let turns = 0;
    return {
      /** Waits until the gateway has ended the connection. */
      refused: async (): Promise<void> => { await eventually(() => expect(closeCode).toBe(1011)); },
      /** Says something into the microphone, and returns the frame that ends the turn. */
      say: async (words: string): Promise<VoiceWireFrame> => {
        provider.state.hears = words;
        turns += 1;
        const sessionId = `voice-${turns}`;
        const send = (frame: Record<string, unknown>): void => {
          socket.send(serializeVoiceWireFrame(fromPartial({ wire: VOICE_WIRE_PROTOCOL, sessionId, ...frame })));
        };
        send({ type: 'session.start' });
        for (let at = 0, seq = 1; at < MICROPHONE.length; at += 96_000, seq += 1) {
          send({ type: 'audio.chunk', seq, audio: MICROPHONE.subarray(at, at + 96_000) });
        }
        send({ type: 'session.end' });
        return await eventually(() => {
          const end = frames.find(frame => frame.sessionId === sessionId && (
            frame.type === 'error' || (frame.type === 'ack' && frame.ackType === 'session.end')
          ));
          if (!end) throw new Error(`the turn did not end; saw ${frames.map(({ type }) => type).join(' ')}`);
          return end;
        });
      },
    };
  }

  it('a connection hears and speaks with what the companion of the API channel has chosen', async () => {
    const recognizer = await startRecognizer();
    const surface = await startVoice({
      overlays: {
        [COMPANION_ONE]: {
          sttProvider: 'deepgram', deepgramModel: 'first-model', deepgramSttEndpoint: `${recognizer.address}/first`,
          speechServerVoice: 'first-voice',
        },
        [COMPANION_TWO]: { speechServerVoice: 'second-voice' },
      },
      config: { deepgramApiKey: 'shared-key' },
    });
    const client = await connect(surface);
    await expect(client.say('What the speech server would hear')).resolves.toMatchObject({ type: 'ack' });
    expect(recognizer.asked).toEqual(['/first first-model shared-key']);
    expect(provider.recordings).toEqual([]);
    expect(voiceOf()).toEqual({ [LINES.get(COMPANION_ONE)!]: 'first-voice' });
  });

  it('whoever answers on a shared satellite speaks with her own voice, also when she repeats it', async () => {
    const surface = await startVoice({
      overlays: {
        [COMPANION_ONE]: { speechServerVoice: 'first-voice' }, [COMPANION_TWO]: { speechServerVoice: 'second-voice' },
      },
    });
    const satellite = await connect(surface, SATELLITE);
    await satellite.say('Are you there?');
    answering = COMPANION_TWO;
    await satellite.say('Are you there?');
    await satellite.say('repeat');
    expect(asked).toEqual([COMPANION_ONE, COMPANION_TWO]);
    expect(provider.voices).toEqual(['first-voice', 'second-voice', 'second-voice']);
  });

  it.each([
    ['switched off', { ttsProvider: 'disabled' }],
    ['with a broken overlay', '{ "speechServerVoice": "first-voice"'],
  ])('the voice of one companion %s is an error where she is asked, and changes nothing for the other', async (_name, overlay) => {
    const surface = await startVoice({
      overlays: { [COMPANION_ONE]: overlay, [COMPANION_TWO]: { speechServerVoice: 'second-voice' } },
    });
    const client = await connect(surface);
    await client.refused();

    const satellite = await connect(surface, SATELLITE);
    await expect(satellite.say('Are you there?')).resolves.toMatchObject({ type: 'error' });
    expect(asked, 'nobody would hear her answer').toEqual([]);
    answering = COMPANION_TWO;
    await expect(satellite.say('Are you there?')).resolves.toMatchObject({ type: 'ack' });
    expect(voiceOf()).toEqual({ [LINES.get(COMPANION_TWO)!]: 'second-voice' });
  });

  it('each speaks on the satellite with her own voice where the companions share none', async () => {
    const surface = await startVoice({
      config: { speechServerVoice: undefined },
      overlays: {
        [COMPANION_ONE]: { speechServerVoice: 'first-voice' }, [COMPANION_TWO]: { speechServerVoice: 'second-voice' },
      },
    });
    const satellite = await connect(surface, SATELLITE);
    await satellite.say('Are you there?');
    answering = COMPANION_TWO;
    await satellite.say('Are you there?');
    expect(provider.voices).toEqual(['first-voice', 'second-voice']);
  });

  it('a companion without any voice is not given the one of the other on the satellite', async () => {
    const surface = await startVoice({
      config: { speechServerVoice: undefined },
      overlays: { [COMPANION_TWO]: { speechServerVoice: 'second-voice' } },
    });
    const satellite = await connect(surface, SATELLITE);
    await expect(satellite.say('Are you there?')).resolves.toMatchObject({ type: 'error' });
    expect(asked, 'she has no voice, and is not given the one of the other').toEqual([]);
    answering = COMPANION_TWO;
    await expect(satellite.say('Are you there?')).resolves.toMatchObject({ type: 'ack' });
    expect(voiceOf()).toEqual({ [LINES.get(COMPANION_TWO)!]: 'second-voice' });
  });

  it.each([
    ['the speech server', { speechServerVoice: undefined }],
    ['Echo', { ttsProvider: 'echo', echoTtsUrl: 'http://127.0.0.1:9' }],
    ['ElevenLabs', { ttsProvider: 'elevenlabs', elevenLabsApiKey: 'shared-key' }],
  ])('the gateway starts with %s where nobody has a voice', async (_name, config) => {
    const surface = await startVoice({ config, overlays: {} });
    await expect(connect(surface, SATELLITE)).rejects.toThrow('404');
  });

  it('a companion who has switched her voice on speaks to a connection where the shared settings have none', async () => {
    const surface = await startVoice({
      config: { sttProvider: 'disabled', ttsProvider: 'disabled' },
      overlays: {
        [COMPANION_ONE]: { sttProvider: 'speech_server', ttsProvider: 'speech_server', speechServerVoice: 'first-voice' },
      },
    });
    const client = await connect(surface);
    await expect(client.say('Are you there?')).resolves.toMatchObject({ type: 'ack' });
    expect(voiceOf()).toEqual({ [LINES.get(COMPANION_ONE)!]: 'first-voice' });
    const satellite = await connect(surface, SATELLITE);
    await satellite.refused();
  });
});
