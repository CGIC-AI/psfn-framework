/**
 * What the page is told while it is connected. The gateway relays these events
 * inside its own frames, in the shapes the Satellite Hub uses for its devices:
 * apps/satellite-hub/src/ts/shared/protocol.ts. Where the two differ, that file
 * is right and this one has to follow.
 */
import type {
  ApprovalAttribution,
  ApprovalGrantMode,
  ApprovalSourceSystem,
} from '../../../../src/shared/contracts/approval-envelope.js';
import {
  COMPANION_APPROVALS_V2_CAPABILITY,
  type CompanionToolActivityPhase,
} from '../../../../src/shared/contracts/companion-relay.js';
import type { EmbodimentActionPayload } from '../../../../src/shared/contracts/embodiment-action.js';
import type { AcacAxis } from '../../../../src/shared/contracts/emotion-contracts.js';
import type { ToolCallOutcome } from '../../../../src/shared/contracts/tool-call-outcome.js';

export type { AcacAxis } from '../../../../src/shared/contracts/emotion-contracts.js';

export type {
  ApprovalAttribution,
  ApprovalGrantMode,
  ApprovalSourceSystem,
} from '../../../../src/shared/contracts/approval-envelope.js';

export type DeviceLocationRejectionReason =
  | 'unsupported_transport'
  | 'capability_unavailable'
  | 'configuration_unavailable'
  | 'invalid_sample'
  | 'transition_delivery_failed';

/** Coordinate-free Hub resolution state for recoverable phone feedback. */
export type DeviceLocationStatusMessage =
  | {
    type: 'device.location.status';
    status: 'located' | 'unzoned' | 'poor_accuracy';
  }
  | {
    type: 'device.location.status';
    status: 'rejected';
    reason: DeviceLocationRejectionReason;
  };

// ─────────────────────────────────────────────────────────────────────────────
// Hub -> Client
// ─────────────────────────────────────────────────────────────────────────────

export type HubToClientMessage =
  | SessionReadyMessage
  | HelloAckMessage
  | StatusMessage
  | TextMessage
  | AudioOutMessage
  | MessageEvent
  | ActionMessage
  | ErrorEventMessage
  | RelaySttResultMessage
  | RelayTtsChunkMessage
  | RelayTtsDoneMessage
  | RelayRequestErrorMessage
  | PongMessage
  | AssistantInterruptedCompatMessage
  | ApprovalRequestedMessage
  | ApprovalResolvedMessage
  | ArtifactCreatedMessage
  | ArtifactPreviewResultMessage
  | ArtifactPreviewErrorMessage
  | ToolActivityMessage
  | EmotionSnapshotMessage
  | EmbodimentActionMessage
  | DeviceLocationStatusMessage;

export interface SessionReadyMessage {
  type: 'session.ready';
  sessionId: string;
  channelId: string;
  deviceId: string;
  deviceName: string;
  satelliteId: string;
  audioFormat: string;
  /**
   * Negotiated satellite ceiling. The hub always emits this (its own
   * `SessionReadyMessage` declares it required); it is optional here only so a
   * hub build predating that field still decodes. Treat an absent value as
   * "no ceiling advertised yet", never as "everything permitted".
   */
  capabilities?: SatelliteCapabilities;
  place?: RuntimePlaceIdentity;
  identity?: RuntimeIdentity;
}

export interface HelloAckMessage {
  type: 'hello.ack';
  sessionId: string;
  channelId: string;
  deviceId: string;
  deviceName: string;
  satelliteId: string;
  satelliteName: string;
  capabilities: SatelliteCapabilities;
  eventCapabilities?: typeof COMPANION_APPROVALS_V2_CAPABILITY[];
  place?: RuntimePlaceIdentity;
  identity?: RuntimeIdentity;
}

export interface StatusMessage {
  type: 'status';
  data: string;
}

export interface TextMessage {
  type: 'text';
  data: string;
}

export interface AudioOutMessage {
  type: 'audio';
  data: string;
}

