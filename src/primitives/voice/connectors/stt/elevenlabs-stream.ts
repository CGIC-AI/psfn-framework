import { isRecord } from '../../../../shared/utils/types.js';
import { createPcm16leMonoConverter } from '../../audio.js';
import { DEFAULT_VOICE_RELIABILITY_BUDGETS } from '../../policy/reliability.js';
import { DEFAULT_VOICE_SECURITY_LIMITS } from '../../policy/security.js';
import { SpeechTurnDetector, TURN_SAMPLE_RATE_HZ } from './speech-turn-detector.js';
import { TranscriptQueue } from './transcript-queue.js';
import type { StreamingSttConnector } from './types.js';

export interface ElevenLabsStreamingSttConfig {
  apiKey: string;
  model: string;
  endpointBase: string;
}

const SECOND_BYTES = TURN_SAMPLE_RATE_HZ * 2;
const MESSAGE_BYTES = SECOND_BYTES / 10;
/** Scribe has this long to start the session, and to answer each commit. */
const ANSWER_MS = DEFAULT_VOICE_RELIABILITY_BUDGETS.ingest.timeoutMs;
/** Scribe hangs up on a commit of less audio than this. */
const SHORTEST_SEGMENT_BYTES = (SECOND_BYTES * 3) / 10;
/**
 * After about 36 s Scribe commits on its own, and that answer would pass for the
 * answer to a commit of ours. So we commit first, and early while nobody speaks.
 */
const LONGEST_SEGMENT_BYTES = SECOND_BYTES * 30;
const LONGEST_SILENCE_BYTES = SECOND_BYTES * 10;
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
    commit_strategy: 'manual',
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
 * ElevenLabs Scribe over its realtime socket. We commit in the pause after each
 * turn, and Scribe answers every commit with one committed transcript: the end of
 * an utterance. Counting those answers tells us when nothing is missing. Scribe
 * can find the pauses itself, but then nobody knows how many answers are to come.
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
      const detector = new SpeechTurnDetector();
      let unsent = Buffer.alloc(0);
      let uncommittedBytes = 0;
      let unansweredCommits = 0;
      let guessed = false;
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
      const awaitAnswer = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          stop(new Error(`ElevenLabs STT timed out after ${ANSWER_MS / 1_000} s`));
        }, ANSWER_MS);
      };
      const send = (audio: Buffer, commit = false): void => {
        uncommittedBytes += audio.length;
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
      const commit = (): void => {
        uncommittedBytes = 0;
        unansweredCommits += 1;
        if (unansweredCommits === 1) awaitAnswer();
        send(Buffer.alloc(0), true);
      };

      signal?.addEventListener('abort', cancel, { once: true });
      awaitAnswer();

      socket.addEventListener('close', ({ code }) => {
        stop(new Error(`ElevenLabs STT connection closed (${code})`));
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
          if (text && stream.interimResults !== false) {
            guessed = true;
            transcripts.push({ type: 'partial', text });
          }
        } else if (type === 'committed_transcript') {
          if (text) transcripts.push({ type: 'final', text, utteranceFinal: true });
          // What was heard before turned out not to be words.
          else if (guessed) transcripts.push({ type: 'partial', text });
          guessed = false;
          unansweredCommits = Math.max(0, unansweredCommits - 1);
          if (unansweredCommits > 0) awaitAnswer();
          else if (ended) stop();
          else clearTimeout(timer);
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
          while (unsent.length >= MESSAGE_BYTES) {
            const audio = unsent.subarray(0, MESSAGE_BYTES);
            unsent = unsent.subarray(MESSAGE_BYTES);
            const turnEnded = detector.push(audio).some(piece => piece.endsTurn);
            const longest = detector.speaking ? LONGEST_SEGMENT_BYTES : LONGEST_SILENCE_BYTES;
            // Before this audio, not after it: a word that begins here stays whole.
            if (uncommittedBytes >= (turnEnded ? SHORTEST_SEGMENT_BYTES : longest)) commit();
            send(audio);
          }
        },
        endInput: async () => {
          if (ended || stopped) return;
          ended = true;
          const lastWords = [...detector.push(unsent), ...detector.flush()];
          if (unsent.length > 0) send(unsent);
          const missing = SHORTEST_SEGMENT_BYTES - uncommittedBytes;
          if (lastWords.length > 0 && missing > 0) send(Buffer.alloc(missing));
          // Without words we still ask: Scribe may have heard what we did not.
          if (uncommittedBytes >= SHORTEST_SEGMENT_BYTES) commit();
          else if (unansweredCommits === 0) stop();
        },
        cancel: async () => stop(),
      };
    },
  };
}
