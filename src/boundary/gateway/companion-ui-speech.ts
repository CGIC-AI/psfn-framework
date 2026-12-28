import { createWavFromPcm16le } from '../../primitives/voice/audio.js';
import type { StreamingTtsConnector } from '../../primitives/voice/connectors/tts/types.js';
import { runWithVoiceStageBudget } from '../../primitives/voice/policy/reliability.js';
import { DEFAULT_VOICE_SECURITY_LIMITS, validateTtsInputText } from '../../primitives/voice/policy/security.js';
import { createReplySegmenter, type ReplySegmenter } from '../../primitives/voice/reply-stream/segmenter.js';
import type { SegmenterConfig } from '../../primitives/voice/reply-stream/types.js';
import { createSpokenTextStream, spokenText, unsaidText } from '../../primitives/voice/spoken-text.js';
import { createComponentLogger } from '../../shared/logger.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import { hudSpeech } from '../../shared/utils/hud-speech.js';
import { isObjectRecord as isRecord } from '../../shared/utils/types.js';

const log = createComponentLogger('CompanionUiSpeech');

/** Sentences made ready behind the one she is saying. An interruption throws them away. */
const CLIPS_AHEAD = 2;
/** Requests at the provider at once, for all browsers together: small speech plans allow about this many. */
const SYNTHESES_AT_ONCE = 4;
/** The browser joins at most 8 MiB in 4,096 chunks. This is 87 s of 24 kHz sound in 128 chunks. */
const CLIP_BYTES = 4 * 1024 * 1024;
/** One frame at a time is handed to the line, and a line that has not taken it within 5 s is lost. */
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
  | Readonly<{ type: 'text'; data: 'audio-init' }>
  | Readonly<{ type: 'text'; data: 'audio-end'; caption?: string }>
  | Readonly<{ type: 'audio'; data: string }>
  | Readonly<{ type: 'action'; data: 'pause-audio' }>
  | Readonly<{ type: 'error-event'; data: Readonly<{ message: string; scope: 'speech' }> }>;

export interface CompanionUiSpeechSocket {
  readonly companionId: CompanionId;
  /** Resolves once the frame has left the gateway, for the end of a sentence once the browser has all of it. */
  readonly send: (event: CompanionUiSpeechEvent) => Promise<void>;
  /** Rejects, and closes the socket, when whoever is there may not hear her any more. */
  readonly refresh: () => Promise<void>;
}

export interface GatewayCompanionUiSpeechOptions {
  /** Null where she has speech switched off. Throws where the provider is not configured or she may not use it. */
  readonly createConnector: (companionId: CompanionId) => StreamingTtsConnector | null;
  readonly sentences: SegmenterConfig;
}

interface Voice {
  readonly controller: AbortController;
  /** What she says, in order. Grows while the reply is being written. */
  readonly sentences: string[];
  /** No sentence follows the ones above. */
  complete: boolean;
  /** Called when one of the two has changed. */
  changed: () => void;
  /** The browser has something to stop. */
  sent: boolean;
  /** When the browser has played the sentences it has. Zero before the first one: nobody has heard her yet. */
  playedAt: number;
  /** The next sentence is on its way: a silence before it is a pause in what she says. */
  coming: boolean;
  /** She has said all of it, as far as the gateway can tell, or will not say the rest. */
  over: boolean;
  /** Settles when that is so. */
  ended: Promise<void>;
}

/** One turn of a socket, as its reply comes in. */
export interface CompanionUiSpokenTurn {
  /** Whether anybody has heard some of this reply. */
  readonly heard: boolean;
  /** Words of the reply, as they are written. */
  readonly write: (text: string) => void;
  /** The turn's authorised result, which has the last word on what she says. */
  readonly answer: (result: unknown) => void;
  /** The turn is over. Without an answer she says no more than what was written by then. */
  readonly end: () => void;
  /** Nobody is to hear this reply any more. What she has to say of the others stays. */
  readonly drop: () => void;
}

