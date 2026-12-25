import type {
  SatelliteHubClientEventMap,
  SatelliteHubConnectionState,
  SatelliteHubErrorEvent,
  SatelliteHubInboundEvent,
  SatelliteHubSession,
  SatelliteHubSnapshot,
  SatelliteHubStateEvent,
  SatelliteHubThreadHistoryEvent,
  SpeechWanted,
} from '../api/client.js';
import type { PcmAudioStreamPort } from '../api/pcm-audio.js';
import type {
  ApprovalAttribution,
  ApprovalGrantMode,
  ApprovalResolvedStatus,
  ApprovalSourceSystem,
  EmotionAcacAxisScore,
  EmotionDiscreteScore,
  EmotionSnapshotTrigger,
  EmotionVector,
  HubToClientMessage,
  DeviceLocationRejectionReason,
  ToolActivityPhase,
} from '../protocol/events.js';
import type { TouchInteraction } from '../touch-interactions.js';
import {
  classifyPlaybackSignal,
  cloneVoicePlaybackState,
  consumeUtterance,
  createVoicePlaybackState,
  reduceVoicePlayback,
  resetVoicePlayback,
  type VoicePlaybackState,
} from '../audio/frame-reassembly.js';
import type { DeviceLocationSample } from '../geolocation.js';
import { hydrateThreadHistory } from './thread-history.js';
import { COMPANION_EMBODIMENT_CAPABILITY } from '../../../../src/shared/contracts/companion-relay.js';
import { markBrokenOff } from '../../../../src/shared/utils/broken-off.js';
import type { CompanionScreen } from '../../../../src/shared/contracts/companion-screen.js';
import type { CompanionView } from '../../../../src/shared/contracts/companion-sight.js';
import type { EmbodimentActionPayload } from '../../../../src/shared/contracts/embodiment-action.js';
import type { ArrivedMovement } from '../embodiment/movements.js';

export type { VoicePlaybackState, CompletedUtterance } from '../audio/frame-reassembly.js';

export type HubStreamConnection =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'ready'
  | 'disconnected'
  | 'failed';

export type HubStreamPhase = 'idle' | 'listening' | 'responding' | 'interrupted' | 'failed';

export interface HubStreamMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  live: boolean;
  final: boolean;
  sequence: number;
  receivedAt: string;
  sessionId?: string;
  channelId?: string;
  /** A message whose reply this connection will not carry: still being written, or none is coming. */
  reply?: 'pending' | 'missing';
  /** Live words of hers in answer to something said aloud. */
  spoken?: boolean;
  /** Live words of the person that were there when she began to speak. She answers them next, and they do not stop her. */
  waits?: boolean;
}

/** Her voice is not kept: it is some 200 MB an hour, and what plays it has its own state. */
type LoggedMessage = Exclude<HubToClientMessage, { type: 'audio' }>;

export interface HubStreamEventLogEntry {
  sequence: number;
  receivedAt: string;
  type: LoggedMessage['type'];
  sessionId?: string;
  channelId?: string;
  message: LoggedMessage;
}

export interface HubStreamFailure {
  message: string;
  recoverable: boolean;
  at: string;
  cause?: unknown;
  scope?: 'speech';
}

export type ApprovalEntryStatus = 'pending' | ApprovalResolvedStatus;

/** Raw accumulated approval request/resolution, keyed by id. */
export interface ApprovalStreamEntry {
  id: string;
  title: string;
  requestedAt: string;
  expiresAt?: string;
  redactedContext: string;
  status: ApprovalEntryStatus;
  resolvedAt?: string;
  // ── v2 (approvals.v2) — additive, optional; present only for v2 frames ──
  sourceSystem?: ApprovalSourceSystem;
  attribution?: ApprovalAttribution;
  action?: string;
  scope?: string;
  reason?: string;
  grantMode?: ApprovalGrantMode;
}

/** Terminal approval outcome retained even when its request arrived via a fleet snapshot. */
export interface ApprovalStreamResolution {
  status: ApprovalResolvedStatus;
  resolvedAt: string;
}

/** Raw accumulated artifact-shelf item from `artifact.created`. */
export interface ArtifactStreamItem {
  id: string;
  label: string;
  mediaType: string;
  provenance: string;
  createdAt: string;
  previewable: boolean;
}

export type ArtifactPreviewStatus = 'loading' | 'ready' | 'denied' | 'expired' | 'error';

/** Correlated preview-fetch state for one artifact, keyed by artifactId. */
export interface ArtifactPreviewStreamState {
  status: ArtifactPreviewStatus;
  requestId: string;
  mediaType?: string;
  /** base64-encoded preview payload, present only when status is 'ready' */
  data?: string;
  message?: string;
}

/**
 * The latest redacted emotion snapshot, retained as current companion affect.
 * Only the newest snapshot is kept — this is a state projection, not a log. The
 * sprite layer derives the emotional base from it and decays to a neutral
 * default once the snapshot is older than the staleness window (never a stuck
 * expression), so downstream reads MUST consult `receivedAt`.
 */
