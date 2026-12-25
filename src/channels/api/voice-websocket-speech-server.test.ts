import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPcm16leMonoConverter } from '../../primitives/voice/audio.js';
import { mixToPcm, roomNoise, voice } from '../../primitives/voice/connectors/stt/generated-audio.test-support.js';
import { parseVoiceWireFrame, serializeVoiceWireFrame } from '../../primitives/voice/transports/websocket/serializer.js';
import {
  VOICE_WIRE_PROTOCOL,
  type VoiceWireFrame,
  type VoiceWireTransportData,
} from '../../primitives/voice/transports/websocket/types.js';
import { createApiVoiceWebSocketRuntime } from './voice-websocket-runtime.js';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => {
    server.closeAllConnections();
    return new Promise(resolve => { server.close(resolve); });
  }));
});

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

describe('voice websocket with our own speech server', () => {
  it('hears two turns in one session and answers in the PCM it announced', async () => {
    const speech = Buffer.from(Int16Array.from({ length: 2_400 }, (_, index) => index).buffer);
    const spoken: unknown[] = [];
    let recordings = 0;
    const server = createServer((request, response) => {
      void (async () => {
        const body = await bodyOf(request);
        if (request.url === '/v1/audio/speech') {
          spoken.push(JSON.parse(body.toString()));
          response.writeHead(200, { 'content-type': 'audio/pcm', 'x-sample-rate': '24000' }).end(speech);
          return;
        }
        recordings += 1;
        response.end(JSON.stringify({ text: ['Are you there?', 'Good morning.'][recordings - 1] }));
      })();
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const handleAssistantTurn = vi.fn(async (_turn: { transcript: string }) => ({ text: 'I am here.' }));
    const runtime = createApiVoiceWebSocketRuntime({
      config: fromPartial({
        sttProvider: 'speech_server',
        ttsProvider: 'speech_server',
        speechServerUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        speechServerSttModel: 'parakeet-test',
        speechServerTtsModel: 'omnivoice',
        speechServerVoice: 'companion-default',
        voiceReplySegmenter: { minSegmentLength: 24, maxBufferLength: 240 },
      }),
      handleAssistantTurn,
    })!;

    const frames: VoiceWireFrame[] = [];
    let receive = (_data: VoiceWireTransportData): void => undefined;
    runtime.attach({
      id: 'connection-1',
      send: data => { frames.push(parseVoiceWireFrame(data, runtime.maxFrameBytes)); },
      close: () => undefined,
      onMessage: handler => { receive = handler; return () => undefined; },
      onClose: () => () => undefined,
    }, fromPartial({ request: {}, principal: {} }));
    const say = async (frame: Record<string, unknown>, acknowledged: number): Promise<void> => {
      receive(serializeVoiceWireFrame(fromPartial({ wire: VOICE_WIRE_PROTOCOL, sessionId: 'voice-1', ...frame })));
      await vi.waitFor(() => {
        expect(frames.filter(({ type }) => type === 'ack')).toHaveLength(acknowledged);
      }, 5_000);
    };

    const microphone = createPcm16leMonoConverter({ sampleRateHz: 16_000, channels: 1 }, 48_000)(
      mixToPcm(roomNoise(5, -62), [[0.8, voice(1, -24)], [3, voice(1.2, -24)]]),
    );
    await say({ type: 'session.start' }, 1);
    let acknowledged = 1;
    for (let at = 0; at < microphone.length; at += 96_000) {
      acknowledged += 1;
      await say({ type: 'audio.chunk', seq: acknowledged, audio: microphone.subarray(at, at + 96_000) }, acknowledged);
    }
    await say({ type: 'session.end' }, acknowledged + 1);
    await runtime.stop();

    expect(frames[0]).toMatchObject({
      type: 'ack', ackType: 'session.start', playback: { encoding: 'pcm_s16le', sampleRateHz: 24_000 },
    });
    expect(handleAssistantTurn.mock.calls[0]![0].transcript).toBe('Are you there? Good morning.');
    expect(spoken).toMatchObject([{ input: 'I am here.', voice: 'companion-default', response_format: 'pcm' }]);
    const playback = frames.flatMap(frame => frame.type === 'playback.chunk' ? [frame.audio] : []);
    expect(Buffer.concat(playback).equals(speech)).toBe(true);
  });
});
