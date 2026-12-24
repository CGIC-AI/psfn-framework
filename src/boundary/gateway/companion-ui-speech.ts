import { createWavFromPcm16le } from '../../primitives/voice/audio.js';
import type { StreamingTtsConnector } from '../../primitives/voice/connectors/tts/types.js';
import { runWithVoiceStageBudget } from '../../primitives/voice/policy/reliability.js';
import { DEFAULT_VOICE_SECURITY_LIMITS, validateTtsInputText } from '../../primitives/voice/policy/security.js';
import { createReplySegmenter } from '../../primitives/voice/reply-stream/segmenter.js';
import type { SegmenterConfig } from '../../primitives/voice/reply-stream/types.js';
import { spokenText } from '../../primitives/voice/spoken-text.js';
import { createComponentLogger } from '../../shared/logger.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import { isObjectRecord as isRecord } from '../../shared/utils/types.js';

const log = createComponentLogger('CompanionUiSpeech');

/** Sentences made ready behind the one she is saying. An interruption throws them away. */
const CLIPS_AHEAD = 2;
/** Requests at the provider at once, for all browsers together: small speech plans allow about this many. */
const SYNTHESES_AT_ONCE = 4;
/** The browser joins at most 8 MiB in 4,096 chunks. This is 87 s of 24 kHz sound in 128 chunks. */
const CLIP_BYTES = 4 * 1024 * 1024;
/** One frame under way at a time: a slow line still writes it well within the 5 s a frame may take. */
const CHUNK_BYTES = 32 * 1024;
/** `mp3_44100_128`, the format the ElevenLabs connector asks for. */
const MP3_BYTES_PER_SECOND = 16_000;
/** The browser is this much behind at most, with the way there and decoding. */
const BROWSER_LAG_MS = 1_000;

/**
 * The events a browser hears her by. It plays what stands between `audio-init` and `audio-end` as one file.
 * The first `audio-init` comes with the reply, and the next one at once while there is more to say. So the browser
 * knows that she speaks, or is about to, also while a sentence is being made.
 */
export type CompanionUiSpeechEvent =
  | Readonly<{ type: 'text'; data: 'audio-init' | 'audio-end' }>
  | Readonly<{ type: 'audio'; data: string }>
  | Readonly<{ type: 'action'; data: 'pause-audio' }>
  | Readonly<{ type: 'error-event'; data: Readonly<{ message: string; scope: 'speech' }> }>;

export interface CompanionUiSpeechSocket {
  readonly companionId: CompanionId;
  /** Resolves once the frame has left the gateway. */
  readonly send: (event: CompanionUiSpeechEvent) => Promise<void>;
  /** Rejects, and closes the socket, when whoever is there may not hear her any more. */
  readonly refresh: () => Promise<void>;
}

export interface GatewayCompanionUiSpeechOptions {
  /** Throws where the provider is not configured or this companion may not use it. */
  readonly createConnector: (companionId: CompanionId) => StreamingTtsConnector;
  readonly sentences: SegmenterConfig;
}

interface Voice {
  readonly controller: AbortController;
  /** The browser has something to stop. */
  sent: boolean;
}

function until(at: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const wait = at - Date.now();
  if (wait <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const stopped = (): void => {
      clearTimeout(timer);
      reject(new Error('Spoken reply stopped'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stopped);
      resolve();
    }, wait);
    signal.addEventListener('abort', stopped, { once: true });
  });
}

/** Reads the replies to the Companion UI aloud, with whatever provider `ttsProvider` names. */
export class GatewayCompanionUiSpeech {
  private free = SYNTHESES_AT_ONCE;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly options: GatewayCompanionUiSpeechOptions) {}

  available(companionId: CompanionId): boolean {
    try {
      this.options.createConnector(companionId);
      return true;
    } catch (error) {
      log.warn('This companion cannot speak in the Companion UI', { companionId, error: toErrorMessage(error) });
      return false;
    }
  }

  open(socket: CompanionUiSpeechSocket): CompanionUiSpeechSession {
    return new CompanionUiSpeechSession(this, socket);
  }

  connector(companionId: CompanionId): StreamingTtsConnector {
    return this.options.createConnector(companionId);
  }

  /** The sentences of a reply that are read aloud: whole ones, up to what a voice turn may say. */
  sentences(text: string): readonly string[] {
    const { maxTtsChars } = DEFAULT_VOICE_SECURITY_LIMITS;
    const splitter = createReplySegmenter(this.options.sentences);
    // Twice what fits: the end of this is a torn sentence, and always beyond the limit below.
    const start = text.slice(0, 2 * maxTtsChars);
    // Word by word, so that text without an end of sentence is cut at its length as well.
    const all = [...start.split(/(?<=\s)/u).flatMap(word => splitter.push(word)), ...splitter.flush()]
      .map(sentence => sentence.trim())
      .filter(sentence => /[\p{L}\p{N}]/u.test(sentence));
    let bytes = 0;
    const tooMuch = all.findIndex(sentence => {
      bytes += Buffer.byteLength(sentence);
      return bytes > maxTtsChars;
    });
    // A first sentence that does not fit is refused below, where its failure is told.
    return tooMuch === -1 ? all : all.slice(0, Math.max(1, tooMuch));
  }

  /** One of the few places at the provider; `task` runs as soon as there is one. */
  async synthesize<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    while (this.free === 0) {
      await new Promise<void>((resolve, reject) => {
        const place = (): void => {
          signal.removeEventListener('abort', leave);
          this.waiting.delete(place);
          resolve();
        };
        const leave = (): void => {
          this.waiting.delete(place);
          reject(new Error('Spoken reply stopped'));
        };
        signal.addEventListener('abort', leave, { once: true });
        this.waiting.add(place);
      });
    }
    this.free -= 1;
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      // Also when it was stopped just now: whoever waits next must hear of the free place.
      this.free += 1;
      const [next] = this.waiting;
      next?.();
    }
  }
}