export interface EmotionSnapshotStreamEntry {
  trigger: EmotionSnapshotTrigger;
  vad: EmotionVector;
  mood: EmotionVector;
  discrete: EmotionDiscreteScore[];
  confidence: number;
  acacAxes?: EmotionAcacAxisScore[];
  /** ISO timestamp of the snapshot sample (server clock). */
  timestamp: string;
  sequence: number;
  /** ISO timestamp the frame was received (client clock; use for staleness). */
  receivedAt: string;
}

/** One tool-activity lifecycle event, grouped downstream by `id`. */
export interface ToolActivityStreamEntry {
  id: string;
  tool: string;
  phase: ToolActivityPhase;
  detail?: string;
  timestamp: string;
  sequence: number;
  receivedAt: string;
}

interface DeviceLocationStreamStatus {
  status: 'located' | 'unzoned' | 'poor_accuracy' | 'rejected';
  reason?: DeviceLocationRejectionReason;
  receivedAt: string;
}

export interface HubStreamState {
  connection: HubStreamConnection;
  phase: HubStreamPhase;
  status: string | null;
  session: SatelliteHubSession | null;
  messages: HubStreamMessage[];
  liveUser: HubStreamMessage | null;
  liveAssistant: HubStreamMessage | null;
  events: HubStreamEventLogEntry[];
  failure: HubStreamFailure | null;
  approvals: ApprovalStreamEntry[];
  approvalResolutions: Record<string, ApprovalStreamResolution>;
  artifacts: ArtifactStreamItem[];
  artifactPreviews: Record<string, ArtifactPreviewStreamState>;
  toolActivity: ToolActivityStreamEntry[];
  /** Latest redacted emotion snapshot, or null when none received / authority cleared. */
  emotion: EmotionSnapshotStreamEntry | null;
  /** Her last automatic expression and the last thing she chose to do, in the order they came. */
  movements: readonly ArrivedMovement[];
  /**
   * The backdrop she picked last, and the light. A connection that comes back brings them again. The `id` of her
   * decision tells whether the page has followed it already: the person may have picked something else since.
   */
  chosenBackdrop: { id: string; word: NonNullable<EmbodimentActionPayload['backdrop']> } | null;
  chosenLight: { id: string; word: NonNullable<EmbodimentActionPayload['light']> } | null;
  /** Latest coordinate-free location resolution result from the Hub. */
  deviceLocation: DeviceLocationStreamStatus | null;
  voicePlayback: VoicePlaybackState;
  sequence: number;
  updatedAt: string;
}

export type HubStreamReducerEvent =
  | { type: 'client.state'; event: SatelliteHubStateEvent; at: string }
  | { type: 'client.session'; session: SatelliteHubSession; at: string }
  | { type: 'client.error'; event: SatelliteHubErrorEvent; at: string }
  | { type: 'client.history'; event: SatelliteHubThreadHistoryEvent; at: string }
  | { type: 'hub.inbound'; event: SatelliteHubInboundEvent; at: string }
  | { type: 'artifact.preview.request'; requestId: string; artifactId: string; at: string }
  | { type: 'artifact.preview.timeout'; requestId: string; artifactId: string; at: string }
  | { type: 'voice.consume'; utteranceId: string; at: string };

export interface HubStreamClientLike {
  on<K extends keyof SatelliteHubClientEventMap>(
    type: K,
    listener: (event: SatelliteHubClientEventMap[K]) => void,
  ): () => void;
  connect(): Promise<void>;
  disconnect(): void;
  sendUserText(text: string, options?: { interrupt?: boolean }): void;
  interrupt(): void;
  readonly pcmAudio?: PcmAudioStreamPort;
  sendApprovalDecision(id: string, decision: 'approve' | 'deny'): void;
  sendArtifactPreviewRequest(requestId: string, artifactId: string): void;
  sendTouchInteraction(interaction: TouchInteraction): void;
  sendDeviceLocation(sample: DeviceLocationSample): void;
  /** Whether this transport can terminate raw coordinates at a hub. */
  supportsDeviceLocation?(): boolean;
  /** Gateway transport only: this page shows her body, and wants its movements. */
  setBodyShown?(shown: boolean): void;
  /** Gateway transport only: how this page shows her body. */
  setScreen?(screen: CompanionScreen | null): void;
  /** Gateway transport only: a look at what the person shows her, for what they write or say next. */
  showViews?(views: readonly CompanionView[]): void;
  /** Gateway transport only: which of her replies to this page should be read aloud. */
  setSpeechWanted?(wanted: SpeechWanted): void;
  refreshShards?(): void;
  selectShard?(shardId: string | null): void;
  /** Gateway transport only: whether the server granted the history read. */
  canReadThreadHistory?(): boolean;
  readThreadHistory?(): void;
  snapshot(): SatelliteHubSnapshot;
}

