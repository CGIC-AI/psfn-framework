import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { GatewayCompanionUiAudioIngress } from '../../boundary/gateway/companion-ui-audio-ingress.js';
import { createRuntimeVoiceSttConnector } from '../../channels/backplane/voice-provider-runtime.js';
import { mixToPcm, roomNoise, voice } from '../../primitives/voice/connectors/stt/generated-audio.test-support.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';

// The browser's microphone, through the real ingress, to the provider the owner chose.

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close()));
});

async function openMicrophone(config: Partial<SubstrateConfig>) {
  const heard = { onPartial: vi.fn(), onUtterance: vi.fn(async () => undefined), onError: vi.fn() };
  const session = await new GatewayCompanionUiAudioIngress({
    createConnector: () => createRuntimeVoiceSttConnector(fromPartial(config))!.connector,
    maxFrameBytes: 262_144,
    maxPendingUtterances: 4,
    maxTranscriptBytes: 4_000,
  }).start({ companionId: '11111111-1111-4111-8111-111111111111', ...heard });
  const speak = async (pcm: Buffer): Promise<void> => {
    for (let at = 0; at < pcm.length; at += 3_200) await session.writePcm(pcm.subarray(at, at + 3_200));
  };
  return { ...heard, session, speak };
}

const twoTurns = (): Buffer => mixToPcm(roomNoise(5.5, -62), [[0.8, voice(1, -24)], [3, voice(1.2, -24)]]);

async function speechServer(answer: (request: number) => [status: number, body: string]): Promise<string> {
  let requests = 0;
  const server = createServer((request, response) => {
    request.resume().on('end', () => {
      const [status, body] = answer(requests);
      requests += 1;
      response.writeHead(status).end(body);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  closers.push(() => {
    server.closeAllConnections();
    return new Promise(resolve => { server.close(resolve); });
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('companion microphone', () => {
  it('turns each pause into one utterance with our own speech server', async () => {
    const url = await speechServer(request => [200, JSON.stringify({ text: ['Are you there?', 'Good morning.'][request] })]);
    const microphone = await openMicrophone({
      sttProvider: 'speech_server', speechServerUrl: url, speechServerSttModel: 'parakeet-test',
    });

    await microphone.speak(twoTurns());
    // Without a stop: the browser keeps the microphone open between turns.
    await vi.waitFor(() => expect(microphone.onUtterance.mock.calls).toEqual([['Are you there?'], ['Good morning.']]));
    await microphone.session.stop('test complete');

    expect(microphone.onUtterance).toHaveBeenCalledTimes(2);
    expect(microphone.onError).not.toHaveBeenCalled();
  });

  it('says that the speech server failed, without what it answered', async () => {
    const url = await speechServer(() => [500, 'a page that repeats what was said']);
    const microphone = await openMicrophone({
      sttProvider: 'speech_server', speechServerUrl: url, speechServerSttModel: 'parakeet-test',
    });

    await microphone.speak(twoTurns()).catch(() => undefined);
    await vi.waitFor(() => expect(microphone.onError).toHaveBeenCalledOnce(), 5_000);

    expect(microphone.onError.mock.calls[0]![0]).toEqual(new Error('Speech server answered HTTP 500'));
    expect(microphone.onUtterance).not.toHaveBeenCalled();
  });

  it('turns each committed Scribe transcript into one utterance', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    closers.push(() => {
      server.clients.forEach(client => { client.terminate(); });
      return new Promise(resolve => { server.close(resolve); });
    });
    server.on('connection', socket => {
      const say = (message_type: string, text?: string): void => socket.send(JSON.stringify({ message_type, text }));
      const texts = ['Are you there?', 'Good morning.'];
      say('session_started');
      socket.once('message', () => say('partial_transcript', 'Are you'));
      socket.on('message', data => {
        const { commit } = JSON.parse(String(data)) as { commit: boolean };
        if (commit) say('committed_transcript', texts.shift());
      });
    });
    const microphone = await openMicrophone({
      sttProvider: 'elevenlabs', elevenLabsApiKey: 'invented-elevenlabs-key', elevenLabsSttModelId: 'scribe-test',
      elevenLabsEndpointBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    });

    await microphone.speak(twoTurns());
    await vi.waitFor(() => expect(microphone.onUtterance.mock.calls).toEqual([['Are you there?'], ['Good morning.']]));
    await microphone.session.cancel('test complete');

    expect(microphone.onPartial).toHaveBeenCalledWith('Are you');
    expect(microphone.onError).not.toHaveBeenCalled();
  });
});
