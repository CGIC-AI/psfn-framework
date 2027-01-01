import type { TouchInteraction, TouchInteractions } from '../touch-interactions.js';
import type { CompanionUpload } from '../../../../src/shared/contracts/companion-attachments.js';
import type { DeviceLocationSample } from '../geolocation.js';
import { MAX_UNANSWERED_PCM_CHUNKS, PcmAudioNotUnderstoodError, type PcmAudioStream, type PcmAudioStreamPort } from './pcm-audio.js';
import type { HubToClientMessage } from '../protocol/events.js';
import {
  COMPANION_APPROVALS_V2_CAPABILITY,
  COMPANION_EMBODIMENT_CAPABILITY,
  COMPANION_UI_CONTACT_UNLINKED_CAPABILITY,
  COMPANION_UI_DIALOGUE_CAPABILITY,
  COMPANION_UI_REPLY_DELTAS_CAPABILITY,
  COMPANION_UI_SPEECH_CAPABILITY,
  COMPANION_UI_THREAD_HISTORY_CAPABILITY,
} from '../../../../src/shared/contracts/companion-relay.js';
import {
  companionUiAudioStreamAfter,
  encodeCompanionUiAudioChunk,
  parseCompanionUiAudioServerFrame,
  type CompanionUiAudioServerFrame,
} from '../../../../src/shared/contracts/companion-ui-audio.js';
import type { CompanionScreen } from '../../../../src/shared/contracts/companion-screen.js';
import type { CompanionView } from '../../../../src/shared/contracts/companion-sight.js';
import type {
  SatelliteHubClientEventMap,
  SatelliteHubConnectionState,
  SatelliteHubErrorEvent,
  SatelliteHubSession,
  SatelliteHubSnapshot,
  SatelliteHubUnsubscribe,
  SatelliteHubWebSocketFactory,
  SatelliteHubWebSocketLike,
  SpeechWanted,
} from './client.js';
import {
  cloneGatewaySession,
  decodeSocketText,
  mapCapabilities,
  parseAgentResponse,
  parseAttachmentReady,
  parseConfirmationResolution,
  parseGatewayEvent,
  parseGatewayResult,
  parseInterruptResult,
  parseReplyDelta,
  parseShardAgentResponse,
  parseShardDirectory,
  parseShardHistory,
  parseShardInterruptResult,
  parseThreadHistory,
  validCompanionRequestId,
  type AttachmentReady,
  type CompanionUiResource,
} from './gateway-protocol.js';

/** A browser lets a page close with 1000 or 3000 to 4999 only, and throws for the 1002 of the protocol. */
const PROTOCOL_ERROR = 4002;
const SOCKET_OPEN = 1;
const SOCKET_CLOSING = 2;
const SOCKET_CLOSED = 3;
const DEFAULT_MAX_BUFFERED_AUDIO_BYTES = 1_048_576;
const DEFAULT_MAX_PENDING_AUDIO_FRAMES = 32;
const VIEWS_MAX_BUFFERED_BYTES = 262_144;
/** Follows a hand on the picture closely enough, and is sparing with the 4,096 requests that the gateway takes on one socket. */
const SCREEN_PAUSE_MS = 400;

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

interface ActiveAudioStream {
  readonly requestId: string;
  readonly started: Deferred<PcmAudioStream>;
  phase: 'starting' | 'ready' | 'stopping' | 'failed';
  nextSequence: number;
  nextAckSequence: number;
  readonly pendingAcks: Map<number, Deferred>;
  stopped?: Deferred;
}

interface PendingAction {
  readonly resource: CompanionUiResource;
  readonly shardId?: string;
  readonly interactionId?: string;
}

interface SendActionOptions {
  readonly shardId?: string;
  readonly interactionId?: string;
}

interface PromptInteraction {
  readonly requestId: string;
  readonly shardId?: string;
}

/** Correlation state of one pending main-thread reply that may stream deltas. */
interface ReplyStream {
  nextSequence: number;
  rendered: boolean;
}

const STREAMED_REPLY_RESOURCES: ReadonlySet<CompanionUiResource> = new Set([
  'conversation.interact',
  'conversation.touch',
]);

export interface CompanionGatewayClientOptions {
  readonly url: string;
  readonly webSocketFactory?: SatelliteHubWebSocketFactory;
  readonly clock?: () => Date;
  readonly requestIdFactory?: () => string;
  readonly handshakeTimeoutMs?: number;
  readonly maxBufferedAudioBytes?: number;
  readonly hud?: boolean;
  readonly maxPendingAudioFrames?: number;
  /** Lost transport invalidates the browser's proof of account continuity. */
  readonly onAuthorityLost?: () => void;
}

type Listener = (event: SatelliteHubClientEventMap[keyof SatelliteHubClientEventMap]) => void;

/**
 * Browser client for the gateway-owned Companion UI action protocol. It
 * deliberately reuses the view store's event port, but never emits the legacy
 * Hub hello protocol and never places device/session/channel authority in a
 * browser frame.
 */