export interface HubStreamStoreOptions {
  clock?: () => Date;
  requestIdFactory?: () => string;
  scheduleTimeout?: (callback: () => void, ms: number) => unknown;
  cancelTimeout?: (handle: unknown) => void;
  previewTimeoutMs?: number;
}

const DEFAULT_PREVIEW_TIMEOUT_MS = 15_000;
const PENDING_REPLY_REREAD_MS = 3_000;
/** What a page knows of her body while it does not show it. */
const NO_BODY: Pick<HubStreamState, 'movements' | 'chosenBackdrop' | 'chosenLight'> = {
  movements: [], chosenBackdrop: null, chosenLight: null,
};

export function createInitialHubStreamState(at = new Date().toISOString()): HubStreamState {
  return {
    connection: 'idle',
    phase: 'idle',
    status: null,
    session: null,
    messages: [],
    liveUser: null,
    liveAssistant: null,
    events: [],
    failure: null,
    approvals: [],
    approvalResolutions: {},
    artifacts: [],
    artifactPreviews: {},
    toolActivity: [],
    emotion: null,
    ...NO_BODY,
    deviceLocation: null,
    voicePlayback: createVoicePlaybackState(false),
    sequence: 0,
    updatedAt: at,
  };
}

/** True when a session's advertised output ceiling includes streamed audio. */
function sessionSupportsStreamedAudio(session: SatelliteHubSession | null | undefined): boolean {
  return Boolean(session?.capabilities?.output?.includes('streamed_audio'));
}

function receivesMovements(session: SatelliteHubSession | null): boolean {
  return Boolean(session?.eventCapabilities?.includes(COMPANION_EMBODIMENT_CAPABILITY));
}

/** Re-derive the playback support flag for a session, resetting on any change. */
function syncPlaybackSupport(
  state: VoicePlaybackState,
  session: SatelliteHubSession | null | undefined,
): VoicePlaybackState {
  const supported = sessionSupportsStreamedAudio(session);
  return supported === state.supported
    ? state
    : createVoicePlaybackState(supported, state.resetGeneration + 1);
}

export function reduceHubStreamState(
  state: HubStreamState,
  event: HubStreamReducerEvent,
): HubStreamState {
  switch (event.type) {
    case 'client.state':
      return applyConnectionState(state, event.event.current, event.at);
    case 'client.session': {
      const shardSelectionChanged =
        state.session?.activeShardId !== event.session.activeShardId;
      const authorityChanged = state.session?.sessionId !== event.session.sessionId
        || state.session?.channelId !== event.session.channelId
        || state.session?.deviceId !== event.session.deviceId;
      const supported = sessionSupportsStreamedAudio(event.session);
      const voicePlayback = supported !== state.voicePlayback.supported
        || shardSelectionChanged
        || authorityChanged
        ? createVoicePlaybackState(supported, state.voicePlayback.resetGeneration + 1)
        : state.voicePlayback;
      return {
        ...state,
        session: cloneSession(event.session) ?? null,
        ...(receivesMovements(event.session) ? {} : NO_BODY),
        deviceLocation: authorityChanged ? null : state.deviceLocation,
        voicePlayback,
        ...(shardSelectionChanged ? {
          messages: [],
          liveUser: null,
          liveAssistant: null,
          phase: 'idle' as const,
        } : {}),
        updatedAt: event.at,
      };
    }
    case 'client.error':
      return {
        ...state,
        connection: event.event.recoverable ? state.connection : 'failed',
        phase: event.event.recoverable ? state.phase : 'failed',
        failure: {
          message: event.event.message,
          recoverable: event.event.recoverable,
          cause: event.event.cause,
          at: event.at,
        },
        updatedAt: event.at,
      };
    case 'client.history':
      return { ...hydrateThreadHistory(state, event.event.messages), updatedAt: event.at };
    case 'hub.inbound':
      return applyInboundMessage(state, event.event.message, event.at);
    case 'artifact.preview.request':
      return {
        ...state,
        artifactPreviews: {
          ...state.artifactPreviews,
          [event.artifactId]: { status: 'loading', requestId: event.requestId },
        },
        updatedAt: event.at,
      };
    case 'artifact.preview.timeout': {
      const pending = state.artifactPreviews[event.artifactId];
      if (!pending || pending.requestId !== event.requestId || pending.status !== 'loading') {
        return state;
      }
      return {
        ...state,
        artifactPreviews: {
          ...state.artifactPreviews,
          [event.artifactId]: {
            status: 'error',
            requestId: event.requestId,
            message: 'Preview timed out',
          },
        },
        updatedAt: event.at,
      };
    }
    case 'voice.consume': {
      const voicePlayback = consumeUtterance(state.voicePlayback, event.utteranceId);
      if (voicePlayback === state.voicePlayback) return state;
      return { ...state, voicePlayback, updatedAt: event.at };
    }
  }
}

