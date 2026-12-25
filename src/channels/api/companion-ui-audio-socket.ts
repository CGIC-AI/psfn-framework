import { randomUUID } from 'node:crypto';
import type {
  CompanionUiAudioIngressPort,
  CompanionUiAudioIngressSession,
} from '../../boundary/gateway/companion-ui-audio-ingress.js';
import type { CompanionUiAttachmentSnapshot } from '../../shared/contracts/browser-session-attachment.js';
import {
  parseCompanionUiAudioChunk,
  parseCompanionUiAudioControlFrame,
  type CompanionUiAudioControlFrame,
} from '../../shared/contracts/companion-ui-audio.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toError, toErrorMessage } from '../../shared/utils/errors.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import { isObjectRecord as isRecord } from '../../shared/utils/types.js';
import type { CompanionUiInteractions } from './companion-ui-interactions.js';
import { CompanionUiReplyDeltaStream } from './companion-ui-reply-deltas.js';
import type { CompanionUiSpeechSession } from '../../boundary/gateway/companion-ui-speech.js';

const log = createComponentLogger('CompanionUiAudioSocket');

/**
 * Who says more words this soon after a turn had not finished. It counts from
 * the end of the turn to the first words heard after it, which take most of a
 * second to be recognised.
 */
const GOES_ON_WITHIN_MS = 2_500;

interface ActiveAudioStream {
  readonly requestId: string;
  readonly session: CompanionUiAudioIngressSession;
  nextSequence: number;
  pendingWrites: number;
  writeChain: Promise<void>;
  stopping: boolean;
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
    onReplyDelta?: (text: string) => void,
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
  private closed = false;
  private startingRequestId: string | null = null;
  private active: ActiveAudioStream | null = null;
  /** The last stream, if it failed: its page may still send what it recorded before it heard of that. */
  private failed: string | null = null;
  /** The streams of this socket. The last words of one are answered after its microphone went off. */
  private readonly streams = new Set<string>();
  /** Spoken turns run one after another, whichever of the streams they came from. */
  private turns: Promise<void> = Promise.resolve();
  private turn: { readonly interactionId: string; readonly saidAt: number; interrupted: boolean } | null = null;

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
    if (!this.streams.has(control.requestId)) throw new Error('audio stream mismatch');
    if (control.type === 'audio.interrupt') {
      await this.interrupt();
      this.options.send({
        schemaVersion: 1,
        type: 'event',
        event: { type: 'action', data: 'interrupt' },
      });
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
    this.options.send({
      schemaVersion: 1,
      type: 'audio.stopped',
      requestId: audio.requestId,
    });
    return true;
  }

  /** Stops listening. A reply already being written goes on, as it does for a typed message. */
  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.startingRequestId = null;
    const audio = this.active;
    this.active = null;
    if (audio) this.stopListening(audio, reason);
  }

  private async start(requestId: string): Promise<void> {
    if (this.closed || this.startingRequestId || this.active) {
      throw new Error('audio stream denied');
    }
    this.options.reserveRequestId(requestId);
    this.startingRequestId = requestId;
    this.failed = null;
    const state: { failure: Error | null } = { failure: null };
    const isCurrent = () => !this.closed && this.startingRequestId === requestId;
    try {
      await this.options.refreshAuthority();
      if (!isCurrent()) return;
      const session = await this.options.ingress.start({
        companionId: this.options.companionId,
        onPartial: text => {
          if (!this.closed && this.active?.requestId === requestId) {
            if (text) this.goesOn();
            this.sendConversation('user', text, { live: true });
          }
        },
        onUtterance: text => {
          const saidAt = Date.now();
          this.goesOn();
          // Its turn begins later. Until then this line tells the page that the stream did not end in silence.
          if (this.active?.stopping) this.sendConversation('user', text, { live: true });
          this.turns = this.turns.then(() => this.deliverUtterance(requestId, text, saidAt)).catch(error => {
            log.warn('Companion UI spoken turn failed', { error: toErrorMessage(error) });
            this.failSocket();
          });
          return this.turns;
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
      this.active = {
        requestId,
        session,
        nextSequence: 0,
        pendingWrites: 0,
        writeChain: Promise.resolve(),
        stopping: false,
      };
      this.streams.add(requestId);
      this.options.send({ schemaVersion: 1, type: 'audio.ready', requestId });
    } finally {
      if (this.startingRequestId === requestId) this.startingRequestId = null;
    }
  }

  /** Ends her voice and the spoken turn that is running. Stopping never waits for a permission. */
  private async interrupt(): Promise<void> {
    this.stopTurn();
    await this.options.refreshAuthority();
  }

  private stopTurn(): void {
    this.options.speech?.stop();
    if (this.turn) {
      this.turn.interrupted = true;
      this.options.interactions.interrupt(this.turn.interactionId);
    }
  }

  /**
   * More words right after a turn: that was a pause between two sentences. She
   * lets go of the answer nobody has heard yet, and answers everything at once
   * after the rest; what was said so far stays in the conversation. Once she
   * can be heard, the page decides whether these words stop her.
   */
  private goesOn(): void {
    if (this.turn && !this.options.speech?.sounding && Date.now() - this.turn.saidAt < GOES_ON_WITHIN_MS) {
      this.stopTurn();
    }
  }

  private async deliverUtterance(requestId: string, transcript: string, saidAt: number): Promise<void> {
    const isOpen = () => !this.closed;
    if (!isOpen()) return;
    const actionRequestId = randomUUID();
    await this.options.refreshAuthority();
    const attachment = this.options.attachment();
    const effectiveTranscript = await this.options.screenTranscript({
      companionId: this.options.companionId,
      ...(attachment ? { attachment } : {}),
      requestId: actionRequestId,
      transcript,
    });
    if (!isOpen()) return;
    this.options.reserveRequestId(actionRequestId);
    const body = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      requestId: actionRequestId,
      action: 'companion.interact',
      resource: 'conversation.audio',
      body: { transcript: effectiveTranscript },
    }));
    const turn = { interactionId: actionRequestId, saidAt, interrupted: false };
    this.turn = turn;
    const aloud = this.options.speech?.beginTurn();
    // Her words are on the page while she writes them. It lets go of them where the turn ends without an answer.
    const written = new CompanionUiReplyDeltaStream(actionRequestId, ({ text }) => {
      if (isOpen() && !turn.interrupted) this.sendConversation('assistant', text, { live: true });
    });
    this.options.send({ schemaVersion: 1, type: 'audio.turn.started', requestId });
    this.sendConversation('user', effectiveTranscript, { final: true });
    try {
      const result = await this.options.interactions.run(
        actionRequestId,
        signal => this.options.dispatchAction(body, signal, text => {
          written.push(text);
          aloud?.write(text);
        }),
      );
      written.close();
      const content = responseContent(result);
      if (isOpen() && !turn.interrupted && content) {
        this.sendConversation('assistant', content, { final: true });
        aloud?.answer(result);
      }
    } catch (error) {
      if (!turn.interrupted) throw error;
    } finally {
      aloud?.end();
      this.turn = null;
      if (isOpen()) {
        this.options.send({ schemaVersion: 1, type: 'audio.turn.ended', requestId });
      }
    }
  }

  /** Ends listening and nothing else: what was understood is still answered, and the page may try again. */
  private reportFailure(requestId: string, error: Error): void {
    log.warn('Companion UI speech could not be transcribed', { error: toErrorMessage(error) });
    this.failed = requestId;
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
    if (this.turn) this.options.interactions.interrupt(this.turn.interactionId);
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