export interface MessageEvent {
  type: 'message';
  data: {
    role: 'user' | 'assistant';
    content: string;
    live?: boolean;
    final?: boolean;
    /** She has something else to answer after this. The gateway does not send it; the client knows. */
    more?: boolean;
  };
}

export interface ActionMessage {
  type: 'action';
  data: 'interrupt' | 'pause-audio' | 'play-audio';
}

export interface ErrorEventMessage {
  type: 'error-event';
  data: {
    message: string;
    /** A spoken-output failure leaves the chat session and text reply valid. */
    scope?: 'speech';
  };
}

export interface RelaySttResultMessage {
  type: 'relay.stt.result';
  requestId: string;
  text: string;
  provider: string;
  latencyMs?: number;
}

export interface RelayTtsChunkMessage {
  type: 'relay.tts.chunk';
  requestId: string;
  audio: string;
}

export interface RelayTtsDoneMessage {
  type: 'relay.tts.done';
  requestId: string;
  mimeType: string;
}

export interface RelayRequestErrorMessage {
  type: 'relay.error';
  requestId: string;
  operation: 'stt' | 'tts';
  message: string;
}

export interface AssistantInterruptedCompatMessage {
  type: 'assistant.interrupted';
  sessionId: string;
  /** As in {@link MessageEvent}. */
  more?: boolean;
}