export class HubStreamStore {
  private state: HubStreamState;
  private readonly listeners = new Set<(state: HubStreamState) => void>();
  private readonly unsubscribeClient: Array<() => void>;
  private readonly clock: () => Date;
  private readonly requestIdFactory: () => string;
  private readonly scheduleTimeout: (callback: () => void, ms: number) => unknown;
  private readonly cancelTimeout: (handle: unknown) => void;
  private readonly previewTimeoutMs: number;
  private readonly previewTimers = new Map<string, unknown>();
  private historyTimer: unknown;

  constructor(
    private readonly client: HubStreamClientLike,
    initialState: HubStreamState = createInitialHubStreamState(),
    options: (() => Date) | HubStreamStoreOptions = {},
  ) {
    const resolved: HubStreamStoreOptions = typeof options === 'function' ? { clock: options } : options;
    this.clock = resolved.clock ?? (() => new Date());
    this.requestIdFactory = resolved.requestIdFactory ?? defaultRequestIdFactory;
    this.scheduleTimeout = resolved.scheduleTimeout ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
    this.cancelTimeout = resolved.cancelTimeout ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.previewTimeoutMs = resolved.previewTimeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS;
    const initialSession = cloneSession(client.snapshot().session) ?? null;
    this.state = {
      ...initialState,
      session: initialSession,
      connection: mapClientConnection(client.snapshot().state),
      voicePlayback: syncPlaybackSupport(initialState.voicePlayback, initialSession),
    };
    this.unsubscribeClient = [
      client.on('state', (event) => this.dispatch({ type: 'client.state', event, at: this.now() })),
      client.on('session', (session) => this.dispatch({ type: 'client.session', session, at: this.now() })),
      client.on('error', (event) => this.dispatch({ type: 'client.error', event, at: this.now() })),
      client.on('history', (event) => {
        this.dispatch({ type: 'client.history', event, at: this.now() });
        this.awaitPendingReplies();
      }),
      client.on('inbound', (event) => this.handleInbound(event.message)),
    ];
  }

  subscribe(listener: (state: HubStreamState) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): HubStreamState {
    return {
      ...this.state,
      session: cloneSession(this.state.session ?? undefined) ?? null,
      messages: this.state.messages.map((message) => ({ ...message })),
      liveUser: this.state.liveUser ? { ...this.state.liveUser } : null,
      liveAssistant: this.state.liveAssistant ? { ...this.state.liveAssistant } : null,
      events: this.state.events.map((entry) => ({ ...entry })),
      failure: this.state.failure ? { ...this.state.failure } : null,
      approvals: this.state.approvals.map((entry) => ({
        ...entry,
        ...(entry.attribution ? { attribution: { ...entry.attribution } } : {}),
        ...(entry.grantMode ? { grantMode: { ...entry.grantMode } } : {}),
      })),
      approvalResolutions: Object.fromEntries(
        Object.entries(this.state.approvalResolutions).map(([id, resolution]) => [
          id,
          { ...resolution },
        ]),
      ),
      artifacts: this.state.artifacts.map((item) => ({ ...item })),
      artifactPreviews: cloneArtifactPreviews(this.state.artifactPreviews),
      toolActivity: this.state.toolActivity.map((entry) => ({ ...entry })),
      emotion: cloneEmotionSnapshot(this.state.emotion),
      deviceLocation: this.state.deviceLocation ? { ...this.state.deviceLocation } : null,
      voicePlayback: cloneVoicePlaybackState(this.state.voicePlayback),
    };
  }

  connect(): Promise<void> {
    return this.client.connect();
  }

  disconnect(): void {
    this.client.disconnect();
  }

  sendUserText(text: string, options?: { interrupt?: boolean }): void {
    this.client.sendUserText(text, options);
  }

  interrupt(): void {
    this.client.interrupt();
  }

  startPcmAudioStream(): Promise<void> {
    return this.pcmAudio().start();
  }

  sendPcmAudio(pcm: Uint8Array): Promise<void> {
    return this.pcmAudio().write(pcm);
  }

  stopPcmAudioStream(): Promise<void> {
    return this.pcmAudio().stop();
  }

  private pcmAudio(): PcmAudioStreamPort {
    if (!this.client.pcmAudio) {
      throw new Error('Microphone audio is unavailable on this Companion transport');
    }
    return this.client.pcmAudio;
  }

  /**
   * Mark a reassembled utterance as taken by the playback sink so the ready
   * queue only ever holds audio that has not yet been handed to Web Audio.
   */
  consumeVoiceUtterance(utteranceId: string): void {
    this.dispatch({ type: 'voice.consume', utteranceId, at: this.now() });
  }

  sendTouchInteraction(interaction: TouchInteraction): void {
    this.client.sendTouchInteraction(interaction);
  }

  /**
   * Whether the active transport terminates raw coordinates at a hub. False for
   * transports that reach PSFN directly (the gateway), so the location watcher
   * stays inert rather than leaking lat/lon toward PSFN.
   */
  canSendDeviceLocation(): boolean {
    return this.client.supportsDeviceLocation?.() ?? false;
  }

