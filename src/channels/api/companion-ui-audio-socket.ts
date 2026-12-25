import { randomUUID } from 'node:crypto';
import type {
  CompanionUiAudioIngressPort,
  CompanionUiAudioIngressSession,
} from '../../boundary/gateway/companion-ui-audio-ingress.js';
import type { CompanionUiAttachmentSnapshot } from '../../shared/contracts/browser-session-attachment.js';
import type { TurnCallOffReason } from '../../shared/contracts/turn-call-off.js';
import {
  companionUiAudioStreamName,
  parseCompanionUiAudioChunk,
  parseCompanionUiAudioControlFrame,
  type CompanionUiAudioControlFrame,
} from '../../shared/contracts/companion-ui-audio.js';
import { createComponentLogger } from '../../shared/logger.js';
import { markBrokenOff } from '../../shared/utils/broken-off.js';
import { toError, toErrorMessage } from '../../shared/utils/errors.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import { isObjectRecord as isRecord } from '../../shared/utils/types.js';
import {
  classifyCompanionUiActionFailure,
  companionUiActionFailureFrame,
  CompanionUiInteractionCancelledError,
} from './companion-ui-action-failure.js';
import type { CompanionUiInteractions } from './companion-ui-interactions.js';
import { CompanionUiReplyDeltaStream } from './companion-ui-reply-deltas.js';
import type { CompanionUiSpeechSession, CompanionUiSpokenTurn } from '../../boundary/gateway/companion-ui-speech.js';

const log = createComponentLogger('CompanionUiAudioSocket');

/**
 * Who says more words this soon after a turn had not finished. It counts from
 * the end of the turn to the first words heard after it, which take most of a
 * second to be recognised.
 */
const GOES_ON_WITHIN_MS = 2_500;
/** A guess that nothing follows was no word. Not every speech provider takes it back. */
const WORDS_FOLLOW_WITHIN_MS = 10_000;
/** Whoever goes on for longer than this gets an answer to the first part all the same: her turn has an end. */
const FINISHES_WITHIN_MS = 30_000;
/** A stop this soon after her turn began was on its way before, and meant for what she said last. */
const STOP_ARRIVES_WITHIN_MS = 1_000;

interface ActiveAudioStream {
  readonly requestId: string;
  readonly session: CompanionUiAudioIngressSession;
  nextSequence: number;
  pendingWrites: number;
  writeChain: Promise<void>;
  stopping: boolean;
}

/** Something that was said and that she is to answer. */
interface Utterance {
  readonly text: string;
  readonly saidAt: number;
  /** Nobody waits for an answer to it any more. */
  over?: TurnCallOffReason;
}

/** Her turn about an utterance. */
interface SpokenTurn {
  readonly said: Utterance;
  readonly interactionId: string;
  readonly startedAt: number;
  /** Her answer as it is read aloud, where she has a voice. */
  readonly aloud: CompanionUiSpokenTurn | undefined;
  /** What the page has shown of her answer. */
  written: string;
}

/** What somebody is saying at the moment. */
interface Hearing {
  readonly since: number;
  readonly words: string;
  readonly forgotten: NodeJS.Timeout;
  /** Settles with the next guess, and when the words are complete or were none. */
  readonly changed: PromiseWithResolvers<void>;
}

export interface CompanionUiAudioSocketOptions {
  readonly companionId: CompanionId;
  readonly ingress: CompanionUiAudioIngressPort;
  readonly maxPendingFrames: number;
  readonly send: (value: unknown) => void;
  readonly refreshAuthority: () => Promise<void>;
  /** Whoever stands behind a fleet session; absent on the operator key path. */
  readonly attachment: () => CompanionUiAttachmentSnapshot | undefined;
  readonly reserveRequestId: (requestId: string) => void;
  readonly dispatchAction: (
    body: Uint8Array,
    signal: AbortSignal,
    onReplyDelta: (text: string) => void,
    mayFinish: () => Promise<void>,
  ) => Promise<unknown>;
  readonly screenTranscript: (input: Readonly<{
    companionId: CompanionId;
    attachment?: CompanionUiAttachmentSnapshot;
    requestId: string;
    transcript: string;
  }>) => Promise<string>;
  /** The turns of the surrounding socket; a spoken turn is one of them. */
  readonly interactions: CompanionUiInteractions;
  /** Her voice on the surrounding socket, where she has one. */
  readonly speech?: CompanionUiSpeechSession;
  /** Tells the page why a turn has failed, where the stream can go on after that. False where it cannot. */
  readonly reportTurnFailure: (error: unknown) => boolean;
  /** The other sockets of this conversation, also those that closed a short time ago. */
  readonly others: () => readonly CompanionUiAudioSocketSession[];
  readonly terminateSocket: (reason: string) => void;
}