/**
 * Her voice on one socket. It says the final replies of the turns this socket
 * ran, one file per sentence, and nothing else. Whatever is newer replaces what
 * she is saying: a stop, the next turn, a page that no longer listens.
 */
export class CompanionUiSpeechSession {
  private wanted = false;
  /** Changes with every turn and every stop; only the reply to the current one is spoken. */
  private turn = 0;
  private voice: Voice | null = null;

  constructor(
    private readonly service: GatewayCompanionUiSpeech,
    private readonly socket: CompanionUiSpeechSocket,
  ) {}

  /** Whether the page asked to hear her. It may change its mind while she thinks, or speaks. */
  setWanted(wanted: boolean): void {
    this.wanted = wanted;
    if (!wanted) this.silence();
  }

  /** A turn of this socket begins. What it returns takes the turn's authorised result. */
  beginTurn(): (result: unknown) => void {
    this.stop();
    const { turn } = this;
    return result => {
      if (this.wanted && turn === this.turn) this.say(result);
    };
  }

  /** Stops her, and the reply that is being written will not be spoken either. */
  stop(): void {
    this.turn += 1;
    this.silence();
  }

  /** The socket is gone: like `stop`, but there is nobody to tell. */
  close(): void {
    this.turn += 1;
    this.wanted = false;
    this.voice?.controller.abort();
    this.voice = null;
  }

  private silence(): void {
    const { voice } = this;
    if (!voice) return;
    this.voice = null;
    voice.controller.abort();
    if (voice.sent) void this.socket.send({ type: 'action', data: 'pause-audio' });
  }

  private say(result: unknown): void {
    if (!isRecord(result) || result.noReply || typeof result.content !== 'string') return;
    const text = spokenText(result.content);
    if (!text) return;
    this.voice = { controller: new AbortController(), sent: false };
    void this.speak(text, this.voice);
  }

  private async speak(text: string, voice: Voice): Promise<void> {
    const { signal } = voice.controller;
    /** When the browser will have played each clip, as far as the gateway can tell. */
    const heard: number[] = [];
    try {
      const connector = this.service.connector(this.socket.companionId);
      const sentences = this.service.sentences(text);
      await this.socket.refresh();
      await this.send({ type: 'text', data: 'audio-init' }, voice);
      for (const [index, sentence] of sentences.entries()) {
        await until(heard[index - CLIPS_AHEAD - 1] ?? 0, signal);
        const clip = await this.makeClip(connector, sentence, signal);
        await this.socket.refresh();
        for (let offset = 0; offset < clip.file.byteLength; offset += CHUNK_BYTES) {
          await this.send({ type: 'audio', data: clip.file.toString('base64', offset, offset + CHUNK_BYTES) }, voice);
        }
        await this.send({ type: 'text', data: 'audio-end' }, voice);
        heard.push(Math.max(heard.at(-1) ?? 0, Date.now()) + clip.durationMs);
        if (index + 1 < sentences.length) await this.send({ type: 'text', data: 'audio-init' }, voice);
      }
    } catch (error) {
      if (signal.aborted) return;
      log.warn('A reply could not be read aloud', {
        companionId: this.socket.companionId, clips: heard.length, error: toErrorMessage(error),
      });
      const last = heard.at(-1);
      try {
        // The browser drops what it has when it is told; let her finish the sentence.
        if (last !== undefined) await until(last + BROWSER_LAG_MS, signal);
        await this.socket.send({
          type: 'error-event',
          data: { message: 'Spoken reply unavailable; the reply remains in chat', scope: 'speech' },
        });
      } catch {
        // Stopped or closed in the meantime: nobody waits for this voice any more.
      }
    }
  }

  private async makeClip(
    connector: StreamingTtsConnector,
    sentence: string,
    signal: AbortSignal,
  ): Promise<Readonly<{ file: Buffer; durationMs: number }>> {
    const text = validateTtsInputText(sentence);
    const { pcmSampleRateHz } = connector;
    const audio = await this.service.synthesize(signal, async () => await runWithVoiceStageBudget({
      // Nothing is heard before a clip is whole, so its making is the wait for the first sound.
      stage: 'tts_first_byte',
      signal,
      task: attempt => connector.synthesizeBuffer(
        { text, encoding: pcmSampleRateHz === undefined ? 'mp3' : 'pcm_s16le' }, attempt,
      ),
    }));
    const file = pcmSampleRateHz === undefined ? audio : createWavFromPcm16le(audio, pcmSampleRateHz, 1);
    if (audio.byteLength === 0 || file.byteLength > CLIP_BYTES) {
      throw new Error(`Speech provider made a clip of ${audio.byteLength} bytes`);
    }
    const bytesPerSecond = pcmSampleRateHz === undefined ? MP3_BYTES_PER_SECOND : pcmSampleRateHz * 2;
    return { file, durationMs: (audio.byteLength / bytesPerSecond) * 1_000 };
  }

  private async send(event: CompanionUiSpeechEvent, voice: Voice): Promise<void> {
    voice.controller.signal.throwIfAborted();
    voice.sent = true;
    await this.socket.send(event);
  }
}