  sendDeviceLocation(sample: DeviceLocationSample): void {
    this.client.sendDeviceLocation(sample);
  }

  setBodyShown(shown: boolean): void {
    this.client.setBodyShown?.(shown);
  }

  setScreen(screen: CompanionScreen | null): void {
    this.client.setScreen?.(screen);
  }

  showViews(views: readonly CompanionView[]): void {
    this.client.showViews?.(views);
  }

  setSpeechWanted(wanted: SpeechWanted): void {
    this.client.setSpeechWanted?.(wanted);
  }

  refreshShards(): void {
    this.client.refreshShards?.();
  }

  /** Hydrate the main thread when the transport was granted its history read. */
  readThreadHistory(): boolean {
    if (!this.client.canReadThreadHistory?.() || !this.client.readThreadHistory) return false;
    this.client.readThreadHistory();
    return true;
  }

  /** The reply to a pending message was meant for another connection; the history has it once it is complete. */
  private awaitPendingReplies(): void {
    this.cancelTimeout(this.historyTimer);
    if (!this.state.messages.some(message => message.reply === 'pending')) return;
    this.historyTimer = this.scheduleTimeout(() => { this.readThreadHistory(); }, PENDING_REPLY_REREAD_MS);
  }

  selectShard(shardId: string | null): void {
    if (!this.client.selectShard) {
      throw new Error('Shard selection is unavailable on this transport');
    }
    this.client.selectShard(shardId);
    // Changing the thread emptied it; the companion's own thread comes from the history.
    if (shardId === null) this.readThreadHistory();
  }

  /**
   * Send an approve/deny decision for a hub approval request. The transport
   * (framing + client) fails closed if the socket is not connected.
   */
  submitApprovalDecision(id: string, decision: 'approve' | 'deny'): void {
    this.client.sendApprovalDecision(id, decision);
  }

  /**
   * Request a scoped artifact preview. Correlates the reply by a freshly
   * minted requestId and arms a timeout so a silent hub ages the preview out
   * as a failure instead of hanging in the loading state.
   */
  requestArtifactPreview(artifactId: string): void {
    const requestId = this.requestIdFactory();
    this.clearPreviewTimer(artifactId);
    this.dispatch({ type: 'artifact.preview.request', requestId, artifactId, at: this.now() });
    this.client.sendArtifactPreviewRequest(requestId, artifactId);
    const handle = this.scheduleTimeout(() => {
      this.previewTimers.delete(artifactId);
      this.dispatch({ type: 'artifact.preview.timeout', requestId, artifactId, at: this.now() });
    }, this.previewTimeoutMs);
    this.previewTimers.set(artifactId, handle);
  }

  destroy(): void {
    for (const unsubscribe of this.unsubscribeClient) {
      unsubscribe();
    }
    for (const artifactId of [...this.previewTimers.keys()]) {
      this.clearPreviewTimer(artifactId);
    }
    this.cancelTimeout(this.historyTimer);
    this.listeners.clear();
  }

  private handleInbound(message: HubToClientMessage): void {
    // A correlated preview reply settles the pending timeout.
    if (
      (message.type === 'artifact.preview.result' || message.type === 'artifact.preview.error') &&
      this.state.artifactPreviews[message.artifactId]?.requestId === message.requestId
    ) {
      this.clearPreviewTimer(message.artifactId);
    }
    this.dispatch({ type: 'hub.inbound', event: { message }, at: this.now() });
  }

  private clearPreviewTimer(artifactId: string): void {
    const handle = this.previewTimers.get(artifactId);
    if (handle !== undefined) {
      this.cancelTimeout(handle);
      this.previewTimers.delete(artifactId);
    }
  }

  private dispatch(event: HubStreamReducerEvent): void {
    this.state = reduceHubStreamState(this.state, event);
    const snapshot = this.snapshot();
    for (const listener of [...this.listeners]) {
      listener(snapshot);
    }
  }

  private now(): string {
    return this.clock().toISOString();
  }
}

function applyConnectionState(
  state: HubStreamState,
  connectionState: SatelliteHubConnectionState,
  at: string,
): HubStreamState {
  const connection = mapClientConnection(connectionState);
  const healthy = connection === 'connecting' || connection === 'connected' || connection === 'ready';
  const authorityCleared = connection === 'disconnected' || connection === 'failed';
  return {
    ...state,
    connection,
    phase: connection === 'failed' ? 'failed' : state.phase,
    failure: healthy ? null : state.failure,
    ...(authorityCleared
      ? {
          session: null,
          liveUser: null,
          liveAssistant: null,
          approvals: [],
          approvalResolutions: {},
          // Drop stale companion affect on lost authority so the sprite falls
          // back to a neutral default rather than freezing a past expression.
          emotion: null,
          ...NO_BODY,
          deviceLocation: null,
          voicePlayback: createVoicePlaybackState(
            false,
            state.voicePlayback.resetGeneration + 1,
          ),
        }
      : {}),
    updatedAt: at,
  };
}