export class CompanionGatewayClient {
  readonly pcmAudio: PcmAudioStreamPort = Object.freeze({
    start: (former?: string) => this.startPcmAudioStream(former),
    write: (pcm: Uint8Array) => this.sendPcmAudio(pcm),
    stop: () => this.stopPcmAudioStream(),
  });
  private readonly listeners = new Map<keyof SatelliteHubClientEventMap, Set<Listener>>();
  private readonly pending = new Map<string, PendingAction>();
  private readonly clock: () => Date;
  private readonly requestIdFactory: () => string;
  private readonly handshakeTimeoutMs: number;
  private readonly maxBufferedAudioBytes: number;
  private readonly maxPendingAudioFrames: number;
  private socket: SatelliteHubWebSocketLike | null = null;
  private state: SatelliteHubConnectionState = 'idle';
  private ready = false;
  /** This page draws her body, and has a use for what it does. */
  private bodyShown = false;
  /** How the page draws it. */
  private screen: CompanionScreen | null = null;
  /** An older gateway refuses a session that describes its screen. */
  private takesScreen = false;
  /** What this gateway knows of the screen, as JSON. */
  private toldScreen = 'null';
  private screenPause: ReturnType<typeof setTimeout> | undefined;
  private speechWanted: SpeechWanted = 'conversation';
  /** Somebody speaks to her, or waits for the answer to it. */
  private conversingAloud = false;
  /** Every `session.configure` is answered by one `session.ready`. */
  private unansweredConfigures = 0;
  // Her voice can outlive the text result; keep its selector only for an explicit Stop.
  private lastAnswered: PromptInteraction | null = null;
  private activeAudio: ActiveAudioStream | null = null;
  /** Every stream this socket has opened: the last words of one are answered after it has stopped. */
  private readonly audioStreams = new Set<string>();
  /** The stream whose words she is answering now. */
  private spokenTurn: string | null = null;
  /** Words of her answer to it are on the page, and it is not complete. */
  private spokenWords = false;
  /** The person has said something, and she has not answered in words. */
  private awaitingWords = false;
  private authorizedShardId: string | null = null;
  private session: SatelliteHubSession = {};
  private readonly replyStreams = new Map<string, ReplyStream>();
  // Replies already asked to stop: their deltas in flight are dropped until the terminal.
  private readonly stoppedReplies = new Set<string>();

  constructor(private readonly options: CompanionGatewayClientOptions) {
    this.clock = options.clock ?? (() => new Date());
    this.requestIdFactory = options.requestIdFactory ?? (() => globalThis.crypto.randomUUID());
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000;
    this.maxBufferedAudioBytes = options.maxBufferedAudioBytes
      ?? DEFAULT_MAX_BUFFERED_AUDIO_BYTES;
    this.maxPendingAudioFrames = options.maxPendingAudioFrames
      ?? DEFAULT_MAX_PENDING_AUDIO_FRAMES;
    if (!Number.isSafeInteger(this.maxBufferedAudioBytes)
      || this.maxBufferedAudioBytes < 1
      || !Number.isSafeInteger(this.maxPendingAudioFrames)
      || this.maxPendingAudioFrames < 1) {
      throw new Error('Companion audio backpressure limit is invalid');
    }
  }

  on<K extends keyof SatelliteHubClientEventMap>(
    type: K,
    listener: (event: SatelliteHubClientEventMap[K]) => void,
  ): SatelliteHubUnsubscribe {
    let listeners = this.listeners.get(type);
    if (!listeners) {
      listeners = new Set<Listener>();
      this.listeners.set(type, listeners);
    }
    const wrapped = listener as Listener;
    listeners.add(wrapped);
    return () => listeners?.delete(wrapped);
  }

  snapshot(): SatelliteHubSnapshot {
    return {
      state: this.state,
      ready: this.ready,
      url: this.options.url,
      session: cloneGatewaySession(this.session),
    };
  }