export interface PongMessage {
  type: 'pong';
  sentAt: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Approvals control plane (hub -> client). Relayed only to satellites that
// advertise the `approvals` control capability.
// ─────────────────────────────────────────────────────────────────────────────

export type ApprovalResolvedStatus = 'approved' | 'denied' | 'expired' | 'blocked';

/**
 * v1 fields are the original contract. The v2 fields (approvals.v2, server bead
 * psfn-framework-13sk) are ADDITIVE and OPTIONAL — present only when the server
 * saw this client advertise `approvals.v2`. The framing parser tolerates unknown
 * future keys on this message so a newer server never drops the whole frame.
 */
export interface ApprovalRequestedMessage {
  type: 'approval.requested';
  data: {
    id: string;
    title: string;
    requestedAt: string;
    expiresAt?: string;
    redactedContext: string;
    status: 'pending';
    // ── v2 (approvals.v2) — additive, optional ──
    sourceSystem?: ApprovalSourceSystem;
    attribution?: ApprovalAttribution;
    action?: string;
    scope?: string;
    reason?: string;
    grantMode?: ApprovalGrantMode;
  };
}

export interface ApprovalResolvedMessage {
  type: 'approval.resolved';
  data: {
    id: string;
    status: ApprovalResolvedStatus;
    resolvedAt: string;
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Artifact output plane (hub -> client). Relayed only to satellites that
// advertise the `artifact` output capability.
// ─────────────────────────────────────────────────────────────────────────────

export interface ArtifactCreatedMessage {
  type: 'artifact.created';
  data: {
    id: string;
    label: string;
    mediaType: string;
    provenance: string;
    createdAt: string;
    previewable: boolean;
  };
}

export interface ArtifactPreviewResultMessage {
  type: 'artifact.preview.result';
  requestId: string;
  artifactId: string;
  mediaType: string;
  /** base64-encoded preview payload */
  data: string;
}

export interface ArtifactPreviewErrorMessage {
  type: 'artifact.preview.error';
  requestId: string;
  artifactId: string;
  message: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool activity output plane (hub -> client). Relayed only to satellites that
// advertise the `tool_activity` output capability.
// ─────────────────────────────────────────────────────────────────────────────

/** The relay phase list is the single source (psfn-framework-ik47b.15). */
export type ToolActivityPhase = CompanionToolActivityPhase;

export interface ToolActivityMessage {
  type: 'tool.activity';
  data: {
    id: string;
    tool: string;
    phase: ToolActivityPhase;
    /** The gateway adds it once the call has ended. The Hub's own events leave it out. */
    outcome?: ToolCallOutcome;
    detail?: string;
    timestamp: string;
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Emotion telemetry plane (hub -> client). Relayed only to satellites that
// advertise the `emotion` telemetry scope (deny-by-default privacy surface).
//
// PROVENANCE: this is the client-side projection of the PSFN companion-relay
// `CompanionEmotionSnapshotPayload` (src/shared/contracts/companion-relay.ts,
// bead psfn-framework-7ang.1), re-mirrored here per bead psfn-framework-7ang.3.
// The hub relays the redacted payload as a flat `{ type, data }` frame like
// `tool.activity`. It carries ONLY rounded VAD/mood, top-K discrete
// labels/scores, aggregate confidence, and ACAC axis SCORES — never ACAC
// rationale, active concerns, or salient entities (charter §8.3 / §6.10).
// The hub is the source of truth for this retained mirror; if it drifts, the
// HUB WINS — re-mirror.
// ─────────────────────────────────────────────────────────────────────────────

export type EmotionSnapshotTrigger = 'post_turn' | 'vad_shift';

/** Signed VAD/mood axis triple; every component is in [-1, 1]. */
export interface EmotionVector {
  valence: number;
  arousal: number;
  dominance: number;
}

/** One discrete-emotion label and its [0, 1] score. Open-vocabulary label. */
export interface EmotionDiscreteScore {
  label: string;
  score: number;
}

/** One ACAC axis and its [0, 1] self-report score. No rationale text. */
export interface EmotionAcacAxisScore {
  axis: AcacAxis;
  score: number;
}

export interface EmotionSnapshotMessage {
  type: 'emotion.snapshot';
  data: {
    trigger: EmotionSnapshotTrigger;
    vad: EmotionVector;
    mood: EmotionVector;
    /** Top-K discrete labels by score, descending. Bounded and rounded. */
    discrete: EmotionDiscreteScore[];
    confidence: number;
    /** ACAC axis scores only. Omitted when absent. */
    acacAxes?: EmotionAcacAxisScore[];
    /** ISO timestamp of the snapshot sample. */
    timestamp: string;
  };
}

/** What her body does. Only a page that said it draws her receives it (`embodiment.v1`). */
export interface EmbodimentActionMessage {
  type: 'embodiment.action';
  data: EmbodimentActionPayload;
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared satellite capability + identity model (mirrors hub protocol.ts)
// ─────────────────────────────────────────────────────────────────────────────

export type SatelliteInputCapability =
  | 'text'
  | 'microphone_pcm'
  | 'final_transcript'
  | 'vision_upload'
  | 'wake_event'
  | 'device_location';

export type SatelliteOutputCapability =
  | 'text'
  | 'subtitle'
  | 'streamed_audio'
  | 'local_file_audio'
  | 'animation'
  | 'action'
  | 'expression'
  | 'gaze'
  | 'servo'
  | 'artifact'
  | 'tool_activity'
  | 'emotion';

export type SatelliteControlCapability =
  | 'interrupt'
  | 'mute'
  | 'sleep_wake'
  | 'presence'
  | 'session_attach'
  | 'approvals'
  | 'touch';

export type SatelliteSafetyCapability =
  | 'action_allowlist'
  | 'confirmation_required'
  | 'local_only';

export interface SatelliteCapabilities {
  input?: SatelliteInputCapability[];
  output?: SatelliteOutputCapability[];
  control?: SatelliteControlCapability[];
  safety?: SatelliteSafetyCapability[];
}

export interface RuntimeParticipantIdentity {
  id?: string;
  name?: string;
}

export interface RuntimeUserIdentity extends RuntimeParticipantIdentity {
  canonicalContactId?: string;
}

export interface RuntimePlaceIdentity {
  id: string;
  name: string;
}

export interface RuntimeIdentity {
  companion?: RuntimeParticipantIdentity;
  user?: RuntimeUserIdentity;
  source: 'framework' | 'configured';
}
