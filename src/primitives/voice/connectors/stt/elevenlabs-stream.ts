import { createComponentLogger } from '../../../../shared/logger.js';
import { isRecord } from '../../../../shared/utils/types.js';
import { createPcm16leMonoConverter } from '../../audio.js';
import { DEFAULT_VOICE_RELIABILITY_BUDGETS } from '../../policy/reliability.js';
import { DEFAULT_VOICE_SECURITY_LIMITS } from '../../policy/security.js';
import { TURN_PAUSE_MS, TURN_SAMPLE_RATE_HZ } from './speech-turn-detector.js';
import { TranscriptQueue } from './transcript-queue.js';
import type { StreamingSttConnector } from './types.js';

const log = createComponentLogger('ElevenLabsStreamingSttConnector');

export interface ElevenLabsStreamingSttConfig {
  apiKey: string;
  model: string;
  endpointBase: string;
}

const SECOND_BYTES = TURN_SAMPLE_RATE_HZ * 2;
/** Scribe has this long to start the session, and later to answer the last commit. */
const ANSWER_MS = DEFAULT_VOICE_RELIABILITY_BUDGETS.ingest.timeoutMs;
/**
 * Scribe ends turns on its own, so the first answer after the last commit may
 * belong to the turn before. The other one follows within this time.
 */
const NEXT_ANSWER_MS = 300;
/** Scribe says something about once per second of audio; keep one voice turn's worth for a slow reader. */
const UNREAD_ANSWERS = Math.floor(DEFAULT_VOICE_SECURITY_LIMITS.maxPcmBytes / SECOND_BYTES);
/** A transcript is short; escaped as JSON it can take several times its size. */
const MESSAGE_CHARS = DEFAULT_VOICE_SECURITY_LIMITS.maxTranscriptChars * 8;

function openSocket(config: ElevenLabsStreamingSttConfig, language?: string): WebSocket {
  // Node's WebSocket sends headers and never follows a redirect; the DOM type knows no headers.
  const NodeWebSocket = WebSocket as unknown as
    new (url: string, init: { headers: Record<string, string> }) => WebSocket;
  const query = new URLSearchParams({
    model_id: config.model,
    audio_format: `pcm_${TURN_SAMPLE_RATE_HZ}`,
    commit_strategy: 'vad',
    vad_silence_threshold_secs: String(TURN_PAUSE_MS / 1_000),
    ...(language ? { language_code: language } : {}),
  });
  const base = config.endpointBase.replace(/^http/, 'ws').replace(/\/+$/, '');
  try {
    return new NodeWebSocket(`${base}/speech-to-text/realtime?${query}`, {
      headers: { 'xi-api-key': config.apiKey },
    });
  } catch {
    // The original error quotes the key.
    throw new Error('ElevenLabs STT could not connect: check ELEVENLABS_API_KEY and elevenLabsEndpointBase');
  }
}

function readMessage(data: unknown): Record<string, unknown> | null {
  if (typeof data !== 'string' || data.length > MESSAGE_CHARS) return null;
  try {
    const message: unknown = JSON.parse(data);
    return isRecord(message) ? message : null;
  } catch {
    return null;
  }
}

/**
 * ElevenLabs Scribe over its realtime socket. Scribe hears the pauses itself: a
 * committed transcript is the end of an utterance.
 * https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime
 */
export function createElevenLabsStreamingSttConnector(config: ElevenLabsStreamingSttConfig): StreamingSttConnector {
  return {
    id: 'elevenlabs',
    startStream: async (stream, signal) => {
      if (stream.encoding !== 'pcm_s16le') {
        throw new Error(`ElevenLabs STT takes PCM16 audio, not ${stream.encoding}`);
      }
      const abandoned = new Error('ElevenLabs STT stream aborted before it started');
      if (signal?.aborted) throw abandoned;

      const toMono = createPcm16leMonoConverter(stream, TURN_SAMPLE_RATE_HZ);
      const transcripts = new TranscriptQueue(UNREAD_ANSWERS, 'fail');
      const started = Promise.withResolvers<void>();
      const socket = openSocket(config, stream.language);
      let unsent = Buffer.alloc(0);
      let ended = false;
      let stopped = false;
      let timer: NodeJS.Timeout | undefined;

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
      const after = (delayMs: number, act: () => void): void => {
        clearTimeout(timer);
        timer = setTimeout(act, delayMs);
      };
      const send = (audio: Buffer, commit: boolean): void => {
        socket.send(JSON.stringify({
          message_type: 'input_audio_chunk',
          audio_base_64: audio.toString('base64'),
          commit,
          sample_rate: TURN_SAMPLE_RATE_HZ,
        }));
        if (socket.bufferedAmount > DEFAULT_VOICE_SECURITY_LIMITS.maxPcmBytes) {
          stop(new Error('ElevenLabs STT fell behind the audio'));
        }
      };

      signal?.addEventListener('abort', cancel, { once: true });
      after(ANSWER_MS, () => stop(new Error(`ElevenLabs STT timed out after ${ANSWER_MS / 1_000} s`)));

      socket.addEventListener('close', ({ code }) => {
        stop(ended ? undefined : new Error(`ElevenLabs STT connection closed (${code})`));
      });
      socket.addEventListener('message', ({ data }) => {
        if (stopped) return;
        const message = readMessage(data);
        if (!message) {
          stop(new Error('ElevenLabs STT sent an unreadable message'));
          return;
        }
        const { message_type: type } = message;
        const text = typeof message.text === 'string' ? message.text.trim() : '';
        if (type === 'session_started') {
          clearTimeout(timer);
          started.resolve();
        } else if (type === 'partial_transcript') {
          if (text && stream.interimResults !== false) transcripts.push({ type: 'partial', text });
        } else if (type === 'committed_transcript') {
          if (text) transcripts.push({ type: 'final', text, utteranceFinal: true });
          if (ended) after(NEXT_ANSWER_MS, stop);
        } else if (type === 'commit_throttled' && ended) {
          after(NEXT_ANSWER_MS, stop);
        } else if ('error' in message) {
          // The rest of the message may repeat what was said.
          stop(new Error(`ElevenLabs STT failed: ${String(type).slice(0, 40)}`));
        }
      });

      await started.promise;
      return {
        transcripts,
        writeAudio: async (chunk) => {
          if (ended || stopped) throw new Error('ElevenLabs STT stream is closed');
          unsent = Buffer.concat([unsent, toMono(chunk)]);
          while (unsent.length >= SECOND_BYTES / 10) {
            send(unsent.subarray(0, SECOND_BYTES), false);
            unsent = unsent.subarray(SECOND_BYTES);
          }
        },
        endInput: async () => {
          if (ended || stopped) return;
          ended = true;
          after(ANSWER_MS, () => {
            log.warn('Scribe did not answer the last commit; its text may be missing');
            stop();
          });
          send(unsent, true);
        },
        cancel: async () => stop(),
      };
    },
  };
}
