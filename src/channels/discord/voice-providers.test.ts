import { once } from 'node:events';
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { createAudioPlayer, NoSubscriberBehavior, TransformerType, type AudioPlayer, type AudioResource } from '@discordjs/voice';
import { fromPartial } from '@total-typescript/shoehorn';
import prism from 'prism-media';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPcm16leMonoConverter } from '../../primitives/voice/audio.js';
import { createSpeechServerSttConnector, createSpeechServerTtsConnector } from '../../primitives/voice/connectors/speech-server.js';
import { mixToPcm, voice } from '../../primitives/voice/connectors/stt/generated-audio.test-support.js';
import { resolveVoiceReliabilityBudgets } from '../../primitives/voice/policy/reliability.js';
import { DEFAULT_VOICE_SECURITY_LIMITS, resolveVoiceSecurityLimits } from '../../primitives/voice/policy/security.js';
import { EventBus } from '../../shared/event-bus.js';
import { MAX_REPLY_PAUSE_MS, MAX_TURN_PCM_BYTES, type ActiveVoiceTurn, type VoiceTurnRuntimeContext } from './voice-types.js';
import {
  cancelVoiceTurnResources,
  decodeOpusToPcmStream,
  handleVoiceUtterance,
  playReadableAudio,
  playWithTtsConnector,
  transcribeOpusStream,
} from './voice-turn-runtime.js';

// Everything here is real except Discord itself: the audio player, the opus
// codec, the retry rules and the speech server connector.

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => {
    server.closeAllConnections();
    return new Promise(resolve => { server.close(resolve); });
  }));
});