function applyInboundMessage(
  state: HubStreamState,
  message: HubToClientMessage,
  at: string,
): HubStreamState {
  const sequence = state.sequence + 1;
  const base: HubStreamState = {
    ...state,
    sequence,
    events: message.type === 'audio' ? state.events : [...state.events, {
      sequence,
      receivedAt: at,
      type: message.type,
      sessionId: state.session?.sessionId,
      channelId: state.session?.channelId,
      message,
    }],
    updatedAt: at,
  };

  switch (message.type) {
    case 'session.ready': {
      const session: SatelliteHubSession = {
        deviceId: message.deviceId,
        deviceName: message.deviceName,
        satelliteId: message.satelliteId,
        satelliteName: state.session?.satelliteName ?? message.deviceName,
        sessionId: message.sessionId,
        channelId: message.channelId,
        audioFormat: message.audioFormat,
        // Hub-direct transport gates microphone capture and audio playback on the
        // hub's negotiated ceiling, the same way the gateway transport does.
        capabilities: cloneCapabilities(message.capabilities),
        place: message.place ? { ...message.place } : undefined,
        identity: message.identity,
      };
      return {
        ...base,
        connection: 'ready',
        phase: 'listening',
        session,
        deviceLocation: null,
        voicePlayback: syncPlaybackSupport(base.voicePlayback, session),
      };
    }
    case 'hello.ack': {
      const session: SatelliteHubSession = {
        deviceId: message.deviceId,
        deviceName: message.deviceName,
        satelliteId: message.satelliteId,
        satelliteName: message.satelliteName,
        sessionId: message.sessionId,
        channelId: message.channelId,
        capabilities: cloneCapabilities(message.capabilities),
        place: message.place ? { ...message.place } : undefined,
        identity: message.identity,
      };
      return {
        ...base,
        connection: 'ready',
        phase: 'listening',
        session,
        deviceLocation: null,
        voicePlayback: syncPlaybackSupport(base.voicePlayback, session),
      };
    }
    case 'status':
      return {
        ...base,
        status: message.data,
        phase: message.data === 'call_initialized' ? 'listening' : base.phase,
      };
    case 'message':
      return applyConversationMessage(base, message, at, sequence);
    case 'assistant.interrupted':
      return {
        ...base,
        phase: 'interrupted',
        // What somebody has read stays where it is, and she remembers it like this.
        messages: base.liveAssistant ? [...base.messages, {
          ...base.liveAssistant, content: markBrokenOff(base.liveAssistant.content), live: false, final: true,
        }] : base.messages,
        liveAssistant: null,
        voicePlayback: resetVoicePlayback(base.voicePlayback),
      };
    case 'error-event':
      if (message.data.scope === 'speech') {
        return {
          ...base,
          voicePlayback: resetVoicePlayback(base.voicePlayback),
          failure: base.connection === 'failed' ? base.failure : {
            message: 'Spoken reply unavailable. The text reply is still available in chat.',
            recoverable: true,
            scope: 'speech',
            at,
          },
        };
      }
      return {
        ...base,
        connection: 'failed',
        phase: 'failed',
        failure: {
          message: 'The gateway reported an error',
          recoverable: true,
          at,
        },
      };
    case 'approval.requested': {
      // Lift only the known fields into app state — unknown future keys the
      // framing parser tolerated are dropped here (never enter store state).
      const { data } = message;
      const existing = base.approvals.find(entry => entry.id === data.id);
      if (base.approvalResolutions[data.id] || existing) {
        return base;
      }
      const entry: ApprovalStreamEntry = {
        id: data.id,
        title: data.title,
        requestedAt: data.requestedAt,
        expiresAt: data.expiresAt,
        redactedContext: data.redactedContext,
        status: 'pending',
        ...(data.sourceSystem !== undefined ? { sourceSystem: data.sourceSystem } : {}),
        ...(data.attribution !== undefined ? { attribution: { ...data.attribution } } : {}),
        ...(data.action !== undefined ? { action: data.action } : {}),
        ...(data.scope !== undefined ? { scope: data.scope } : {}),
        ...(data.reason !== undefined ? { reason: data.reason } : {}),
        ...(data.grantMode !== undefined ? { grantMode: { ...data.grantMode } } : {}),
      };
      return { ...base, approvals: upsertById(base.approvals, entry) };
    }
    case 'approval.resolved': {
      const resolution: ApprovalStreamResolution = {
        status: message.data.status,
        resolvedAt: message.data.resolvedAt,
      };
      const approvals = base.approvals.map((entry) =>
        entry.id === message.data.id
          ? { ...entry, ...resolution }
          : entry,
      );
      return {
        ...base,
        approvals,
        approvalResolutions: {
          ...base.approvalResolutions,
          [message.data.id]: resolution,
        },
      };
    }
    case 'artifact.created': {
      const item: ArtifactStreamItem = {
        id: message.data.id,
        label: message.data.label,
        mediaType: message.data.mediaType,
        provenance: message.data.provenance,
        createdAt: message.data.createdAt,
        previewable: message.data.previewable,
      };
      return { ...base, artifacts: upsertById(base.artifacts, item) };
    }
    case 'artifact.preview.result': {
      const pending = base.artifactPreviews[message.artifactId];
      // Fail closed: only accept a result that correlates to an in-flight
      // request. Unsolicited or stale (superseded requestId) results are dropped.
      if (!pending || pending.requestId !== message.requestId || pending.status !== 'loading') {
        return base;
      }
      return {
        ...base,
        artifactPreviews: {
          ...base.artifactPreviews,
          [message.artifactId]: {
            status: 'ready',
            requestId: message.requestId,
            mediaType: message.mediaType,
            data: message.data,
          },
        },
      };
    }
    case 'artifact.preview.error': {
      const pending = base.artifactPreviews[message.artifactId];
      if (!pending || pending.requestId !== message.requestId || pending.status !== 'loading') {
        return base;
      }
      return {
        ...base,
        artifactPreviews: {
          ...base.artifactPreviews,
          [message.artifactId]: {
            status: classifyPreviewError(message.message),
            requestId: message.requestId,
            message: message.message,
          },
        },
      };
    }
    case 'tool.activity': {
      const entry: ToolActivityStreamEntry = {
        id: message.data.id,
        tool: message.data.tool,
        phase: message.data.phase,
        detail: message.data.detail,
        timestamp: message.data.timestamp,
        sequence,
        receivedAt: at,
      };
      return { ...base, toolActivity: [...base.toolActivity, entry] };
    }
    case 'emotion.snapshot': {
      // Retain only the newest snapshot — this is a current-state projection,
      // not a log. The sprite layer decays it to neutral once stale.
      const entry: EmotionSnapshotStreamEntry = {
        trigger: message.data.trigger,
        vad: { ...message.data.vad },
        mood: { ...message.data.mood },
        discrete: message.data.discrete.map((score) => ({ ...score })),
        confidence: message.data.confidence,
        ...(message.data.acacAxes !== undefined
          ? { acacAxes: message.data.acacAxes.map((axis) => ({ ...axis })) }
          : {}),
        timestamp: message.data.timestamp,
        sequence,
        receivedAt: at,
      };
      return { ...base, emotion: entry };
    }
    case 'embodiment.action': {
      // Whatever was still on its way when the page stopped showing her is over by the time it does again.
      if (!receivesMovements(base.session)) return base;
      const { data } = message;
      const { id, backdrop, light } = data;
      return {
        ...base,
        movements: [...base.movements.filter(({ action }) => action.provenance !== data.provenance), { action: data, arrived: Date.parse(at) }],
        ...(backdrop ? { chosenBackdrop: { id, word: backdrop } } : {}),
        ...(light ? { chosenLight: { id, word: light } } : {}),
      };
    }
    case 'device.location.status':
      return {
        ...base,
        deviceLocation: {
          status: message.status,
          ...(message.status === 'rejected' ? { reason: message.reason } : {}),
          receivedAt: at,
        },
      };
    case 'text':
    case 'audio': {
      // `text` doubles as the audio-init/audio-end bracket signal channel and
      // the caption channel; only the exact bracket signals touch playback.
      const signal = classifyPlaybackSignal(message);
      if (!signal) return base;
      return {
        ...base,
        voicePlayback: reduceVoicePlayback(base.voicePlayback, signal, at),
        liveUser: signal.kind === 'init' && base.liveUser ? { ...base.liveUser, waits: true } : base.liveUser,
      };
    }
    case 'action':
      // Either stops in-flight speech. A pause says nothing about the turn: she may be thinking already
      // about the message that talked over her.
      if (message.data === 'interrupt' || message.data === 'pause-audio') {
        return {
          ...base,
          phase: message.data === 'interrupt' ? 'interrupted' : base.phase,
          voicePlayback: resetVoicePlayback(base.voicePlayback),
        };
      }
      return base;
    case 'pong':
    case 'relay.stt.result':
    case 'relay.tts.chunk':
    case 'relay.tts.done':
    case 'relay.error':
      return base;
  }
}