  connect(): Promise<void> {
    if (this.state === 'connecting' || this.state === 'connected' || this.state === 'ready') {
      return Promise.resolve();
    }
    this.setState('connecting');
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error): void => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };
      const timeout = globalThis.setTimeout(() => {
        if (this.socket !== socket) {
          settle(new Error('Companion connection was replaced before attachment was ready'));
          return;
        }
        const error = this.emitLocalError('Companion attachment handshake timed out', false);
        settle(error);
        socket.close(PROTOCOL_ERROR, 'Handshake timeout');
      }, this.handshakeTimeoutMs);
      const socket = this.createSocket(this.options.url);
      this.socket = socket;
      this.attachSocketListener(socket, 'open', () => {
        if (this.socket !== socket) return;
        this.setState('connected');
        this.unansweredConfigures = 0;
        this.configure(socket);
      });
      this.attachSocketListener(socket, 'message', (raw) => {
        void this.handleRawSocketMessage(raw, socket).then((becameReady) => {
          if (becameReady) settle();
        });
      });
      this.attachSocketListener(socket, 'error', (cause) => {
        if (this.socket !== socket) return;
        const error = this.emitLocalError('Companion gateway websocket error', true, cause);
        if (!this.ready) settle(error);
      });
      this.attachSocketListener(socket, 'close', () => {
        if (this.socket !== socket) {
          settle(new Error('Companion gateway closed before attachment was ready'));
          return;
        }
        this.socket = null;
        this.forgetSession(new Error('Companion gateway closed during audio startup'));
        this.setState('closed');
        if (!settled) settle(new Error('Companion gateway closed before attachment was ready'));
        this.options.onAuthorityLost?.();
      });
    });
  }

  private configure(socket: SatelliteHubWebSocketLike): void {
    this.unansweredConfigures += 1;
    const screen = this.screenToTell();
    this.toldScreen = JSON.stringify(screen);
    socket.send(JSON.stringify({
      schemaVersion: 1,
      type: 'session.configure',
      eventCapabilities: [
        COMPANION_APPROVALS_V2_CAPABILITY,
        COMPANION_UI_REPLY_DELTAS_CAPABILITY,
        COMPANION_UI_THREAD_HISTORY_CAPABILITY,
        ...(this.bodyShown ? [COMPANION_EMBODIMENT_CAPABILITY] : []),
        ...(this.asksForSpeech() ? [COMPANION_UI_SPEECH_CAPABILITY] : []),
        COMPANION_UI_CONTACT_UNLINKED_CAPABILITY,
        ...(this.options.hud && this.asksForSpeech() ? [COMPANION_UI_DIALOGUE_CAPABILITY] : []),
      ],
      ...(screen ? { screen } : {}),
    }));
  }

  /**
   * Says whether this page draws her body. While it does, her movements arrive as
   * `embodiment.action`, beginning with how she looks now, and she knows that somebody can see them.
   */
  setBodyShown(shown: boolean): void {
    if (this.bodyShown === shown) return;
    this.bodyShown = shown;
    this.configureAgain();
  }

  /**
   * Says how this page draws her body, or null when it has nothing to say. She knows it while she answers. Call it
   * whenever anything about it changes: it is sent seldom, but always before the next thing the person says or does.
   */
  setScreen(screen: CompanionScreen | null): void {
    // Field by field: with anything else in it the gateway closes the connection.
    this.screen = screen && {
      form: screen.form, shot: screen.shot, backdrop: screen.backdrop, light: screen.light, figure: screen.figure, drawn: screen.drawn,
    };
    if (this.screenPause === undefined) this.tellScreen();
  }

  private screenToTell(): CompanionScreen | null {
    return this.bodyShown && this.takesScreen ? this.screen : null;
  }

  private tellScreen(): void {
    const { socket } = this;
    if (socket?.readyState !== SOCKET_OPEN || JSON.stringify(this.screenToTell()) === this.toldScreen) return;
    this.configure(socket);
    globalThis.clearTimeout(this.screenPause);
    this.screenPause = globalThis.setTimeout(() => {
      this.screenPause = undefined;
      this.tellScreen();
    }, SCREEN_PAUSE_MS);
  }

  /**
   * Gives her a look at what the person shows her. It belongs to the next thing they write or say, and a newer
   * one takes its place. An empty list takes back a look that waits. Does nothing where nobody would look.
   */
  showViews(views: readonly CompanionView[]): boolean {
    const { socket } = this;
    if (!this.session.takesViews || socket?.readyState !== SOCKET_OPEN) return false;
    // On a slow line her ears come first. The microphone holds sound back itself, so the browser's buffer does not show all of it.
    const soundWaits = (this.activeAudio?.pendingAcks.size ?? 0) >= MAX_UNANSWERED_PCM_CHUNKS - 1;
    // On a relayed HUD, audio acknowledgements can take a whole round trip
    // through the phone even when the local socket is clear. Allow one small
    // outward still in that case. The socket backlog limit always applies.
    const smallStill = this.options.hud && views.length === 1 && views[0]?.source === 'back_camera'
      && views[0].jpegBase64.length <= 131_072;
    if (views.length > 0
      && (this.session.activeShardId || (soundWaits && !smallStill) || (socket.bufferedAmount ?? 0) > VIEWS_MAX_BUFFERED_BYTES)) return false;
    socket.send(JSON.stringify({
      schemaVersion: 1,
      type: 'session.sight',
      views: views.map(({ source, jpegBase64 }) => ({ source, jpegBase64 })),
    }));
    return true;
  }

  private asksForSpeech(): boolean {
    return this.speechWanted === 'always' || (this.speechWanted === 'conversation' && this.conversingAloud);
  }

  /** Says which replies to this page should be read aloud. The session answers with `speech.v1` where the gateway can speak. */
  setSpeechWanted(wanted: SpeechWanted): void {
    const asked = this.asksForSpeech();
    this.speechWanted = wanted;
    if (this.asksForSpeech() !== asked) this.configureAgain();
  }

  private converseAloud(aloud: boolean): void {
    const asked = this.asksForSpeech();
    this.conversingAloud = aloud;
    if (this.asksForSpeech() !== asked) this.configureAgain();
  }

  /** What is written, or a touch, ends a spoken conversation, unless the last words are still to be answered. */
  private endSpokenConversation(): void {
    if (!this.activeAudio && !this.spokenTurn) this.converseAloud(false);
  }

  private configureAgain(): void {
    const { socket } = this;
    // Before that the first configure will say it.
    if (socket?.readyState === SOCKET_OPEN && (this.ready || this.unansweredConfigures > 0)) this.configure(socket);
  }

  private forgetSession(reason: Error): void {
    this.clearAudio(reason);
    this.ready = false;
    this.pending.clear();
    this.replyStreams.clear();
    this.stoppedReplies.clear();
    this.lastAnswered = null;
    this.audioStreams.clear();
    this.spokenTurn = null;
    this.spokenWords = false;
    this.awaitingWords = false;
    this.conversingAloud = false;
    this.takesScreen = false;
    this.authorizedShardId = null;
    this.session = {};
  }

  disconnect(): void {
    const socket = this.socket;
    this.socket = null;
    this.forgetSession(new Error('Companion gateway disconnected during audio streaming'));
    if (socket && socket.readyState !== SOCKET_CLOSED && socket.readyState !== SOCKET_CLOSING) {
      socket.close(1000, 'Companion UI disconnect');
    }
    this.setState('closed');
  }

  sendUserText(text: string, options?: { interrupt?: boolean; attachments?: readonly CompanionUpload[] }): void {
    const content = text.trim();
    if (!content) throw this.emitLocalError('Typed message is empty', false);
    const shardId = this.session.activeShardId;
    const attachments = options?.attachments;
    if (attachments && (shardId || !this.session.takesFiles || !attachments.length)) {
      throw this.emitLocalError('Files are unavailable in this thread', false);
    }
    if (shardId && shardId !== this.authorizedShardId) {
      throw this.emitLocalError('Selected shard has not been reauthorized', true);
    }
    // A new message talks over speech, and the gateway ends hers with it; a typed reply in progress is left to finish.
    if (options?.interrupt) this.emitInbound({ type: 'action', data: 'pause-audio' });
    this.endSpokenConversation();
    if (shardId) this.sendAction('shards.interact', 'companion.interact', { shardId, content }, { shardId });
    else this.sendAction('conversation.interact', 'companion.interact', { content, ...(attachments ? { attachments } : {}) });
    this.lastAnswered = null;
    this.emitInbound({ type: 'message', data: { role: 'user', content, final: true } });
  }

  private startPcmAudioStream(former?: string): Promise<PcmAudioStream> {
    const socket = this.socket;
    if (!this.ready || !socket || socket.readyState !== SOCKET_OPEN) {
      throw this.emitLocalError('Companion gateway is not ready for audio', true);
    }
    if (!this.session.capabilities?.input?.includes('microphone_pcm')) {
      throw this.emitLocalError('Companion gateway did not authorize microphone audio', true);
    }
    if (this.activeAudio && this.activeAudio.phase !== 'failed') {
      // Off and on again: the last words of the first stream are still being written down.
      const { stopped } = this.activeAudio;
      if (stopped) return stopped.promise.catch(() => undefined).then(() => this.startPcmAudioStream(former));
      throw this.emitLocalError('Companion audio stream is already active', true);
    }
    const ownId = this.requestIdFactory();
    const requestId = former === undefined ? ownId : companionUiAudioStreamAfter(ownId, former);
    if (!validCompanionRequestId(requestId) || this.pending.has(requestId)) {
      throw this.emitLocalError('Companion audio request identifier is invalid', true);
    }
    const started = createDeferred<PcmAudioStream>();
    const audio: ActiveAudioStream = {
      requestId,
      started,
      phase: 'starting',
      nextSequence: 0,
      nextAckSequence: 0,
      pendingAcks: new Map(),
    };
    this.activeAudio = audio;
    if (this.speaks()) this.converseAloud(true);
    this.tellScreen();
    try {
      socket.send(JSON.stringify({ schemaVersion: 1, type: 'audio.start', requestId }));
    } catch (error) {
      this.activeAudio = null;
      const resolved = this.emitLocalError('Companion audio stream could not be started', true, error);
      started.reject(resolved);
      throw resolved;
    }
    return started.promise;
  }

  private sendPcmAudio(pcm: Uint8Array): Promise<void> {
    const socket = this.socket;
    const audio = this.activeAudio;
    if (audio?.phase === 'failed') return Promise.reject(new PcmAudioNotUnderstoodError());
    if (!this.ready || !socket || socket.readyState !== SOCKET_OPEN
      || !audio || audio.phase !== 'ready') {
      throw this.emitLocalError('Companion audio stream is not ready', true);
    }
    const frame = encodeCompanionUiAudioChunk(audio.nextSequence, pcm);
    if (audio.pendingAcks.size >= this.maxPendingAudioFrames) {
      throw this.emitLocalError('Companion audio backpressure limit was reached', true);
    }
    if ((socket.bufferedAmount ?? 0) + frame.byteLength > this.maxBufferedAudioBytes) {
      throw this.emitLocalError('Companion audio backpressure limit was reached', true);
    }
    const sequence = audio.nextSequence;
    const acknowledged = createDeferred();
    audio.pendingAcks.set(sequence, acknowledged);
    try {
      socket.send(frame);
      audio.nextSequence = (audio.nextSequence + 1) >>> 0;
    } catch (error) {
      audio.pendingAcks.delete(sequence);
      throw this.emitLocalError('Companion audio chunk could not be sent', true, error);
    }
    return acknowledged.promise;
  }

  private stopPcmAudioStream(): Promise<void> {
    const audio = this.activeAudio;
    if (!audio) return Promise.resolve();
    if (audio.phase === 'starting') {
      return audio.started.promise.then(() => this.stopPcmAudioStream());
    }
    if (audio.phase === 'stopping') return audio.stopped?.promise ?? Promise.resolve();
    if (audio.phase === 'failed') {
      this.activeAudio = null;
      return Promise.reject(new PcmAudioNotUnderstoodError());
    }
    const socket = this.socket;
    if (!socket || socket.readyState !== SOCKET_OPEN) {
      this.clearAudio(new Error('Companion gateway closed before audio could stop'));
      return Promise.reject(new Error('Companion gateway closed before audio could stop'));
    }
    const stopped = createDeferred();
    audio.phase = 'stopping';
    audio.stopped = stopped;
    try {
      socket.send(JSON.stringify({
        schemaVersion: 1,
        type: 'audio.stop',
        requestId: audio.requestId,
      }));
    } catch (error) {
      const resolved = this.emitLocalError('Companion audio stream could not be stopped', true, error);
      this.clearAudio(resolved);
      return Promise.reject(resolved);
    }
    return stopped.promise;
  }

  private speaks(): boolean {
    return Boolean(this.session.capabilities?.output?.includes('streamed_audio'));
  }

  /** The oldest reply still being generated: the companion answers a thread in order. */
  private runningInteraction(): PromptInteraction | null {
    for (const [requestId, { resource, shardId }] of this.pending) {
      if (this.stoppedReplies.has(requestId)) continue;
      if (STREAMED_REPLY_RESOURCES.has(resource)) return { requestId };
      // The gateway lets only a session that can hear speech stop a shard.
      if (resource === 'shards.interact' && this.speaks()) return { requestId, ...(shardId ? { shardId } : {}) };
    }
    return null;
  }

  /** Ends the reply that is being written, or her voice. She falls silent here without waiting for the gateway. */
  interrupt(): void {
    this.emitInbound({ type: 'action', data: 'pause-audio' });
    this.sendInterrupt();
    if (!this.activeAudio) this.converseAloud(false);
  }

  private sendInterrupt(): void {
    const running = this.runningInteraction();
    // A spoken question may wait behind the reply that is on the page.
    const read = running && this.replyStreams.get(running.requestId)?.rendered;
    const stream = read ? undefined : this.spokenTurn ?? (running ? undefined : [...this.audioStreams].at(-1));
    const socket = this.socket;
    if (stream && socket?.readyState === SOCKET_OPEN) {
      try {
        socket.send(JSON.stringify({
          schemaVersion: 1,
          type: 'audio.interrupt',
          requestId: stream,
        }));
      } catch (error) {
        throw this.emitLocalError('Companion audio turn could not be interrupted', true, error);
      }
      return;
    }
    const interaction = running ?? this.lastAnswered;
    if (!interaction) return;
    const { requestId: interactionId, shardId } = interaction;
    if (running) this.stoppedReplies.add(interactionId);
    this.sendAction(
      shardId ? 'shards.interrupt' : 'conversation.interrupt',
      'companion.interact',
      shardId ? { shardId, interactionId } : { interactionId },
      {
        ...(shardId ? { shardId } : {}),
        interactionId,
      },
    );
  }

  refreshShards(): void {
    this.sendAction('shards.list', 'companion.read', {});
  }

  /** True when the gateway granted this session its main-thread history read. */
  canReadThreadHistory(): boolean {
    return this.ready
      && this.socket?.readyState === SOCKET_OPEN
      && Boolean(this.session.eventCapabilities?.includes(COMPANION_UI_THREAD_HISTORY_CAPABILITY));
  }

  /**
   * Request the authorized durable main-thread transcript. The server derives
   * the thread from this session's own authority; a shard selection made
   * before the result arrives discards it.
   */
  readThreadHistory(): void {
    if (!this.canReadThreadHistory()) {
      throw this.emitLocalError('Companion gateway did not grant thread history', true);
    }
    if (this.session.activeShardId) return;
    this.sendAction('conversation.history', 'companion.read', {});
  }

  selectShard(shardId: string | null): void {
    if (shardId === null) {
      delete this.session.activeShardId;
      this.authorizedShardId = null;
      this.emit('session', cloneGatewaySession(this.session));
      return;
    }
    if (!this.session.shards?.some(entry => entry.shardId === shardId)) {
      throw this.emitLocalError('Selected shard is not in the server directory', true);
    }
    this.session = { ...this.session, activeShardId: shardId };
    this.authorizedShardId = null;
    this.emit('session', cloneGatewaySession(this.session));
    this.sendAction(
      'shards.history',
      'companion.read',
      { shardId },
      { shardId },
    );
  }

  sendApprovalDecision(id: string, decision: 'approve' | 'deny'): void {
    this.sendAction('confirmations.resolve', 'confirmations.resolve', { id, decision });
  }

  sendTouchInteraction({ next, ...first }: TouchInteractions): void {
    this.endSpokenConversation();
    const body = ({ kind, region, count, durationMs }: TouchInteraction) => ({ kind, region, count, durationMs });
    this.sendAction('conversation.touch', 'companion.interact', { ...body(first), ...next && { next: next.map(body) } });
  }

  /**
   * The gateway transport reaches PSFN directly — there is no satellite hub in
   * the path to geofence coordinates into a place label. Raw lat/lon must never
   * cross into PSFN, so this transport does not carry `device.location`.
   */
  supportsDeviceLocation(): boolean {
    return false;
  }

  sendDeviceLocation(_sample: DeviceLocationSample): void {
    // Fail closed: forwarding coordinates over the gateway would move raw
    // lat/lon into PSFN, violating the 7ang.8 privacy invariant. device.location
    // is valid only on a coordinate-terminating hub transport.
    throw this.emitLocalError(
      'device.location is unsupported on the gateway transport: raw coordinates must terminate at a satellite hub',
      false,
    );
  }

  private sendAction(
    resource: CompanionUiResource,
    action: 'companion.read' | 'companion.interact' | 'confirmations.resolve',
    body: Record<string, unknown>,
    options: SendActionOptions = {},
  ): string {
    const socket = this.socket;
    if (!this.ready || !socket || socket.readyState !== SOCKET_OPEN) {
      throw this.emitLocalError('Companion gateway is not ready', false);
    }
    const requestId = this.requestIdFactory();
    if (!validCompanionRequestId(requestId) || this.pending.has(requestId)
      || this.activeAudio?.requestId === requestId) {
      throw this.emitLocalError('Companion request identifier is invalid', false);
    }
    if (action === 'companion.interact') this.tellScreen();
    const frame = { schemaVersion: 1, requestId, action, resource, body };
    if (STREAMED_REPLY_RESOURCES.has(resource)
      && this.session.eventCapabilities?.includes(COMPANION_UI_REPLY_DELTAS_CAPABILITY)) {
      this.replyStreams.set(requestId, { nextSequence: 0, rendered: false });
    }
    this.pending.set(requestId, {
      resource,
      ...(options.shardId ? { shardId: options.shardId } : {}),
      ...(options.interactionId ? { interactionId: options.interactionId } : {}),
    });
    try {
      socket.send(JSON.stringify(frame));
    } catch (error) {
      this.pending.delete(requestId);
      this.replyStreams.delete(requestId);
      throw this.emitLocalError('Companion action could not be sent', false, error);
    }
    return requestId;
  }

  private async handleRawSocketMessage(raw: unknown, socket: SatelliteHubWebSocketLike): Promise<boolean> {
    const text = await decodeSocketText(raw);
    if (this.socket !== socket) return false;
    if (text === null) return this.failProtocol('Unsupported websocket payload');
    let value: unknown;
    try {
      value = JSON.parse(text) as unknown;
    } catch (error) {
      return this.failProtocol('Companion gateway returned invalid JSON', error);
    }
    const ready = parseAttachmentReady(value);
    if (ready) {
      if (this.unansweredConfigures === 0) return this.failProtocol('Duplicate attachment-ready frame');
      this.unansweredConfigures -= 1;
      if (!this.ready) { this.applyReady(ready); return true; }
      // So it is after each new description of the screen, and then nobody has to draw the page again.
      if (ready.eventCapabilities.join() === this.session.eventCapabilities?.join()) return false;
      this.session = { ...this.session, eventCapabilities: [...ready.eventCapabilities] };
      this.emit('session', cloneGatewaySession(this.session));
      return false;
    }
    const audioFrame = parseCompanionUiAudioServerFrame(value);
    if (audioFrame) return this.consumeAudioFrame(audioFrame);
    const event = parseGatewayEvent(value);
    if (event) {
      if (!this.ready || (event.type === 'approval.requested'
        && !this.session.eventCapabilities?.includes(COMPANION_APPROVALS_V2_CAPABILITY))) {
        return this.failProtocol('Companion event arrived before approvals.v2 was acknowledged');
      }
      // Only a spoken turn answers in events.
      if (event.type === 'message' && event.data.role === 'assistant') {
        this.spokenWords = event.data.live === true && event.data.final !== true;
        // Its own turn ends only after these words.
        if (event.data.final) Object.assign(event.data, this.stillOpen(null));
      }
      this.emitInbound(event);
      return false;
    }
    const delta = parseReplyDelta(value);
    if (delta) return this.consumeReplyDelta(delta.requestId, delta.sequence, delta.text);
    const result = parseGatewayResult(value);
    if (!result) return this.failProtocol('Companion gateway frame was malformed');
    if (!result.ok && result.failure === 'cancelled') return this.consumeCancelled(result.requestId);
    if (!result.ok && result.failure === 'contact_unlinked') return this.consumeContactUnlinked(result.requestId);
    if (!result.ok) {
      if (result.failure === 'internal_error') {
        this.emitLocalError('Companion action failed on the server', true);
      } else {
        this.emitLocalError('Companion action was denied', true);
      }
      return false;
    }
    const pending = this.pending.get(result.requestId);
    if (!pending) return this.failProtocol('Companion result did not match a pending request');
    this.pending.delete(result.requestId);
    this.stoppedReplies.delete(result.requestId);
    this.consumeResult(result.requestId, pending, result.result);
    return false;
  }

  /**
   * Render one correlated reply chunk as the live assistant message. A delta
   * for a request that is not a pending streamed reply, or out of sequence,
   * is a protocol violation. A shard selection hides main-thread text exactly
   * as it hides the final reply.
   */
  private consumeReplyDelta(requestId: string, sequence: number, text: string): false {
    const stream = this.replyStreams.get(requestId);
    if (!this.ready || !stream || !this.pending.has(requestId)) {
      return this.failProtocol('Companion reply delta did not match a pending reply');
    }
    if (sequence !== stream.nextSequence) {
      return this.failProtocol('Companion reply delta arrived out of sequence');
    }
    stream.nextSequence += 1;
    if (this.stoppedReplies.has(requestId) || this.session.activeShardId) return false;
    stream.rendered = true;
    this.emitInbound({
      type: 'message',
      data: { role: 'assistant', content: text, live: true, final: false },
    });
    return false;
  }

  /** An interrupted turn's terminal: stop rendering it and keep the socket. */
  private consumeCancelled(requestId: string): false {
    const pending = this.pending.get(requestId);
    if (!pending || (pending.resource !== 'shards.interact' && !STREAMED_REPLY_RESOURCES.has(pending.resource))) {
      return this.failProtocol('Companion cancellation did not match a pending reply');
    }
    this.pending.delete(requestId);
    this.stoppedReplies.delete(requestId);
    this.replyStreams.delete(requestId);
    this.emitInbound({ type: 'assistant.interrupted', sessionId: this.session.sessionId ?? '', ...this.stillOpen() });
    return false;
  }

  /** She never got this message. A spoken one has no request here, and its turn has ended already. */
  private consumeContactUnlinked(requestId: string): false {
    if (requestId) {
      const pending = this.pending.get(requestId);
      if (!pending || !STREAMED_REPLY_RESOURCES.has(pending.resource)) {
        return this.failProtocol('Companion refusal did not match a pending message');
      }
      this.pending.delete(requestId);
      this.stoppedReplies.delete(requestId);
      this.finishWithoutWords(this.finishReplyStream(requestId));
    }
    this.emit('error', {
      message: 'Your account is not linked to a contact here, so your message was not delivered. '
        + 'The owner of this installation can repair that.',
      recoverable: true,
      scope: 'contact',
    });
    return false;
  }

  /** Close one streamed reply at its terminal; true when live text must be cleared. */
  private finishReplyStream(requestId: string): boolean {
    const stream = this.replyStreams.get(requestId);
    this.replyStreams.delete(requestId);
    return stream?.rendered === true;
  }

  private applyReady(ready: AttachmentReady): void {
    const capabilities = mapCapabilities(ready.capabilities, ready.telemetryScopes);
    this.session = {
      deviceId: ready.device.id,
      deviceName: ready.device.label,
      ...(ready.place ? { place: { id: ready.place.id, name: ready.place.label } } : {}),
      capabilities,
      eventCapabilities: [...ready.eventCapabilities],
      canListShards: ready.telemetryScopes.includes('status'),
      // Only a gateway that knows of her body knows the frame. An older one closes the connection over it.
      takesViews: ready.capabilities.includes('vision') && ready.capabilities.includes('avatar'),
      takesFiles: ready.capabilities.includes('image_upload'),
    };
    this.takesScreen = ready.capabilities.includes('avatar');
    this.ready = true;
    this.setState('ready');
    this.emit('session', cloneGatewaySession(this.session));
    this.tellScreen();
  }

  private consumeAudioFrame(frame: CompanionUiAudioServerFrame): false {
    if (frame.type === 'audio.turn.started') {
      if (!this.audioStreams.has(frame.requestId) || this.spokenTurn) {
        return this.failProtocol('Companion audio turn started out of order');
      }
      this.spokenTurn = frame.requestId;
      return false;
    }
    if (frame.type === 'audio.turn.ended') {
      // The text is complete; her voice may still be on its way.
      if (this.spokenTurn !== frame.requestId) {
        return this.failProtocol('Companion audio turn ended out of order');
      }
      this.spokenTurn = null;
      this.finishWithoutWords(this.spokenWords);
      this.spokenWords = false;
      return false;
    }
    const audio = this.activeAudio;
    if (!audio || audio.requestId !== frame.requestId) {
      return this.failProtocol('Companion audio frame did not match the active stream');
    }
    if (frame.type === 'audio.ready') {
      if (audio.phase !== 'starting') {
        return this.failProtocol('Companion audio stream became ready out of order');
      }
      audio.phase = 'ready';
      this.audioStreams.add(audio.requestId);
      audio.started.resolve({ id: audio.requestId, ...(frame.taken === undefined ? {} : { taken: frame.taken }) });
      return false;
    }
    if (frame.type === 'audio.failed') {
      if (audio.phase === 'failed') return this.failProtocol('Companion audio stream failed twice');
      const running = audio.phase === 'ready';
      this.clearAudio(new PcmAudioNotUnderstoodError());
      if (running) {
        // Whoever holds the microphone learns it with the next chunk, or when it is switched off.
        audio.phase = 'failed';
        this.activeAudio = audio;
      }
      this.emitInbound({ type: 'message', data: { role: 'user', content: '', live: true } });
      return false;
    }
    if (frame.type === 'audio.ack') {
      if ((audio.phase !== 'ready' && audio.phase !== 'stopping') || frame.sequence !== audio.nextAckSequence
        || frame.sequence >= audio.nextSequence) {
        return this.failProtocol('Companion audio acknowledgement was out of order');
      }
      const acknowledged = audio.pendingAcks.get(frame.sequence);
      if (!acknowledged) {
        return this.failProtocol('Companion audio acknowledgement was not pending');
      }
      audio.pendingAcks.delete(frame.sequence);
      audio.nextAckSequence = (audio.nextAckSequence + 1) >>> 0;
      acknowledged.resolve();
      return false;
    }
    if (audio.phase !== 'stopping' || !audio.stopped || audio.pendingAcks.size > 0) {
      return this.failProtocol('Companion audio stream stopped out of order');
    }
    this.activeAudio = null;
    audio.stopped.resolve();
    return false;
  }

  private clearAudio(error: Error): void {
    const audio = this.activeAudio;
    this.activeAudio = null;
    if (!audio) return;
    if (audio.phase === 'starting') audio.started.reject(error);
    if (audio.phase === 'stopping') audio.stopped?.reject(error);
    for (const pending of audio.pendingAcks.values()) pending.reject(error);
    audio.pendingAcks.clear();
  }

  private consumeResult(requestId: string, pending: PendingAction, result: unknown): void {
    switch (pending.resource) {
      case 'conversation.history': {
        const messages = parseThreadHistory(result);
        if (!messages) {
          this.failProtocol('Companion thread history was malformed');
          return;
        }
        if (this.session.activeShardId) return;
        this.emit('history', { messages });
        return;
      }
      case 'conversation.interact':
      case 'conversation.touch': {
        const liveRendered = this.finishReplyStream(requestId);
        const response = parseAgentResponse(result);
        if (!response) {
          this.failProtocol('Companion response was malformed');
          return;
        }
        if (this.speaks()) this.lastAnswered = { requestId };
        if (pending.resource === 'conversation.interact' && this.session.activeShardId) return;
        this.finish(response.content, liveRendered);
        return;
      }
      case 'shards.list': {
        const shards = parseShardDirectory(result);
        if (!shards) {
          this.failProtocol('Shard directory was malformed');
          return;
        }
        const activeStillListed = this.session.activeShardId
          && shards.some(entry => entry.shardId === this.session.activeShardId);
        this.session = {
          ...this.session,
          shards: [...shards],
          ...(activeStillListed ? { activeShardId: this.session.activeShardId } : {}),
        };
        if (!activeStillListed) this.authorizedShardId = null;
        this.emit('session', cloneGatewaySession(this.session));
        return;
      }
      case 'shards.history': {
        const shardId = pending.shardId;
        if (!shardId) {
          this.failProtocol('Shard history lost its selector');
          return;
        }
        const history = parseShardHistory(result, shardId);
        if (!history) {
          this.failProtocol('Shard history was malformed');
          return;
        }
        if (this.session.activeShardId !== shardId) return;
        this.authorizedShardId = shardId;
        for (const message of history) {
          this.emitInbound({
            type: 'message',
            data: { role: message.role, content: message.content, final: true },
          });
        }
        return;
      }
      case 'shards.interact': {
        const shardId = pending.shardId;
        if (!shardId) {
          this.failProtocol('Shard response lost its selector');
          return;
        }
        const response = parseShardAgentResponse(result, shardId);
        if (!response) {
          this.failProtocol('Shard response was malformed');
          return;
        }
        if (this.session.activeShardId === shardId && this.authorizedShardId === shardId) this.finish(response.content);
        return;
      }
      case 'conversation.interrupt':
        if (!parseInterruptResult(result, pending.interactionId ?? null)) {
          this.failProtocol('Interrupt result was malformed');
          return;
        }
        if (this.lastAnswered?.requestId === pending.interactionId) this.lastAnswered = null;
        return;
      case 'shards.interrupt': {
        const shardId = pending.shardId;
        if (!shardId
          || !parseShardInterruptResult(result, shardId, pending.interactionId ?? null)) {
          this.failProtocol('Shard interrupt result was malformed');
          return;
        }
        return;
      }
      case 'confirmations.resolve': {
        const resolved = parseConfirmationResolution(result);
        if (!resolved) {
          this.failProtocol('Confirmation result was malformed');
          return;
        }
        this.emitInbound({
          type: 'approval.resolved',
          data: {
            id: resolved.id,
            status: resolved.status,
            resolvedAt: this.clock().toISOString(),
          },
        });
      }
    }
  }

  /** Shows what she answered in the end. */
  private finish(content: string, streamed = false): void {
    if (content) this.emitInbound({ type: 'message', data: { role: 'assistant', content, final: true, ...this.stillOpen() } });
    else this.finishWithoutWords(streamed);
  }

  /**
   * She has nodded, or was stopped before her first word. An empty message says so: what was streamed
   * goes, and nobody waits for her any more, unless she has something else to answer.
   */
  private finishWithoutWords(streamed = false): void {
    const open = this.stillOpen();
    const waiting = this.awaitingWords && !open.more;
    if (streamed || waiting) this.emitInbound({ type: 'message', data: { role: 'assistant', content: '', final: true, ...open } });
  }

  /** Whether she has something else to answer here, after what has just ended. */
  private stillOpen(spokenTurn = this.spokenTurn): { more?: true } {
    const running = this.runningInteraction();
    return spokenTurn || (running && running.shardId === this.session.activeShardId) ? { more: true } : {};
  }

  private emitInbound(message: HubToClientMessage): void {
    if (message.type === 'message' && message.data.final) this.awaitingWords = message.data.role === 'user' || message.data.more === true;
    if (message.type === 'assistant.interrupted' && message.more) this.awaitingWords = true;
    this.emit('inbound', { message });
  }

  private failProtocol(message: string, cause?: unknown): false {
    this.emitLocalError(message, false, cause);
    this.socket?.close(PROTOCOL_ERROR, 'Protocol error');
    return false;
  }

  private createSocket(url: string): SatelliteHubWebSocketLike {
    if (this.options.webSocketFactory) return this.options.webSocketFactory(url);
    if (!globalThis.WebSocket) throw this.emitLocalError('No WebSocket implementation is available', false);
    return new globalThis.WebSocket(url) as SatelliteHubWebSocketLike;
  }

  private attachSocketListener(
    socket: SatelliteHubWebSocketLike,
    type: 'open' | 'message' | 'error' | 'close',
    listener: (event?: unknown) => void,
  ): void {
    if (socket.addEventListener) {
      socket.addEventListener(type, listener);
      return;
    }
    if (socket.on) {
      socket.on(type, (...args) => listener(args[0]));
      return;
    }
    throw this.emitLocalError('WebSocket implementation does not expose an event API', false);
  }

  private setState(next: SatelliteHubConnectionState): void {
    if (this.state === next) return;
    const previous = this.state;
    this.state = next;
    this.emit('state', { previous, current: next });
  }

  private emitLocalError(message: string, recoverable: boolean, cause?: unknown): Error {
    const error = cause instanceof Error ? cause : new Error(message);
    if (!recoverable) {
      this.ready = false;
      this.setState('error');
    }
    const event: SatelliteHubErrorEvent = { message, recoverable, ...(cause ? { cause } : {}) };
    this.emit('error', event);
    return error;
  }

  private emit<K extends keyof SatelliteHubClientEventMap>(
    type: K,
    event: SatelliteHubClientEventMap[K],
  ): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