async function speechServer(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

/** 24 kHz mono, as our speech server sends it. */
function tone(hz: number, seconds: number): Buffer {
  const pcm = Buffer.alloc(Math.round(24_000 * seconds) * 2);
  for (let sample = 0; sample < pcm.length / 2; sample += 1) {
    pcm.writeInt16LE(Math.round(9_000 * Math.sin((2 * Math.PI * hz * sample) / 24_000)), sample * 2);
  }
  return pcm;
}

/** A player that plays into a list of opus packets instead of a Discord call. */
function recordingPlayer(): { player: AudioPlayer; packets: Buffer[]; resources: AudioResource[] } {
  const player = createAudioPlayer({
    // As in DiscordVoiceRuntime; voice.test.ts checks it there.
    behaviors: { maxMissedFrames: MAX_REPLY_PAUSE_MS / 20, noSubscriber: NoSubscriberBehavior.Play },
  });
  const packets: Buffer[] = [];
  const resources: AudioResource[] = [];
  const play = player.play.bind(player);
  player.play = (resource) => { resources.push(resource); play(resource); };
  player.subscribe(fromPartial({
    state: { status: 'ready' },
    prepareAudioPacket: (packet: Buffer) => { packets.push(packet); },
    dispatchAudio: () => true,
    setSpeaking: () => true,
  }));
  return { player, packets, resources };
}

/** What Discord delivers while somebody speaks: 48 kHz stereo opus, and nothing once they stop. */
function encodeCall(speech: Buffer): Readable {
  const mono = createPcm16leMonoConverter({ sampleRateHz: 16_000, channels: 1 }, 48_000)(speech);
  const stereo = Buffer.alloc(mono.length * 2);
  for (let at = 0; at < stereo.length; at += 2) mono.copy(stereo, at, (at >> 2) * 2, (at >> 2) * 2 + 2);
  const frames = Array.from({ length: Math.floor(stereo.length / 3_840) },
    (_, index) => stereo.subarray(index * 3_840, (index + 1) * 3_840));
  return Readable.from(frames).pipe(new prism.opus.Encoder({ rate: 48_000, channels: 2, frameSize: 960 }));
}

async function decode(packets: Buffer[]): Promise<Buffer> {
  const decoder = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
  const pcm: Buffer[] = [];
  for await (const chunk of Readable.from(packets).pipe(decoder)) pcm.push(chunk as Buffer);
  return Buffer.concat(pcm);
}

/** How many times a second the left channel crosses zero upwards, and whether right is the same. */
function describeStereo(pcm: Buffer): { hz: number; seconds: number; same: boolean } {
  let crossings = 0;
  let same = true;
  let loud = 0;
  for (let at = 4; at + 3 < pcm.length; at += 4) {
    const left = pcm.readInt16LE(at);
    if (pcm.readInt16LE(at - 4) < 0 && left >= 0) crossings += 1;
    if (Math.abs(left - pcm.readInt16LE(at + 2)) > 300) same = false;
    if (Math.abs(left) > 1_500) loud = at;
  }
  const seconds = loud / 4 / 48_000;
  return { hz: crossings / seconds, seconds, same };
}

function voiceRuntime(player: AudioPlayer, overrides: Partial<VoiceTurnRuntimeContext> = {}): {
  runtime: VoiceTurnRuntimeContext; turn: ActiveVoiceTurn;
} {
  const turn = fromPartial<ActiveVoiceTurn>({
    token: Symbol('turn'),
    turnId: 'voice-turn-test',
    channel: { id: 'channel-1', guild: { id: 'guild-1' } },
    connection: { state: { status: 'ready' } },
    player,
    abortController: new AbortController(),
    sttSession: null,
    ttsSession: null,
  });
  const runtime: VoiceTurnRuntimeContext = fromPartial({
    eventBus: new EventBus(),
    targetUserId: 'user-1',
    config: {},
    reliabilityBudgets: resolveVoiceReliabilityBudgets(),
    securityLimits: DEFAULT_VOICE_SECURITY_LIMITS,
    player,
    activeTurn: turn,
    activeTurnId: turn.turnId,
    emitTurnObservation: async () => undefined,
    cancelTurnResources: async () => undefined,
    decodeOpusToPcmStream: (...args: Parameters<VoiceTurnRuntimeContext['decodeOpusToPcmStream']>) =>
      decodeOpusToPcmStream(runtime, ...args),
    playReadableAudio: (...args: Parameters<VoiceTurnRuntimeContext['playReadableAudio']>) =>
      playReadableAudio(runtime, ...args),
    ...overrides,
  });
  return { runtime, turn };
}

describe('Discord voice with our own speech server', () => {
  it('hears what somebody says in a call, down to the last word', async () => {
    const recordings: Buffer[] = [];
    const url = await speechServer((request, response) => {
      void (async () => {
        const form = await new Response(await bodyOf(request), {
          headers: { 'content-type': request.headers['content-type']! },
        }).formData();
        recordings.push(Buffer.from(await (form.get('file') as File).arrayBuffer()));
        response.end(JSON.stringify({ text: 'Hello there.', language: 'en' }));
      })();
    });
    const { runtime, turn } = voiceRuntime(recordingPlayer().player, {
      sttConnector: createSpeechServerSttConnector({ url, model: 'parakeet-test' }),
    });

    const heard = await transcribeOpusStream(
      runtime, encodeCall(mixToPcm(voice(1.5, -24), [])), turn,
    );

    expect(heard.transcript).toBe('Hello there.');
    expect(recordings).toHaveLength(1);
    expect(recordings[0]!.readUInt32LE(24)).toBe(16_000);
    expect((recordings[0]!.length - 44) / 32_000).toBeCloseTo(1.5, 1);
  });

  it.each([
    ['as a stream', 0],
    ['as one block after the stream failed', 1],
  ])('plays the 24 kHz PCM at its own pitch and length, without ffmpeg, %s', async (_name, failures) => {
    const speech = tone(440, 0.6);
    const formats: unknown[] = [];
    const url = await speechServer((request, response) => {
      void (async () => {
        formats.push(JSON.parse((await bodyOf(request)).toString()).response_format);
        if (formats.length <= failures) {
          response.writeHead(500).end();
          return;
        }
        response.writeHead(200, { 'content-type': 'audio/pcm', 'x-sample-rate': '24000' });
        // Cut inside a sample, as a network may.
        response.write(speech.subarray(0, 9_601));
        setTimeout(() => response.end(speech.subarray(9_601)), 20);
      })();
    });
    const connector = createSpeechServerTtsConnector({ url, model: 'omnivoice', voice: 'companion-default' });
    const { player, packets, resources } = recordingPlayer();
    const { runtime, turn } = voiceRuntime(player);

    await playWithTtsConnector(runtime, connector, 'Hello there.', turn);

    expect(formats).toEqual(Array(failures + 1).fill('pcm'));
    expect(resources.map(resource => resource.edges.map(edge => edge.type))).toEqual([[TransformerType.OpusEncoder]]);
    const heard = describeStereo(await decode(packets));
    expect(heard.same).toBe(true);
    expect(heard.hz).toBeGreaterThan(425);
    expect(heard.hz).toBeLessThan(455);
    expect(heard.seconds).toBeGreaterThan(0.55);
    expect(heard.seconds).toBeLessThan(0.65);
  });

  it('plays the whole reply when a sentence takes longer to make than the one before takes to play', async () => {
    const url = await speechServer((request, response) => {
      request.resume();
      response.writeHead(200, { 'content-type': 'audio/pcm', 'x-sample-rate': '24000' });
      response.write(tone(440, 0.3));
      setTimeout(() => response.end(tone(440, 0.3)), 900);
    });
    const { player, packets } = recordingPlayer();
    const { runtime, turn } = voiceRuntime(player);

    await playWithTtsConnector(
      runtime, createSpeechServerTtsConnector({ url, model: 'omnivoice', voice: 'v' }), 'Yes. That is a long story.', turn,
    );

    // 0.6 s are 30 packets. The player fills the gap with silence, which is three bytes each.
    expect(packets.filter(packet => packet.length > 3).length).toBeGreaterThan(27);
  });

  it('does not begin the reply again when the server dies after the first sentence', async () => {
    let requests = 0;
    const url = await speechServer((request, response) => {
      request.resume();
      requests += 1;
      response.writeHead(200, { 'content-type': 'audio/pcm', 'x-sample-rate': '24000' });
      response.write(tone(440, 0.6));
      setTimeout(() => response.destroy(), 100);
    });
    const { player, packets } = recordingPlayer();
    const { runtime, turn } = voiceRuntime(player);

    await expect(playWithTtsConnector(
      runtime, createSpeechServerTtsConnector({ url, model: 'omnivoice', voice: 'v' }), 'Yes. That is a long story.', turn,
    )).rejects.toMatchObject({ voiceStage: 'tts', voiceCode: 'VOICE_SPEECH_BROKE_OFF' });

    expect(requests).toBe(1);
    // What had arrived is heard to its end: 0.6 s are 30 packets.
    const heard = packets.filter(packet => packet.length > 3).length;
    expect(heard).toBeGreaterThan(27);
    expect(heard).toBeLessThan(33);
  });

  it('hears a turn of several minutes, and refuses one without end', async () => {
    const second = Buffer.alloc(48_000 * 4, 1);
    const hear = async (seconds: number): Promise<number> => {
      const { runtime, turn } = voiceRuntime(recordingPlayer().player, {
        securityLimits: resolveVoiceSecurityLimits({ maxPcmBytes: MAX_TURN_PCM_BYTES }),
        decodeOpusToPcmStream: () => Readable.from(Array<Buffer>(seconds).fill(second)),
        sttConnector: fromPartial({
          startStream: async () => {
            const over = Promise.withResolvers<void>();
            return {
              writeAudio: async () => undefined,
              endInput: async () => { over.resolve(); },
              cancel: async () => { over.resolve(); },
              transcripts: (async function* () {
                await over.promise;
                yield { type: 'final' as const, text: 'A long story.' };
              })(),
            };
          },
        }),
      });
      return (await transcribeOpusStream(runtime, Readable.from([]), turn)).pcmBytes / second.length;
    };

    await expect(hear(200)).resolves.toBe(200);
    await expect(hear(241)).rejects.toThrow('voice.pcm exceeds safety limit');
  });

  it('encodes a long reply while it plays, not all at once', async () => {
    const { player, packets, resources } = recordingPlayer();
    const { runtime, turn } = voiceRuntime(player);

    const playing = playReadableAudio(runtime, Readable.from(tone(440, 30)), turn, 24_000);
    await vi.waitFor(() => { expect(packets.length).toBeGreaterThan(2); });
    const encodedAhead = resources[0]!.playStream.readableLength;
    player.stop(true);
    await playing;

    // 30 seconds are 1,500 packets.
    expect(encodedAhead).toBeLessThan(100);
  });

  /** Runs a whole turn on what the call delivers, with 0.4 s for STT, and returns what was heard. */
  async function listenTo(call: Readable, overrides: Partial<VoiceTurnRuntimeContext> = {}): Promise<string> {
    const { runtime, turn } = voiceRuntime(recordingPlayer().player, {
      activeTurn: null,
      activeChannel: fromPartial({ id: 'channel-1', guild: { id: 'guild-1' } }),
      reliabilityBudgets: resolveVoiceReliabilityBudgets({ stt: { timeoutMs: 400 } }),
      ttsConnectors: [fromPartial({ id: 'speech_server' })],
      getHandler: () => null,
      transcribeOpusStream: (...args) => transcribeOpusStream(runtime, ...args),
      cancelTurnResources: cancelVoiceTurnResources,
      ...overrides,
    });
    Object.assign(runtime, { connection: { ...turn.connection, receiver: { subscribe: () => call } } });
    let heard = '';
    runtime.eventBus.on('channel.voice.transcript', ({ transcript }) => { heard = transcript; });
    await handleVoiceUtterance(runtime);
    return heard;
  }

  /** One packet every 20 ms, as in a live call. */
  async function* live(packets: Readable): AsyncGenerator<unknown> {
    for await (const packet of packets) {
      await new Promise(resolve => { setTimeout(resolve, 20); });
      yield packet;
    }
  }

  it('hears somebody out who talks for longer than transcribing may take', async () => {
    const url = await speechServer((request, response) => {
      request.resume();
      response.end(JSON.stringify({ text: 'A long story.' }));
    });

    const heard = await listenTo(Readable.from(live(encodeCall(mixToPcm(voice(1, -24), [])))), {
      sttConnector: createSpeechServerSttConnector({ url, model: 'parakeet-test' }),
    });

    expect(heard).toBe('A long story.');
  });

  it('gives transcribing its whole time after the last sound, and no more', async () => {
    const url = await speechServer(request => { request.resume(); });
    const started = performance.now();

    await expect(listenTo(Readable.from(live(encodeCall(mixToPcm(voice(1, -24), [])))), {
      sttConnector: createSpeechServerSttConnector({ url, model: 'parakeet-test' }),
    })).rejects.toThrow('stt stage exceeded timeout budget (400ms)');

    expect(performance.now() - started).toBeGreaterThan(1_300);
  });

  it('does not wait for ever for a call that delivers nothing', async () => {
    await expect(listenTo(new Readable({ read: () => undefined }), {
      sttConnector: fromPartial({ id: 'speech_server' }),
    })).rejects.toThrow('stt stage exceeded timeout budget (400ms)');
  });

  it('reports a failed transcription instead of listening again to a call that has moved on', async () => {
    const transcribeOpusStream = vi.fn()
      .mockRejectedValueOnce(new Error('Speech server STT timed out'))
      .mockResolvedValue({ transcript: '', pcmBytes: 0 });

    await expect(listenTo(new Readable({ read: () => undefined }), {
      sttConnector: fromPartial({ id: 'speech_server' }),
      transcribeOpusStream,
    })).rejects.toThrow('Speech server STT timed out');
    expect(transcribeOpusStream).toHaveBeenCalledTimes(1);
  });
});
