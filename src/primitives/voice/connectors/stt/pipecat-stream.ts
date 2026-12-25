import { isRecord } from '../../../../shared/utils/types.js';
import { createPcm16leMonoConverter } from '../../audio.js';
import { DEFAULT_VOICE_RELIABILITY_BUDGETS } from '../../policy/reliability.js';
import { DEFAULT_VOICE_SECURITY_LIMITS } from '../../policy/security.js';
import { speechServerAddress, speechServerAuthorization, type SpeechServerConfig } from '../speech-server.js';
import { TURN_SAMPLE_RATE_HZ } from './speech-turn-detector.js';
import { TranscriptQueue } from './transcript-queue.js';
import type { StreamingSttConnector, SttTranscriptChunk } from './types.js';

/** The server has this long to accept the stream, and to write down the last words after its end. */
const ANSWER_MS = DEFAULT_VOICE_RELIABILITY_BUDGETS.stt.timeoutMs;
/** Pipecat writes down each stretch of speech between two pauses; more than this unread means nobody reads. */
const UNREAD_TRANSCRIPTS = 256;
/** A transcript is short; escaped as JSON it can take several times its size. */
const MESSAGE_CHARS = DEFAULT_VOICE_SECURITY_LIMITS.maxTranscriptChars * 8;

type ServerMessage = SttTranscriptChunk | { type: 'error' };

function readMessage(data: unknown): ServerMessage | null {
  if (typeof data !== 'string' || data.length > MESSAGE_CHARS) return null;
  let message: unknown;
  try {
    message = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(message)) return null;
  const { type, text, startMs, endMs } = message;
  if (type === 'error') return { type };
  if (typeof text !== 'string') return null;
  if (type === 'partial') return { type, text };
  if (type !== 'final') return null;
  return {
    type,
    text,
    utteranceFinal: true,
    ...(typeof startMs === 'number' && typeof endMs === 'number' ? { startMs, endMs } : {}),
  };
}

function openSocket(config: SpeechServerConfig, language?: string): WebSocket {
  // Node's WebSocket sends headers and never follows a redirect; the DOM type knows no headers.
  const NodeWebSocket = WebSocket as unknown as
    new (url: string, init: { headers: Record<string, string> }) => WebSocket;
  const address = speechServerAddress(config.url).replace(/^http/, 'ws');
  const query = language ? `?${new URLSearchParams({ language })}` : '';
  return new NodeWebSocket(`${address}/v1/listen${query}`, { headers: speechServerAuthorization(config) });
}

/**
 * The operator's speech server with Pipecat in front of its transcription.
 * Pipecat finds the voice and judges by its sound whether the person has
 * finished or only hesitates, so the gateway sends the microphone as it is and
 * gets back turns.
 */
export function createPipecatSttConnector(config: SpeechServerConfig): StreamingSttConnector {
  return {
    id: 'pipecat',
    startStream: async (stream, signal) => {
      if (stream.encoding !== 'pcm_s16le') {
        throw new Error(`Pipecat takes PCM16 audio, not ${stream.encoding}`);
      }
      const abandoned = new Error('Pipecat stream aborted before it started');
      if (signal?.aborted) throw abandoned;

      const toMono = createPcm16leMonoConverter(stream, TURN_SAMPLE_RATE_HZ);
      const transcripts = new TranscriptQueue(UNREAD_TRANSCRIPTS, 'fail');
      const started = Promise.withResolvers<void>();
      const socket = openSocket(config, stream.language);
      let ended = false;
      let stopped = false;

      const stop = (failure?: Error): void => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        if (failure) transcripts.fail(failure);
        else transcripts.close();
        started.reject(failure ?? abandoned);
        socket.close(1000);
      };
      const cancel = (): void => stop();
      const awaitAnswer = (): NodeJS.Timeout => setTimeout(() => {
        stop(new Error(`Pipecat timed out after ${ANSWER_MS / 1_000} s`));
      }, ANSWER_MS);
      let timer = awaitAnswer();

      signal?.addEventListener('abort', cancel, { once: true });
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        started.resolve();
      });
      socket.addEventListener('close', ({ code }) => {
        stop(ended && code === 1000 ? undefined : new Error(`Pipecat connection closed (${code})`));
      });
      socket.addEventListener('message', ({ data }) => {
        if (stopped) return;
        const message = readMessage(data);
        if (!message) stop(new Error('Pipecat sent an unreadable message'));
        else if (message.type === 'error') stop(new Error('Pipecat could not write down the speech'));
        else if (message.type === 'final' || stream.interimResults !== false) transcripts.push(message);
      });

      await started.promise;
      return {
        transcripts,
        writeAudio: async (chunk) => {
          if (ended || stopped) throw new Error('Pipecat stream is closed');
          socket.send(toMono(chunk));
          if (socket.bufferedAmount > DEFAULT_VOICE_SECURITY_LIMITS.maxPcmBytes) {
            const behind = new Error('Pipecat fell behind the audio');
            stop(behind);
            throw behind;
          }
        },
        endInput: async () => {
          if (ended || stopped) return;
          ended = true;
          timer = awaitAnswer();
          socket.send('{"type":"end"}');
        },
        cancel: async () => stop(),
      };
    },
  };
}
