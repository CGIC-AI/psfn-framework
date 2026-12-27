import { once } from 'node:events';
import { createServer } from 'node:http';

export const SPOKEN_RATE_HZ = 24_000;
/** How long this server speaks one written character. */
export const SPOKEN_MS_PER_CHARACTER = 10;

/**
 * Our own speech server as the gateway meets it over HTTP: recordings in and a
 * text out, a text in and raw PCM out. A test decides what it hears and how
 * long it takes.
 */
export async function startFakeSpeechServer() {
  const spoken: string[] = [];
  const voices: string[] = [];
  const abandoned: string[] = [];
  const recordings: number[] = [];
  const state = {
    hears: 'What did you dream about?',
    speechStatus: 200,
    transcriptStatus: 200,
    speechDelayMs: (_text: string): number => 0,
    transcriptDelayMs: 0,
  };
  const server = createServer((request, response) => {
    void (async () => {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(part as Buffer);
      const body = Buffer.concat(parts);
      if (request.url === '/v1/audio/transcriptions') {
        // A subsequent utterance can change the fixture as soon as its caller
        // sees this recording. Keep this response tied to the original audio.
        const { hears, transcriptStatus, transcriptDelayMs } = state;
        recordings.push(body.byteLength);
        await new Promise(resolve => setTimeout(resolve, transcriptDelayMs));
        response.writeHead(transcriptStatus, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ text: hears }));
        return;
      }
      const { input, voice } = JSON.parse(body.toString()) as { input: string; voice: string };
      spoken.push(input);
      voices.push(voice);
      response.once('close', () => { if (!response.writableFinished) abandoned.push(input); });
      await new Promise(resolve => setTimeout(resolve, state.speechDelayMs(input)));
      if (response.destroyed) return;
      const samples = Math.round((input.length * SPOKEN_MS_PER_CHARACTER * SPOKEN_RATE_HZ) / 1_000);
      const pcm = Buffer.alloc(samples * 2);
      for (let index = 0; index < samples; index += 1) {
        pcm.writeInt16LE(Math.round(9_000 * Math.sin((2 * Math.PI * 220 * index) / SPOKEN_RATE_HZ)), index * 2);
      }
      response.writeHead(state.speechStatus, {
        'content-type': 'audio/pcm', 'x-sample-rate': String(SPOKEN_RATE_HZ),
      });
      response.end(pcm);
    })().catch(() => { response.destroy(); });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test port was not allocated');
  return {
    state,
    /** Every sentence it was asked to speak. */
    spoken,
    /** The voice of each of them. */
    voices,
    /** The ones whose request was cancelled before it had answered. */
    abandoned,
    recordings,
    /** The settings of a gateway that hears and speaks through this server. */
    settings: {
      sttProvider: 'speech_server',
      ttsProvider: 'speech_server',
      speechServerUrl: `http://127.0.0.1:${address.port}`,
      speechServerSttModel: 'parakeet',
      speechServerTtsModel: 'omnivoice',
      speechServerVoice: 'synthetic-voice',
      voiceReplySegmenter: { minSegmentLength: 24, maxBufferLength: 240 },
    },
    close: async (): Promise<void> => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

export type FakeSpeechServer = Awaited<ReturnType<typeof startFakeSpeechServer>>;