/** Waits for `event`, and fails at once where the voice is stopped before it. */
async function unlessStopped(event: Promise<void>, signal: AbortSignal): Promise<void> {
  const stopped = Promise.withResolvers<never>();
  const stop = (): void => { stopped.reject(new Error('Spoken reply stopped')); };
  signal.addEventListener('abort', stop, { once: true });
  // What asks for the event may itself have stopped her. Its failure still has to be taken here.
  if (signal.aborted) stop();
  try {
    await Promise.race([stopped.promise, event]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

async function until(at: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const wait = at - Date.now();
  if (wait <= 0) return;
  const reached = Promise.withResolvers<void>();
  const timer = setTimeout(reached.resolve, wait);
  try {
    await unlessStopped(reached.promise, signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Reads the replies to the Companion UI aloud, with whatever provider `ttsProvider` names. */
export class GatewayCompanionUiSpeech {
  private free = SYNTHESES_AT_ONCE;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly options: GatewayCompanionUiSpeechOptions) {}

  available(companionId: CompanionId): boolean {
    try {
      return this.options.createConnector(companionId) !== null;
    } catch (error) {
      log.warn('This companion cannot speak in the Companion UI', { companionId, error: toErrorMessage(error) });
      return false;
    }
  }

  open(socket: CompanionUiSpeechSocket): CompanionUiSpeechSession {
    return new CompanionUiSpeechSession(this, socket);
  }

  connector(companionId: CompanionId): StreamingTtsConnector {
    const connector = this.options.createConnector(companionId);
    if (!connector) throw new Error('Companion speech is unavailable');
    return connector;
  }

  /** Splits a reply that is being written, by the same measure as {@link sentences}. */
  splitter(): ReplySegmenter {
    return createReplySegmenter(this.options.sentences);
  }

  /**
   * The sentences of a reply that are read aloud: whole ones, up to what a voice turn may say.
   * `said` are the sentences of the same turn before them. `cut` when there are more than may be said.
   */
  sentences(text: string, said: readonly string[] = []): Readonly<{ sentences: readonly string[]; cut: boolean }> {
    const maxTtsChars = DEFAULT_VOICE_SECURITY_LIMITS.maxTtsChars
      - said.reduce((sum, sentence) => sum + Buffer.byteLength(sentence), 0);
    if (maxTtsChars <= 0) return { sentences: [], cut: true };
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
    if (tooMuch === -1) return { sentences: all, cut: false };
    // A first sentence that does not fit is refused below, where its failure is told.
    return { sentences: all.slice(0, Math.max(said.length === 0 ? 1 : 0, tooMuch)), cut: true };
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
 * Her voice on one socket. It says the replies of the turns this socket ran,
 * one file per sentence, and nothing else. She begins while the reply is still
 * being written, with the same words the page shows by then. Whatever is newer
 * replaces what she is saying: a stop, the next turn, a page that no longer
 * listens. Only words that were said before anybody heard her wait for her to
 * finish.
 */
export class CompanionUiSpeechSession {
  private wanted = false;
  private dialogueOnly = false;
  /** Changes with every stop, and with every turn that replaces what she had to say. What is older is not spoken. */
  private turn = 0;
  private voice: Voice | null = null;
  /** The reply she is reading, or has read last, and what ends its turn. */
  private reading: Readonly<{ spoken: CompanionUiSpokenTurn; stopTurn: () => void }> | null = null;
  /** Settles when no reply waits for the ones before it. */
  private queue: Promise<void> = Promise.resolve();
  /** There while somebody else is talking. */
  private talking: PromiseWithResolvers<void> | null = null;

  constructor(
    private readonly service: GatewayCompanionUiSpeech,
    private readonly socket: CompanionUiSpeechSocket,
  ) {}

  /** Whether she can be heard at this moment. */
  get audible(): boolean {
    return this.begun && Date.now() < this.voice!.playedAt;
  }

  /** Whether she is speaking. The pause before her next sentence belongs to it. */
  get speaking(): boolean {
    return this.audible || (this.begun && this.voice!.coming);
  }

  /** Whether she is in the middle of saying something. She may be silent for a while, as when a tool works. */
  private get begun(): boolean {
    return this.voice !== null && this.voice.playedAt > 0 && !this.voice.over;
  }

  /** Whether the page asked to hear her. It may change its mind while she thinks, or speaks. */
  setWanted(wanted: boolean, dialogueOnly = false): void {
    if (!wanted || dialogueOnly !== this.dialogueOnly) this.silence();
    this.wanted = wanted;
    this.dialogueOnly = dialogueOnly;
  }

  /**
   * Somebody is talking: she does not begin before {@link release}, nor go on
   * after a silence. What the page has of her already is not held.
   */
  hold(): void {
    this.talking ??= Promise.withResolvers<void>();
  }

  release(): void {
    this.talking?.resolve();
    this.talking = null;
  }

  /** A turn of this socket begins. `stopTurn` ends it where {@link interrupt} meets its reply. */
  beginTurn(stopTurn?: () => void): CompanionUiSpokenTurn {
    this.stop();
    return this.queueTurn(stopTurn);
  }

  /**
   * Like {@link beginTurn}, for words that did not interrupt her. A reply takes
   * its place with its first word, behind all she has to say by then: before
   * that she may be thinking about another one, which is read as well.
   */
  queueTurn(stopTurn: () => void = () => undefined): CompanionUiSpokenTurn {
    const { turn } = this;
    let begun: CompanionUiSpokenTurn | null = null;
    let dropped = false;
    const waiting: Array<(spoken: CompanionUiSpokenTurn) => void> = [];
    const hand = (event: (spoken: CompanionUiSpokenTurn) => void): void => {
      if (dropped) return;
      if (begun) {
        event(begun);
        return;
      }
      waiting.push(event);
      if (waiting.length > 1) return;
      this.queue = this.queue.then(() => this.voice?.ended).then(() => {
        if (dropped || turn !== this.turn) return;
        begun = this.currentTurn();
        this.reading = { spoken, stopTurn };
        for (const next of waiting) next(begun);
      });
    };
    const spoken: CompanionUiSpokenTurn = {
      get heard() { return begun?.heard ?? false; },
      // An early sentence can turn out to be narration once a quote follows it.
      write: text => { if (!this.dialogueOnly) hand(current => { current.write(text); }); },
      answer: result => { hand(current => { current.answer(result); }); },
      end: () => { if (waiting.length > 0) hand(current => { current.end(); }); },
      drop: () => {
        begun?.drop();
        dropped = true;
      },
    };
    return spoken;
  }

  private currentTurn(): CompanionUiSpokenTurn {
    const { turn } = this;
    const current = (): boolean => turn === this.turn;
    const splitter = this.service.splitter();
    const spoken = createSpokenTextStream();
    /** The part of this reply she says while it is written; null until there is something to say. */
    let voice: Voice | null = null;
    /** Whoever starts to listen in the middle hears the reply from its beginning, once it is complete. */
    let follows = this.wanted;
    return {
      get heard() { return (voice?.playedAt ?? 0) > 0; },
      write: text => {
        if (!current() || !follows) return;
        if (!this.wanted || this.dialogueOnly || (voice && voice !== this.voice)) {
          follows = false;
          return;
        }
        for (const written of splitter.push(text)) {
          const { sentences, cut } = this.service.sentences(spoken.push(written), voice?.sentences);
          if (sentences.length > 0) {
            voice ??= this.begin();
            voice.sentences.push(...sentences);
            voice.changed();
          }
          // She stops there. A shorter sentence further on would still fit, and nobody would know what is missing.
          if (cut) {
            follows = false;
            return;
          }
        }
      },
      answer: result => {
        if (current() && this.wanted) voice = this.answer(result, voice === this.voice ? voice : null);
      },
      end: () => {
        follows = false;
        if (!voice) return;
        voice.complete = true;
        voice.changed();
      },
      drop: () => {
        if (voice && voice === this.voice) this.silence();
      },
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

  /** Ends the reply she is reading. One that waits behind it is still read. */
  skip(): void {
    this.reading?.spoken.drop();
  }

  /**
   * Somebody stops her: the reply they hear, or were told to expect, ends, and
   * its turn with it if she is still writing. False where there is none.
   */
  interrupt(): boolean {
    if (!this.voice?.sent || this.voice.over) return false;
    this.skip();
    this.reading?.stopTurn();
    return true;
  }

  private silence(): void {
    const { voice } = this;
    if (!voice) return;
    this.voice = null;
    voice.controller.abort();
    if (voice.sent) void this.socket.send({ type: 'action', data: 'pause-audio' });
  }

  private begin(): Voice {
    const voice: Voice = {
      controller: new AbortController(), sentences: [], complete: false, changed: () => undefined,
      sent: false, playedAt: 0, coming: false, over: false, ended: Promise.resolve(),
    };
    this.voice = voice;
    voice.ended = this.speak(voice).then(() => { voice.over = true; });
    return voice;
  }

  /** Says what is left of the reply. `begun` is what she says of it already. */
  private answer(result: unknown, begun: Voice | null): Voice | null {
    const text = isRecord(result) && !result.noReply && typeof result.content === 'string'
      ? spokenText(this.dialogueOnly ? hudSpeech(result.content) : result.content) : '';
    const rest = begun ? unsaidText(text, begun.sentences) : text;
    // Nothing is to be said after all, or something else than what was written first.
    if (begun && (!text || rest === null)) this.silence();
    if (!text) return null;
    const said = rest === null ? [] : begun?.sentences ?? [];
    const { sentences } = this.service.sentences(rest ?? text, said);
    if (sentences.length === 0 && said.length === 0) return null;
    const voice = said.length > 0 ? begun! : this.begin();
    voice.sentences.push(...sentences);
    voice.complete = true;
    voice.changed();
    return voice;
  }

  /** The sentence at `index`, once it is written; undefined when the reply ends before it. */
  private async sentence(voice: Voice, index: number): Promise<string | undefined> {
    const { signal } = voice.controller;
    while (index >= voice.sentences.length && !voice.complete) {
      const change = Promise.withResolvers<void>();
      voice.changed = change.resolve;
      await unlessStopped(change.promise, signal);
    }
    signal.throwIfAborted();
    return voice.sentences[index];
  }

  /** While somebody else talks she does not begin, nor go on after a silence. */
  private async untilTheyAreDone(voice: Voice): Promise<void> {
    while (this.talking && Date.now() >= voice.playedAt) await unlessStopped(this.talking.promise, voice.controller.signal);
  }

  private async speak(voice: Voice): Promise<void> {
    const { signal } = voice.controller;
    /** When the browser will have played each clip, as far as the gateway can tell. */
    const heard: number[] = [];
    /** Settles once the browser has all of the last sentence. A slow line carries one at a time. */
    let arrived = Promise.resolve();
    /** The sentence the browser was last told of. */
    let coming = 0;
    try {
      const connector = this.service.connector(this.socket.companionId);
      await this.socket.refresh();
      for (let index = 0; ; index += 1) {
        const sentence = await this.sentence(voice, index);
        if (sentence === undefined) {
          await arrived;
          await until(voice.playedAt, signal);
          return;
        }
        await this.untilTheyAreDone(voice);
        voice.coming = true;
        coming = index;
        await this.send({ type: 'text', data: 'audio-init' }, voice);
        await until(heard[index - CLIPS_AHEAD - 1] ?? 0, signal);
        // Made while the one before is on its way, so that a slow line makes no pause between them.
        const clip = await this.makeClip(connector, sentence, signal);
        await arrived;
        await this.untilTheyAreDone(voice);
        await this.socket.refresh();
        for (let offset = 0; offset < clip.file.byteLength; offset += CHUNK_BYTES) {
          await this.send({ type: 'audio', data: clip.file.toString('base64', offset, offset + CHUNK_BYTES) }, voice);
        }
        // The browser plays it with the next frame, and somebody may have begun to talk in the meantime.
        await this.untilTheyAreDone(voice);
        signal.throwIfAborted();
        // Keep the exact TTS input with the clip. The transcript can be several sentences ahead.
        const sent = this.send({ type: 'text', data: 'audio-end',
          ...(this.dialogueOnly ? { caption: sentence } : {}) }, voice);
        // She can be heard from now on, as far as anybody knows. How long shows when the browser has all of it.
        const { playedAt } = voice;
        const played = (): number => Math.max(playedAt, Date.now()) + clip.durationMs;
        voice.playedAt = played();
        arrived = unlessStopped(sent, signal).then(() => {
          voice.playedAt = played();
          if (coming === index) voice.coming = false;
          heard.push(voice.playedAt);
        });
        // Whoever stops her meanwhile is told of it where it is waited for.
        arrived.catch(() => undefined);
      }
    } catch (error) {
      if (signal.aborted) return;
      log.warn('A reply could not be read aloud', {
        companionId: this.socket.companionId, clips: heard.length, error: toErrorMessage(error),
      });
      try {
        // The browser drops what it has when it is told; let her finish the sentence.
        await arrived;
        const last = heard.at(-1);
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
    const audio = await this.service.synthesize(signal, async () => {
      // At the last moment: she may have waited for this place, and the provider is paid for what it is asked.
      await unlessStopped(this.socket.refresh(), signal);
      return await runWithVoiceStageBudget({
        // Nothing is heard before a clip is whole, so its making is the wait for the first sound.
        stage: 'tts_first_byte',
        signal,
        task: attempt => connector.synthesizeBuffer(
          { text, encoding: pcmSampleRateHz === undefined ? 'mp3' : 'pcm_s16le' }, attempt,
        ),
      });
    });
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
