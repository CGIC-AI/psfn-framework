import { combineAbortSignal } from '../../../../shared/utils/abort-signal.js';
import { toError } from '../../../../shared/utils/errors.js';
import { createPcm16leMonoConverter, createWavFromPcm16le } from '../../audio.js';
import { runWithVoiceStageBudget } from '../../policy/reliability.js';
import { DEFAULT_VOICE_SECURITY_LIMITS } from '../../policy/security.js';
import {
  SpeechTurnDetector,
  TURN_PIECE_BYTES,
  TURN_SAMPLE_RATE_HZ,
  type SpeechPiece,
} from './speech-turn-detector.js';
import type { StreamingSttConnector, SttTranscriptChunk } from './types.js';

export interface BatchSttConnectorConfig {
  id: string;
  /** Transcribes one short recording. Noise without words gives an empty text. */
  transcribe(wav: Buffer, options: { language?: string; signal: AbortSignal }): Promise<string>;
}

/** Recordings that may wait for their text: together one voice turn's worth of audio. */
const WAITING_PIECES = Math.floor(DEFAULT_VOICE_SECURITY_LIMITS.maxPcmBytes / TURN_PIECE_BYTES);

interface WaitingPiece extends Omit<SpeechPiece, 'pcm'> {
  text?: string;
  failure?: Error;
}

function extendTurn(turn: SttTranscriptChunk | null, piece: WaitingPiece, text: string): SttTranscriptChunk {
  return {
    type: 'final',
    text: turn ? `${turn.text} ${text}` : text,
    utteranceFinal: true,
    startMs: turn?.startMs ?? piece.startMs,
    endMs: piece.endMs,
  };
}

/**
 * Makes a speech-to-text server that only takes whole recordings look like a
 * streaming provider. It finds the turns itself, transcribes each as soon as it
 * ends, and gives one final transcript per turn, in the order they were spoken.
 * With `earlyWords` it also transcribes the beginning of each turn on its own.
 */
export function createBatchSttConnector(config: BatchSttConnectorConfig): StreamingSttConnector {
  return {
    id: config.id,
    startStream: async (stream, signal) => {
      if (stream.encoding !== 'pcm_s16le') {
        throw new Error(`STT provider "${config.id}" takes PCM16 audio, not ${stream.encoding}`);
      }

      const controller = new AbortController();
      const stopped = combineAbortSignal(signal, controller.signal)!;
      const toMono = createPcm16leMonoConverter(stream, TURN_SAMPLE_RATE_HZ);
      const detector = new SpeechTurnDetector();
      const waiting: WaitingPiece[] = [];
      /** Recordings made so far, and how many of them have been handed over. */
      let made = 0;
      let given = 0;
      /** The first words of the turn whose recording is number `piece`. */
      let opening: { piece: number; text: string } | null = null;
      let overflow: Error | null = null;
      let ended = false;
      let wake = (): void => undefined;
      stopped.addEventListener('abort', () => {
        waiting.length = 0;
        wake();
      }, { once: true });

      const ask = (pcm: Buffer): Promise<string> => {
        const wav = createWavFromPcm16le(pcm, TURN_SAMPLE_RATE_HZ, 1);
        return runWithVoiceStageBudget({
          stage: 'stt',
          signal: stopped,
          task: attempt => config.transcribe(wav, { language: stream.language, signal: attempt }),
        });
      };
      const transcribe = ({ pcm, ...timing }: SpeechPiece): void => {
        if (stopped.aborted) return;
        if (waiting.length >= WAITING_PIECES) {
          overflow = new Error(
            `STT provider "${config.id}" fell behind: ${WAITING_PIECES} recordings are waiting for their text`,
          );
          controller.abort();
          return;
        }
        const piece: WaitingPiece = timing;
        waiting.push(piece);
        made += 1;
        void ask(pcm).then(
          text => { piece.text = text.trim(); },
          error => { piece.failure = toError(error); },
        ).finally(() => wake());
      };

      const transcribeOpening = (): void => {
        const pcm = detector.opening();
        if (!pcm) return;
        const piece = made;
        void ask(pcm).then(text => {
          if (!text.trim()) return;
          opening = { piece, text: text.trim() };
          wake();
        }, () => {
          // The recording of the whole turn follows, and decides whether the service still works.
        });
      };

      async function* transcripts(): AsyncGenerator<SttTranscriptChunk> {
        let turn: SttTranscriptChunk | null = null;
        let opened = -1;
        try {
          for (;;) {
            if (overflow) throw overflow;
            if (stopped.aborted) return;
            if (opening && given >= opening.piece) {
              const { piece, text } = opening;
              opening = null;
              if (given > piece) continue;
              opened = piece;
              yield { type: 'partial', text };
              continue;
            }
            const piece = waiting[0];
            if (piece?.failure) throw piece.failure;
            if (piece?.text === undefined) {
              if (!piece && ended) return;
              await new Promise<void>(resolve => { wake = resolve; });
              continue;
            }
            waiting.shift();
            const retracted = opened === given && !piece.text;
            given += 1;

            if (piece.text) {
              let longer = extendTurn(turn, piece, piece.text);
              if (turn && Buffer.byteLength(longer.text) > DEFAULT_VOICE_SECURITY_LIMITS.maxTranscriptChars) {
                // Consumers refuse a longer transcript; hand over what fits.
                yield turn;
                longer = extendTurn(null, piece, piece.text);
              }
              turn = longer;
            }
            if (!turn) {
              if (retracted) yield { type: 'partial', text: '' };
              continue;
            }
            if (piece.endsTurn) {
              yield turn;
              turn = null;
            } else if (stream.interimResults !== false) {
              yield { type: 'partial', text: turn.text };
            }
          }
        } finally {
          // Failed, finished, or nobody reads on: no request may outlive this.
          controller.abort();
        }
      }

      return {
        transcripts: transcripts(),
        writeAudio: async (chunk) => {
          if (ended || stopped.aborted) {
            throw new Error(`STT provider "${config.id}" stream is closed`);
          }
          detector.push(toMono(chunk)).forEach(transcribe);
          if (stream.earlyWords) transcribeOpening();
        },
        endInput: async () => {
          if (ended || stopped.aborted) return;
          ended = true;
          detector.flush().forEach(transcribe);
          wake();
        },
        cancel: async () => { controller.abort(); },
      };
    },
  };
}