function tryParseControl(body: Uint8Array): CompanionUiAudioControlFrame | undefined {
  try {
    return parseCompanionUiAudioControlFrame(body);
  } catch {
    return undefined;
  }
}

function responseContent(result: unknown): string {
  if (!isRecord(result) || typeof result.content !== 'string') {
    throw new Error('Companion audio response was malformed');
  }
  return result.content;
}

function reportCancellationFailure(error: unknown): void {
  log.warn('Companion UI audio cancellation failed', {
    errorType: error instanceof Error ? error.name : typeof error,
  });
}

/**
 * Owns the lifetime of one socket's optional PCM stream. The surrounding
 * WebSocket adapter retains admission and authority refresh; this module owns
 * only audio framing, backpressure, turn boundaries, and teardown.
 */
export class CompanionUiAudioSocketSession {
  /** Counts the streams that were asked for on any socket: of two for the same page, the later is where it is. */
  private static asked = 0;
  private closed = false;
  private startingRequestId: string | null = null;
  private active: ActiveAudioStream | null = null;
  /** The last stream, if it failed: its page may still send what it recorded before it heard of that. */
  private failed: string | null = null;
  /**
   * The streams of this socket by name, and how many chunks each had received when its last utterance was
   * complete. The last words of one are answered after its microphone went off.
   */
  private readonly streams = new Map<string, number>();
  /** The streams of lost connections that streams of this socket go on with, and when each of those was asked for. */
  private readonly followed = new Map<string, number>();
  /** What was said and has not become a message yet, in order. */
  private readonly waiting: Utterance[] = [];
  /** Spoken turns run one after another, whichever of the streams they came from. */
  private turns: Promise<void> = Promise.resolve();
  private running: SpokenTurn | null = null;
  /** True while words are on their way to her. Only the end of their turn tells whether they have reached her. */
  private telling = false;
  /** Where the page of this socket goes on, and with which stream. */
  private successor: { readonly socket: CompanionUiAudioSocketSession; readonly requestId: string } | null = null;
  private latest: Utterance | null = null;
  /** What was said and has not reached her, because its turn was over before. The next one begins with it. */
  private readonly owed: string[] = [];
  private hearing: Hearing | null = null;

  constructor(private readonly options: CompanionUiAudioSocketOptions) {}

  handleBinary(raw: Uint8Array): void {
    const audio = this.active;
    if (!audio && this.failed) return;
    if (this.closed || !audio || audio.stopping) {
      throw new Error('audio stream not ready');
    }
    const chunk = parseCompanionUiAudioChunk(raw);
    if (chunk.sequence !== audio.nextSequence
      || audio.pendingWrites >= this.options.maxPendingFrames) {
      throw new Error('audio sequence or backpressure violation');
    }
    audio.nextSequence = (audio.nextSequence + 1) >>> 0;
    audio.pendingWrites += 1;
    audio.writeChain = audio.writeChain
      .then(async () => {
        await audio.session.writePcm(chunk.pcm);
        if (!this.closed && this.active === audio) {
          this.options.send({
            schemaVersion: 1,
            type: 'audio.ack',
            requestId: audio.requestId,
            sequence: chunk.sequence,
          });
        }
      })
      .catch(() => { this.fail(audio, 'audio write failed'); })
      .finally(() => { audio.pendingWrites -= 1; });
  }