function upsertById<T extends { id: string }>(items: T[], next: T): T[] {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) {
    return [...items, next];
  }
  const copy = [...items];
  copy[index] = next;
  return copy;
}

/**
 * Classify a hub `artifact.preview.error` message into a rendered preview
 * status. The v1 artifact contract carries no dedicated denial/expiry event,
 * so denial and expiry are surfaced from the error message text (hub is the
 * source of that wording). Anything else is a generic error.
 */
function classifyPreviewError(message: string): ArtifactPreviewStatus {
  const normalized = message.toLowerCase();
  if (/(denied|deny|forbidden|not authorized|unauthorized|access)/.test(normalized)) {
    return 'denied';
  }
  if (/expir/.test(normalized)) {
    return 'expired';
  }
  return 'error';
}

function applyConversationMessage(
  state: HubStreamState,
  message: Extract<HubToClientMessage, { type: 'message' }>,
  at: string,
  sequence: number,
): HubStreamState {
  // Keep the speech notice through the final text frame; clear it on the next turn.
  if (message.data.role === 'user' && state.failure?.scope === 'speech') {
    state = { ...state, failure: null };
  }
  const streamMessage: HubStreamMessage = {
    id: `${state.session?.sessionId ?? 'session'}:${sequence}:${message.data.role}`,
    role: message.data.role,
    content: message.data.content,
    live: message.data.live ?? false,
    final: message.data.final ?? false,
    sequence,
    receivedAt: at,
    sessionId: state.session?.sessionId,
    channelId: state.session?.channelId,
    ...(message.data.spoken ? { spoken: true } : {}),
  };

  if (message.data.role === 'assistant' && streamMessage.live && !streamMessage.final) {
    const previous = state.liveAssistant;
    return {
      ...state,
      phase: 'responding',
      liveAssistant: {
        ...streamMessage,
        id: previous?.id ?? streamMessage.id,
        content: `${previous?.content ?? ''}${streamMessage.content}`,
        sequence: previous?.sequence ?? streamMessage.sequence,
        receivedAt: previous?.receivedAt ?? streamMessage.receivedAt,
      },
    };
  }

  // She has finished without words: what was streamed goes, and nobody waits for an answer any more.
  if (message.data.role === 'assistant' && !streamMessage.content) {
    return { ...state, phase: 'listening', liveAssistant: null };
  }

  if (message.data.role === 'user' && streamMessage.live && !streamMessage.final) {
    // What was being heard turned out not to be words.
    if (!streamMessage.content) return { ...state, liveUser: null };
    return {
      ...state,
      // She hears it while she thinks and writes, and goes on with that until the words turn out to stop her.
      phase: state.phase === 'responding' ? state.phase : 'listening',
      liveUser: {
        ...streamMessage,
        id: state.liveUser?.id ?? streamMessage.id,
      },
    };
  }

  const messages = [...state.messages, { ...streamMessage, live: false, final: true }];
  return {
    ...state,
    phase: message.data.role === 'assistant' ? 'listening' : 'responding',
    liveUser: message.data.role === 'user' ? null : state.liveUser,
    liveAssistant: message.data.role === 'assistant' ? null : state.liveAssistant,
    messages,
  };
}

function mapClientConnection(state: SatelliteHubConnectionState): HubStreamConnection {
  switch (state) {
    case 'idle':
      return 'idle';
    case 'connecting':
      return 'connecting';
    case 'connected':
      return 'connected';
    case 'ready':
      return 'ready';
    case 'closing':
    case 'closed':
      return 'disconnected';
    case 'error':
      return 'failed';
  }
}

function cloneSession(session: SatelliteHubSession | undefined): SatelliteHubSession | undefined {
  if (!session) {
    return undefined;
  }
  return {
    ...session,
    capabilities: cloneCapabilities(session.capabilities),
    identity: session.identity
      ? {
          source: session.identity.source,
          companion: session.identity.companion ? { ...session.identity.companion } : undefined,
          user: session.identity.user ? { ...session.identity.user } : undefined,
        }
      : undefined,
    place: session.place ? { ...session.place } : undefined,
    shards: session.shards?.map(entry => ({ ...entry })),
  };
}

function cloneEmotionSnapshot(
  emotion: EmotionSnapshotStreamEntry | null,
): EmotionSnapshotStreamEntry | null {
  if (!emotion) {
    return null;
  }
  return {
    ...emotion,
    vad: { ...emotion.vad },
    mood: { ...emotion.mood },
    discrete: emotion.discrete.map((score) => ({ ...score })),
    ...(emotion.acacAxes ? { acacAxes: emotion.acacAxes.map((axis) => ({ ...axis })) } : {}),
  };
}

function cloneArtifactPreviews(
  previews: Record<string, ArtifactPreviewStreamState>,
): Record<string, ArtifactPreviewStreamState> {
  const clone: Record<string, ArtifactPreviewStreamState> = {};
  for (const [key, value] of Object.entries(previews)) {
    clone[key] = { ...value };
  }
  return clone;
}

let requestIdCounter = 0;

function defaultRequestIdFactory(): string {
  requestIdCounter += 1;
  const globalCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (globalCrypto?.randomUUID) {
    return `preview-${globalCrypto.randomUUID()}`;
  }
  return `preview-${Date.now().toString(36)}-${requestIdCounter}`;
}

function cloneCapabilities(capabilities: SatelliteHubSession['capabilities']): SatelliteHubSession['capabilities'] {
  if (!capabilities) {
    return undefined;
  }
  return {
    input: capabilities.input ? [...capabilities.input] : undefined,
    output: capabilities.output ? [...capabilities.output] : undefined,
    control: capabilities.control ? [...capabilities.control] : undefined,
    safety: capabilities.safety ? [...capabilities.safety] : undefined,
  };
}