  async tryHandleControl(body: Uint8Array): Promise<boolean> {
    const control = tryParseControl(body);
    if (!control) return false;
    if (control.type === 'audio.start') {
      await this.start(control.requestId);
      return true;
    }
    if (!this.streams.has(companionUiAudioStreamName(control.requestId).name)) throw new Error('audio stream mismatch');
    if (control.type === 'audio.interrupt') {
      await this.interrupt();
      return true;
    }
    if (control.requestId === this.failed) return true;
    const audio = this.active;
    if (!audio || audio.requestId !== control.requestId || audio.stopping) {
      throw new Error('audio stream mismatch');
    }
    // This ends listening and nothing else: what was said is still answered, and answered aloud.
    audio.stopping = true;
    await audio.writeChain;
    if (this.active !== audio) return true;
    await audio.session.stop('client stop');
    if (this.active !== audio) return true;
    this.active = null;
    this.forgetGuess();
    this.options.send({
      schemaVersion: 1,
      type: 'audio.stopped',
      requestId: audio.requestId,
    });
    return true;
  }

  /** Somebody writes to her, or touches her. That answer is not to wait for the end of a sentence. */
  writesInstead(): void {
    this.latest = null;
    this.hearing?.changed.resolve();
  }

  /** True for a socket that has listened. */
  get hasListened(): boolean {
    return this.streams.size > 0;
  }

  /**
   * Goes on in `requestId` with a stream of a lost connection: with what waits for a turn, and with the sound that
   * the page sends once more. Returns how much of it the page is to leave out.
   */
  private takeOver(former: string, requestId: string, asked: number): number | undefined {
    this.followed.set(former, asked);
    let taken: number | undefined;
    for (const other of this.options.others()) {
      if (!other.streams.has(former) && !other.followed.has(former)) continue;
      taken ??= other.streams.get(former);
      // A connection can be lost without a word, so the other one may still be at work. It begins no other turn.
      other.close('audio stream goes on elsewhere');
      other.successor = { socket: this, requestId };
      other.handOver();
    }
    return taken;
  }

  /** Whatever has not reached her belongs to the socket where the page goes on, also what is known only later. */
  private handOver(): void {
    if (!this.successor) return;
    const { socket, requestId } = this.successor;
    // Words on their way to her are not said twice.
    if (!this.telling) socket.owed.push(...this.owed.splice(0));
    for (const said of this.waiting.splice(0)) {
      socket.waiting.push(said);
      void socket.queueTurn(requestId);
    }
    socket.waiting.sort((one, two) => one.saidAt - two.saidAt);
    // That one may have been lost as well by now.
    socket.handOver();
  }

  /** Stops listening. A reply already being written goes on, as it does for a typed message. */
  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.startingRequestId = null;
    this.hearsNothing();
    const audio = this.active;
    this.active = null;
    if (audio) this.stopListening(audio, reason);
  }

  private async start(requestId: string): Promise<void> {
    if (this.closed || this.startingRequestId || this.active) {
      throw new Error('audio stream denied');
    }
    this.options.reserveRequestId(requestId);
    const { name, former } = companionUiAudioStreamName(requestId);
    this.startingRequestId = requestId;
    this.failed = null;
    CompanionUiAudioSocketSession.asked += 1;
    const { asked } = CompanionUiAudioSocketSession;
    const state: { failure: Error | null } = { failure: null };
    const isCurrent = () => !this.closed && this.startingRequestId === requestId;
    try {
      await this.options.refreshAuthority();
      if (!isCurrent()) return;
      const session = await this.options.ingress.start({
        companionId: this.options.companionId,
        onPartial: text => {
          if (!this.closed && this.active?.requestId === requestId) {
            this.hears(text);
            this.sendConversation('user', text, { live: true });
          }
        },
        onUtterance: text => {
          if (this.closed) return this.turns;
          const said: Utterance = { text, saidAt: Date.now() };
          this.giveWay(this.hearing?.since ?? said.saidAt);
          this.hearsNothing();
          this.latest = said;
          // Its turn begins later. Until then this line tells the page that the stream did not end in silence.
          if (this.active?.stopping) this.sendConversation('user', text, { live: true });
          if (this.active?.requestId === requestId) this.streams.set(name, this.active.nextSequence);
          this.waiting.push(said);
          return this.queueTurn(requestId);
        },
        onProviderError: error => {
          if (this.active?.requestId === requestId) {
            const audio = this.active;
            this.active = null;
            this.stopListening(audio, 'transcription failed');
            this.reportFailure(requestId, error);
          } else {
            state.failure ??= error;
          }
        },
        onError: error => {
          log.warn('Companion UI audio stream failed', { error: toErrorMessage(error) });
          this.failSocket();
        },
      }).catch((error: unknown) => {
        state.failure ??= toError(error);
        return null;
      });
      if (!session || !isCurrent() || state.failure) {
        await session?.cancel('audio start superseded').catch(reportCancellationFailure);
        if (isCurrent() && state.failure) this.reportFailure(requestId, state.failure);
        return;
      }
      if (former !== undefined && this.options.others().some(other => (other.followed.get(former) ?? 0) > asked)) {
        await session.cancel('audio stream goes on elsewhere').catch(reportCancellationFailure);
        throw new Error('audio stream goes on elsewhere');
      }
      this.active = {
        requestId,
        session,
        nextSequence: 0,
        pendingWrites: 0,
        writeChain: Promise.resolve(),
        stopping: false,
      };
      this.streams.set(name, 0);
      const taken = former === undefined ? undefined : this.takeOver(former, requestId, asked);
      this.options.send({
        schemaVersion: 1, type: 'audio.ready', requestId, ...(taken === undefined ? {} : { taken }),
      });
    } finally {
      if (this.startingRequestId === requestId) this.startingRequestId = null;
    }
  }

  /**
   * Somebody presses Stop. That ends the answer they hear, or else the one they
   * wait for, and never waits for a permission.
   */
  private async interrupt(): Promise<void> {
    const { running } = this;
    if (!this.options.speech?.interrupt() && running) {
      if (!running.written && Date.now() - running.startedAt < STOP_ARRIVES_WITHIN_MS) return;
      this.callOff(running, 'client_disconnected');
    }
    // What they heard was the answer before the one she is working on.
    if (running && !running.said.over) return;
    await this.options.refreshAuthority();
    this.options.send({
      schemaVersion: 1,
      type: 'event',
      event: { type: 'action', data: 'interrupt' },
    });
  }

  private callOff(turn: SpokenTurn, reason: TurnCallOffReason): void {
    turn.aloud?.drop();
    if (turn.said.over) return;
    turn.said.over = reason;
    this.options.interactions.interrupt(turn.interactionId, reason);
  }

  /**
   * Somebody is talking, or seems to be: it is a guess, which may grow and
   * still be taken back, as after a cough. It ends the answer they hear at this
   * moment. Any other answer goes on: she only does not begin to speak before
   * they are done, nor finish an answer they may still withdraw.
   */
  private hears(words: string): void {
    if (!words) {
      this.hearsNothing();
      return;
    }
    if (this.options.speech?.audible) this.options.speech.interrupt();
    clearTimeout(this.hearing?.forgotten);
    this.hearing?.changed.resolve();
    const { since = Date.now() } = this.hearing ?? {};
    const forgotten = setTimeout(() => { this.forgetGuess(); }, WORDS_FOLLOW_WITHIN_MS).unref();
    this.hearing = { since, words, forgotten, changed: Promise.withResolvers<void>() };
    this.options.speech?.hold();
  }

  private hearsNothing(): void {
    clearTimeout(this.hearing?.forgotten);
    this.hearing?.changed.resolve();
    this.hearing = null;
    this.options.speech?.release();
  }

  private forgetGuess(): void {
    if (!this.hearing) return;
    this.hearsNothing();
    this.sendConversation('user', '', { live: true });
  }

  /**
   * Whether words that somebody began to say at `since` still belong to `said`.
   * Right after a turn they mean that it had not ended. Later somebody has
   * waited for the answer, and so has whoever heard some of it already.
   */
  private goesOn(said: Utterance, since: number): boolean {
    return said === this.latest && !said.over && since - said.saidAt < GOES_ON_WITHIN_MS
      && !(this.running?.said === said && this.running.aloud?.heard);
  }

  /** Settles when nobody seems to go on with `said`. An answer that is finished can no longer be withdrawn. */
  private async mayFinish(said: Utterance): Promise<void> {
    while (this.hearing && this.goesOn(said, this.hearing.since)
      && Date.now() - this.hearing.since < FINISHES_WITHIN_MS) {
      await this.hearing.changed.promise;
    }
  }

  /**
   * The words that somebody began to say at `since` are complete. While she
   * speaks they stop her, as a guess did already where there was one before
   * them. Where they belong to what she is answering, she lets go of that answer
   * and answers everything at once. Otherwise she goes on after them, also where
   * she has begun and is silent, as while a tool works.
   */
  private giveWay(since: number): void {
    const { latest, running } = this;
    if (this.options.speech?.speaking) this.options.speech.interrupt();
    if (!latest || !this.goesOn(latest, since)) return;
    if (running?.said === latest) this.callOff(running, 'withdrawn');
    latest.over = 'withdrawn';
  }

  /** One more turn, about the first utterance that waits by then. */
  private queueTurn(requestId: string): Promise<void> {
    this.turns = this.turns.then(() => this.deliver(requestId)).catch(error => {
      if (this.options.reportTurnFailure(error)) return;
      log.warn('Companion UI spoken turn refused', { error: toErrorMessage(error) });
      this.failSocket();
    });
    return this.turns;
  }

  private async deliver(requestId: string): Promise<void> {
    const isOpen = (): boolean => !this.closed;
    const [said] = this.waiting;
    if (!isOpen() || !said) return;
    const interactionId = randomUUID();
    let words: string;
    // A session that was renewed ends this connection and not the person's access. The words wait for the next
    // one, which has to prove its own.
    await this.options.refreshAuthority();
    if (!isOpen()) return;
    this.options.reserveRequestId(interactionId);
    try {
      const attachment = this.options.attachment();
      words = await this.options.screenTranscript({
        companionId: this.options.companionId,
        ...(attachment ? { attachment } : {}),
        requestId: interactionId,
        transcript: said.text,
      });
    } catch (error) {
      // What is refused here would be refused again on the next connection, and end that one too.
      if (isOpen()) this.noLongerWaits(said);
      throw error;
    }
    // The check takes a while, and the page is not to show words that go on waiting for a page that comes back.
    if (isOpen()) await this.options.refreshAuthority();
    if (!isOpen()) return;
    this.noLongerWaits(said);
    this.telling = true;
    this.owed.push(words);
    const told = this.owed.length;
    this.options.send({ schemaVersion: 1, type: 'audio.turn.started', requestId });
    this.sendConversation('user', words, { final: true });
    // The page takes these for the ones it was showing. Somebody may be saying the next ones by now.
    if (this.hearing) this.sendConversation('user', this.hearing.words, { live: true });
    try {
      const heard = !said.over && await this.answer(interactionId, said);
      // The words that were to be answered together with these have gone on without them.
      if (!heard && said.over === 'withdrawn' && this.successor) {
        this.owed.splice(told - 1, 1);
        this.waiting.unshift({ text: said.text, saidAt: said.saidAt });
      }
    } catch (error) {
      const failure = classifyCompanionUiActionFailure(error, true);
      // The page hears that this account is linked to nobody here. These words are over, and go out with no others.
      if (failure === 'contact_unlinked') {
        this.owed.splice(0, told);
        throw error;
      }
      // Whoever may not talk to her is not listened to either. Any other failure ends this turn and nothing else.
      if (failure === 'denied') {
        // She has not heard these words. Where only the session was renewed, they wait like any others. A refusal
        // of the words themselves would come again on the next connection, and end that one too.
        this.owed.splice(told - 1, 1);
        if (!await this.hasAuthority()) this.waiting.unshift(said);
        throw error;
      }
      log.error('Companion UI spoken turn failed', { requestId: interactionId, error: toErrorMessage(error) });
      // Like a written message without an answer: it stays on the page, and is never sent again by itself.
      this.owed.splice(0, told);
      if (isOpen()) this.options.send(companionUiActionFailureFrame(interactionId, 'internal_error'));
    } finally {
      this.running = null;
      this.telling = false;
      if (isOpen()) this.options.send({ schemaVersion: 1, type: 'audio.turn.ended', requestId });
      this.handOver();
    }
  }

  private noLongerWaits(said: Utterance): void {
    const place = this.waiting.indexOf(said);
    if (place >= 0) this.waiting.splice(place, 1);
  }

  /** False also for a connection that has ended: it proves nothing about the next one. */
  private async hasAuthority(): Promise<boolean> {
    try {
      await this.options.refreshAuthority();
      return true;
    } catch {
      return false;
    }
  }

  /** Returns whether what was said has reached her. */
  private async answer(interactionId: string, said: Utterance): Promise<boolean> {
    const told = this.owed.length;
    const body = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      requestId: interactionId,
      action: 'companion.interact',
      resource: 'conversation.audio',
      body: { transcript: this.owed.join(' ') },
    }));
    const aloud = this.options.speech?.queueTurn(() => { this.callOff(turn, 'client_disconnected'); });
    const turn: SpokenTurn = { said, interactionId, startedAt: Date.now(), aloud, written: '' };
    this.running = turn;
    // Her words are on the page while she writes them. It lets go of them where the turn ends without an answer.
    const shown = new CompanionUiReplyDeltaStream(interactionId, ({ text }) => {
      if (said.over) return;
      turn.written += text;
      if (!this.closed) this.sendConversation('assistant', text, { live: true });
    });
    try {
      const result = await this.options.interactions.run(
        interactionId,
        signal => this.options.dispatchAction(body, signal, text => {
          shown.push(text);
          aloud?.write(text);
        }, () => this.mayFinish(said)),
      );
      shown.close();
      this.owed.splice(0, told);
      // She remembers this answer as given. It is read, and nothing takes it back.
      if (this.latest === said) this.latest = null;
      const content = responseContent(result);
      // Also where a stop came too late: she remembers it as said.
      if (content && !this.closed) this.sendConversation('assistant', content, { final: true });
      aloud?.answer(result);
      return true;
    } catch (error) {
      if (!said.over) throw error;
      const reachedHer = error instanceof CompanionUiInteractionCancelledError
        ? error.reachedHer
        : !['denied', 'contact_unlinked'].includes(classifyCompanionUiActionFailure(error, true));
      if (reachedHer) this.owed.splice(0, told);
      // What somebody has read stays where it is when they stop her, and she remembers it like this.
      if (said.over !== 'withdrawn' && turn.written && !this.closed) {
        this.sendConversation('assistant', markBrokenOff(turn.written), { final: true });
      }
      return reachedHer;
    } finally {
      aloud?.end();
    }
  }

  /** Ends listening and nothing else: what was understood is still answered, and the page may try again. */
  private reportFailure(requestId: string, error: Error): void {
    log.warn('Companion UI speech could not be transcribed', { error: toErrorMessage(error) });
    this.failed = requestId;
    this.hearsNothing();
    this.options.send({ schemaVersion: 1, type: 'audio.failed', requestId });
  }

  private fail(audio: ActiveAudioStream, reason: string): void {
    if (this.closed || this.active !== audio) return;
    this.active = null;
    this.stopListening(audio, reason);
    this.failSocket();
  }

  private failSocket(): void {
    if (this.closed) return;
    this.options.send({
      schemaVersion: 1,
      type: 'event',
      event: {
        type: 'error-event',
        data: { message: 'Companion audio relay failed' },
      },
    });
    this.close('audio relay failed');
    this.options.terminateSocket('audio relay failed');
  }

  private stopListening(audio: ActiveAudioStream, reason: string): void {
    void audio.session.cancel(reason).catch(reportCancellationFailure);
  }

  private sendConversation(
    role: 'user' | 'assistant',
    content: string,
    state: Readonly<{ live: true } | { final: true }>,
  ): void {
    this.options.send({
      schemaVersion: 1,
      type: 'event',
      event: {
        type: 'message',
        data: { role, content, ...state },
      },
    });
  }
}
