import type { SatelliteTelemetryScope } from './satellite-registry.js';
import type {
  ApprovalAttribution,
  ApprovalGrantMode,
  ApprovalSourceSystem,
} from './approval-envelope.js';
import type { ToolCallOutcome } from './tool-call-outcome.js';
import type { AcacAxis } from './emotion-contracts.js';
import type { EmbodimentActionPayload } from './embodiment-action.js';
import { isRecord } from '../utils/types.js';

export type {
  ApprovalAttribution,
  ApprovalGrantMode,
  ApprovalSourceSystem,
} from './approval-envelope.js';

/**
 * Companion event relay contract (bead w9hj.1).
 *
 * The companion runtime pushes REDACTED operational events to the Satellite Hub over an
 * authenticated SSE stream, and accepts approval decisions back. The hub is
 * always the HTTP client (same direction as `/v1/chat/completions` and the
 * satellite config pull).
 *
 * HTTP surface (served by the gateway-hosted API edge):
 * - `GET  /v1/companion/events`                 — authenticated SSE stream
 * - `POST /v1/companion/approvals/{id}`         — approval decision
 * - `POST /v1/companion/stimuli`                — typed physical or place-transition stimulus
 * - `GET  /v1/companion/artifacts/{id}/preview` — read-only artifact preview
 *
 * These payload shapes mirror hub protocol messages 1:1 — do not deviate.
 * Everything in a payload has passed through `companion/redaction.ts` before
 * emission; raw tool params, file contents, chain-of-thought, and transcript
 * text never enter these shapes.
 */

export const COMPANION_EVENT_KINDS = [
  'approval.requested',
  'approval.resolved',
  'artifact.created',
  'tool.activity',
  'emotion.snapshot',
  'embodiment.action',
] as const;

export type CompanionEventKind = typeof COMPANION_EVENT_KINDS[number];

/** Explicit wire capability for the complete approval-request envelope. */
export const COMPANION_APPROVALS_V2_CAPABILITY = 'approvals.v2' as const;

/**
 * Opt-in Companion UI wire capability for correlated main-conversation reply
 * deltas (psfn-framework-mg891). A browser that does not request it at
 * `session.configure` receives only the terminal `result` frame.
 */
export const COMPANION_UI_REPLY_DELTAS_CAPABILITY = 'reply.deltas.v1' as const;

/**
 * Opt-in Companion UI wire capability for the authorized main-thread history
 * read (psfn-framework-jtr6e). The server echoes it in `session.ready` only
 * when the session's source channel is durable (an operator key's, or a
 * signed-in person's own thread); a browser sends `conversation.history` only
 * when echoed.
 */
export const COMPANION_UI_THREAD_HISTORY_CAPABILITY = 'thread.history.v1' as const;

/**
 * Opt-in wire capability for `embodiment.action` events (psfn-framework-h4fp.19),
 * on the Companion UI socket and on the event stream. A deployed client drops
 * its connection on an event type it does not know, so only a screen that can
 * draw her body asks for it. That also makes her `embody` tool honest about
 * whether such a screen is connected.
 */
export const COMPANION_EMBODIMENT_CAPABILITY = 'embodiment.v1' as const;

/**
 * Opt-in Companion UI wire capability for spoken replies: this page wants to
 * hear the companion's answers to it. The server echoes it in `session.ready`
 * only where it can speak (`audio_output`); without it a page gets text alone.
 */
export const COMPANION_UI_SPEECH_CAPABILITY = 'speech.v1' as const;

/**
 * Opt-in Companion UI wire capability: this page knows the failure code
 * `contact_unlinked` and can say what it means. A page that does not list it
 * would take the code for a broken frame, so it gets `internal_error` instead.
 */
export const COMPANION_UI_CONTACT_UNLINKED_CAPABILITY = 'contact.unlinked.v1' as const;

/** With speech.v1 the HUD only reads finished dialogue, without stage directions. */
export const COMPANION_UI_DIALOGUE_CAPABILITY = 'speech.dialogue.v1' as const;

/** Optional Companion UI capabilities, in their canonical negotiation order. */
export const COMPANION_UI_OPTIONAL_EVENT_CAPABILITIES = Object.freeze([
  COMPANION_UI_REPLY_DELTAS_CAPABILITY,
  COMPANION_UI_THREAD_HISTORY_CAPABILITY,
  COMPANION_EMBODIMENT_CAPABILITY,
  COMPANION_UI_SPEECH_CAPABILITY,
  COMPANION_UI_CONTACT_UNLINKED_CAPABILITY,
  COMPANION_UI_DIALOGUE_CAPABILITY,
] as const);

export const COMPANION_APPROVAL_RESOLUTION_STATUSES = [
  'approved',
  'denied',
  'expired',
  'blocked',
] as const;

export type CompanionApprovalResolutionStatus =
  typeof COMPANION_APPROVAL_RESOLUTION_STATUSES[number];

export const COMPANION_TOOL_ACTIVITY_PHASES = [
  'started',
  'progress',
  'completed',
  'failed',
  'rejected',
  'skipped',
] as const;

export type CompanionToolActivityPhase = typeof COMPANION_TOOL_ACTIVITY_PHASES[number];

/**
 * Approval-request wire payload.
 *
 * v1 fields (`id`, `title`, `requestedAt`, `expiresAt?`, `redactedContext`,
 * `status`) are the original contract and must never change shape. The v2
 * fields below (bead psfn-framework-13sk) are the unified-envelope projection
 * (`approval-envelope.ts`): all ADDITIVE and OPTIONAL, all server-resolved, all
 * built through the redaction whitelist by explicit construction. Emission of
 * the v2 fields is gated behind the client's `approvals.v2` advertisement at the
 * relay/route boundary — an old client only ever sees the v1 subset.
 */
export interface CompanionApprovalRequestedPayload {
  id: string;
  title: string;
  requestedAt: string;
  expiresAt?: string;
  redactedContext: string;
  status: 'pending';
  // ── v2 (approvals.v2) — additive, optional, server-resolved ──
  /** Which subsystem raised the request (tag only, never authority). */
  sourceSystem?: ApprovalSourceSystem;
  /** Server-resolved lineage; ids opaque, labels presentation-only. */
  attribution?: ApprovalAttribution;
  /** Redacted action verb (also folded into `title`). */
  action?: string;
  /** Redacted normalized resource scope (also folded into `title`). */
  scope?: string;
  /** Redacted companion-authored reason (also carried as `redactedContext`). */
  reason?: string;
  /** Offered grant mode. Server emits `{ kind: 'once' }` until TTL policy ships. */
  grantMode?: ApprovalGrantMode;
}

/**
 * A complete v2 approval request. Internal producers and v2-only browser
 * surfaces use this shape so missing attribution cannot silently degrade to
 * the legacy projection.
 */
export type CompanionApprovalRequestedV2Payload =
  CompanionApprovalRequestedPayload
  & Required<Pick<
  CompanionApprovalRequestedPayload,
  'sourceSystem' | 'attribution' | 'action' | 'scope' | 'reason' | 'grantMode'
  >>;

export interface CompanionApprovalResolvedPayload {
  id: string;
  status: CompanionApprovalResolutionStatus;
  resolvedAt: string;
  /**
   * Optional server-resolved shard provenance (bead psfn-framework-mus2.3).
   * Present iff the resolved request was a shard-originated approval; it is the
   * exact `shardId` captured at enqueue, never client-supplied. Opaque routing
   * key, not an owner. An ordinary companion resolution omits it, so old clients
   * keep parsing the unchanged v1 subset.
   */
  shardId?: string;
}

export interface CompanionArtifactCreatedPayload {
  id: string;
  label: string;
  mediaType: string;
  provenance: string;
  createdAt: string;
  previewable: boolean;
}

export interface CompanionToolActivityPayload {
  id: string;
  tool: string;
  phase: CompanionToolActivityPhase;
  outcome?: ToolCallOutcome;
  detail?: string;
  timestamp: string;
}

/**
 * What caused an `emotion.snapshot` to be emitted (bead psfn-framework-7ang.1):
 * a finished turn. Descriptive only — never an authorization signal.
 */
export const COMPANION_EMOTION_SNAPSHOT_TRIGGERS = ['post_turn'] as const;

export type CompanionEmotionSnapshotTrigger = typeof COMPANION_EMOTION_SNAPSHOT_TRIGGERS[number];

/** Rounded VAD/mood axis triple. Every component is in `[-1, 1]`. */
export interface CompanionEmotionVector {
  valence: number;
  arousal: number;
  dominance: number;
}

/** One discrete-emotion label and its rounded `[0, 1]` score. */
export interface CompanionEmotionDiscreteScore {
  label: string;
  score: number;
}

/** One ACAC axis and its rounded `[0, 1]` self-report SCORE. No rationale text. */
export interface CompanionEmotionAcacAxisScore {
  axis: AcacAxis;
  score: number;
}

/**
 * Redacted emotion snapshot (bead psfn-framework-7ang.1). Sourced from
 * `InternalState.emotional`, this payload crosses the companion relay as a
 * PRIVACY SURFACE and is built field-by-field from a whitelist in
 * `companion/redaction.ts`. It carries ONLY the rounded VAD + mood vectors, the
 * top-K discrete labels/scores, the aggregate confidence, and the ACAC axis
 * SCORES. It never carries ACAC rationale text, active concerns, salient
 * entities, telemetry provenance, or any other private internal-state field.
 */
export interface CompanionEmotionSnapshotPayload {
  trigger: CompanionEmotionSnapshotTrigger;
  vad: CompanionEmotionVector;
  mood: CompanionEmotionVector;
  /** Top-K discrete labels by score, descending. Bounded and rounded. */
  discrete: CompanionEmotionDiscreteScore[];
  confidence: number;
  /** ACAC axis scores only (rationale is dropped at redaction). Omitted when absent. */
  acacAxes?: CompanionEmotionAcacAxisScore[];
  /** ISO timestamp of the snapshot sample. */
  timestamp: string;
}

export type CompanionEventPayload =
  | CompanionApprovalRequestedPayload
  | CompanionApprovalResolvedPayload
  | CompanionArtifactCreatedPayload
  | CompanionToolActivityPayload
  | CompanionEmotionSnapshotPayload
  | EmbodimentActionPayload;

export interface CompanionEventEnvelope {
  kind: CompanionEventKind;
  payload: CompanionEventPayload;
  /** Authenticated parent routing owner retained through relay fan-out. */
  companionId?: string;
  /** Optional authenticated shard provenance; never an authorization key. */
  shardId?: string;
  sessionId?: string;
  channelId?: string;
  /** ISO timestamp. */
  emittedAt: string;
}

/**
 * Registry telemetry scope required to receive each event kind. Deny by
 * default: a satellite endpoint sees an event kind only when `satellites.json`
 * grants the mapped scope to that endpoint.
 */
export const COMPANION_EVENT_SCOPE_BY_KIND: Readonly<
  Record<CompanionEventKind, SatelliteTelemetryScope>
> = Object.freeze({
  'approval.requested': 'approvals',
  'approval.resolved': 'approvals',
  'artifact.created': 'artifacts',
  'tool.activity': 'tool_activity',
  'emotion.snapshot': 'emotion',
  // Her body shows how she feels, so it takes the same grant.
  'embodiment.action': 'emotion',
});

export function companionEventKindsForScopes(
  scopes: readonly SatelliteTelemetryScope[],
  negotiated: { embodiment?: boolean } = {},
): CompanionEventKind[] {
  const granted = new Set(scopes);
  return COMPANION_EVENT_KINDS.filter(
    (kind) => granted.has(COMPANION_EVENT_SCOPE_BY_KIND[kind])
      && (kind !== 'embodiment.action' || negotiated.embodiment === true),
  );
}

/** Body of `POST /v1/companion/approvals/{id}`. */
export interface CompanionApprovalDecisionRequest {
  decision: 'approve' | 'deny';
  satelliteId: string;
  deviceId: string;
}

/** 200 body of `POST /v1/companion/approvals/{id}`. */
export interface CompanionApprovalDecisionResponse {
  id: string;
  status: string;
}

export const COMPANION_TOUCH_STIMULUS_KINDS = [
  'headpat',
  'petting',
  'hug',
  'kiss',
  'hold',
  'poke',
] as const;

export type CompanionTouchStimulusKind = typeof COMPANION_TOUCH_STIMULUS_KINDS[number];

export const COMPANION_TOUCH_REGIONS = [
  'head', 'forehead', 'nose', 'cheek', 'lips', 'chin', 'ear', 'shoulder', 'arm', 'hand', 'chest', 'back', 'belly', 'butt', 'foot', 'tail', 'body',
] as const;

export type CompanionTouchRegion = typeof COMPANION_TOUCH_REGIONS[number];

/** Where each kind of touch can happen. Any other pair is refused. */
export const COMPANION_TOUCH_KIND_REGIONS: Readonly<
  Record<CompanionTouchStimulusKind, readonly CompanionTouchRegion[]>
> = Object.freeze({
  headpat: ['head'],
  petting: [
    'head', 'forehead', 'nose', 'cheek', 'lips', 'chin', 'ear', 'shoulder', 'arm', 'hand', 'back', 'belly', 'foot', 'tail',
  ],
  hug: ['body'],
  kiss: ['head', 'forehead', 'nose', 'cheek', 'lips', 'chin', 'ear', 'shoulder', 'arm', 'hand', 'tail'],
  hold: ['forehead', 'cheek', 'shoulder', 'arm', 'hand', 'back', 'belly'],
  poke: ['forehead', 'nose', 'cheek', 'chin', 'ear', 'shoulder', 'arm', 'hand', 'chest', 'back', 'belly', 'butt', 'foot', 'tail'],
});

/** How much one coalesced touch may say, and how many of them one message may tell in their order. */
export const COMPANION_TOUCH_LIMITS = Object.freeze({ count: 20, durationMs: 60_000, inOneMessage: 5 });

export interface CompanionTouch {
  kind: CompanionTouchStimulusKind;
  region: CompanionTouchRegion;
  /** How often it happened. */
  count: number;
  /** From the first contact to the last, breaks included. */
  durationMs: number;
}

/** Touches that followed each other closely, told at once. */
export interface CompanionTouches extends CompanionTouch {
  /** What came after the first one. */
  next?: readonly CompanionTouch[];
}

export const isCompanionTouchKind = (value: unknown): value is CompanionTouchStimulusKind =>
  COMPANION_TOUCH_STIMULUS_KINDS.some(kind => kind === value);

export const isCompanionTouchRegion = (value: unknown): value is CompanionTouchRegion =>
  COMPANION_TOUCH_REGIONS.some(region => region === value);

const isWholeNumberWithin = (value: unknown, least: number, most: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= least && value <= most;

export const isCompanionTouchCount = (value: unknown): value is number =>
  isWholeNumberWithin(value, 1, COMPANION_TOUCH_LIMITS.count);

export const isCompanionTouchDuration = (value: unknown): value is number =>
  isWholeNumberWithin(value, 0, COMPANION_TOUCH_LIMITS.durationMs);

export const isCompanionTouch = (value: unknown): value is CompanionTouch => isRecord(value)
  && isCompanionTouchKind(value.kind) && isCompanionTouchRegion(value.region)
  && COMPANION_TOUCH_KIND_REGIONS[value.kind].includes(value.region)
  && isCompanionTouchCount(value.count) && isCompanionTouchDuration(value.durationMs);

const NUMBER_WORDS = [
  'no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen',
  'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
] as const;
const TENS: Readonly<Record<number, string>> = { 30: 'thirty', 40: 'forty', 50: 'fifty' };
const inWords = (value: number): string => NUMBER_WORDS[value] ?? TENS[value] ?? String(value);

/** Nobody counts a touch that is over at once. The longest one a message can carry may have lasted longer. */
function roughTime(durationMs: number): string | null {
  if (durationMs >= COMPANION_TOUCH_LIMITS.durationMs) return 'a minute or more';
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 2) return null;
  if (seconds > 54) return 'about a minute';
  return `about ${inWords(seconds > 20 ? Math.round(seconds / 10) * 10 : seconds)} seconds`;
}

/** From here on a touch is a long one, and from there on one that does not want to end. */
const LONG_MS = 8_000;
const ENDLESS_MS = 25_000;

/** What a hand does there, what it goes on doing, and to what. */
type Doing = readonly [does: string, doing: string, what: string];
type Poked = 'chest' | 'butt';
/** A poke there is a cheeky way to be noticed, and the only touch there is for them. */
const isPoked = (region: CompanionTouchRegion): region is Poked => region === 'chest' || region === 'butt';
const STROKES: Readonly<Record<Exclude<CompanionTouchRegion, Poked>, Doing>> = {
  head: ['strokes', 'stroking', 'your head'],
  forehead: ['strokes', 'stroking', 'your forehead'],
  nose: ['strokes', 'stroking', 'the bridge of your nose'],
  cheek: ['caresses', 'caressing', 'your cheek'],
  lips: ['traces', 'tracing', 'your lips with a fingertip'],
  chin: ['scratches', 'scratching', 'you under the chin'],
  ear: ['strokes', 'stroking', 'your ear'],
  shoulder: ['rubs', 'rubbing', 'your shoulder'],
  arm: ['strokes', 'stroking', 'your arm'],
  hand: ['strokes', 'stroking', 'your hand'],
  back: ['rubs', 'rubbing', 'your back'],
  belly: ['rubs', 'rubbing', 'your belly'],
  foot: ['tickles', 'tickling', 'your foot'],
  tail: ['strokes', 'stroking', 'your tail'],
  body: ['strokes', 'stroking', 'you'],
};
const RESTS: Readonly<Partial<Record<CompanionTouchRegion, string>>> = {
  cheek: 'cups your cheek in their hand', arm: 'holds your arm', hand: 'holds your hand',
};
const TAPS: Readonly<Partial<Record<CompanionTouchRegion, string>>> = {
  forehead: 'taps your forehead', nose: 'boops your nose', cheek: 'playfully pokes your cheek', chin: 'taps you under the chin',
  ear: 'playfully flicks your ear', shoulder: 'taps you on the shoulder', hand: 'taps your hand', back: 'taps you on the back',
  tail: 'gives your tail a playful tug', chest: 'playfully pokes your boobs', butt: 'playfully pokes your butt',
};

/** What her Partner did, without saying who. */
function touchInWords({ kind, region, count, durationMs }: CompanionTouch): string {
  const time = roughTime(durationMs);
  const long = durationMs >= LONG_MS;
  const endless = durationMs >= ENDLESS_MS;
  const times = count === 2 ? 'twice' : `${inWords(count)} times`;
  // Once: how long it lasted. Several times: how often, and over what time.
  const often = count === 1 ? '' : ` ${times}${time ? ` over ${time}` : ''}`;
  const rests = (words: string): string => {
    if (often) return `${words}${often}`;
    if (endless) return `${words} and stays like that, for ${time}`;
    if (long) return `${words} for a good while, ${time}`;
    return `${words} for ${time ?? 'a moment'}`;
  };
  switch (kind) {
    case 'headpat':
      if (count > 1) return `gives you ${inWords(count)} gentle headpats`;
      return time ? rests('rests a hand on your head') : 'gives you a gentle headpat';
    case 'petting': {
      const [does, doing, what] = STROKES[isPoked(region) ? 'body' : region];
      if (often) return long ? `goes back to ${doing} ${what} again and again,${often}` : `${does} ${what}${often}`;
      if (endless) return `goes on and on ${doing} ${what}, for ${time}`;
      if (long) return `takes their time ${doing} ${what}, for ${time}`;
      return time ? `${does} ${what} for ${time}` : `briefly ${does} ${what}`;
    }
    case 'hug':
      if (often) return `hugs you${often}`;
      if (endless) return `holds you close and does not let go, for ${time}`;
      if (long) return `holds you close in a long hug, for ${time}`;
      return time ? `hugs you for ${time}` : 'gives you a quick hug';
    case 'kiss': {
      const place = region === 'head' ? 'the top of your head' : `your ${region}`;
      if (count > 4) return `covers ${place} in kisses, ${inWords(count)} of them`;
      if (often) return `kisses ${place}${often}`;
      if (endless) return `does not stop kissing ${place}, for ${time}`;
      if (long) return `gives ${place} a long, lingering kiss, for ${time}`;
      return time ? `kisses ${place} tenderly for ${time}` : `gives ${place} a quick kiss`;
    }
    case 'hold':
      return rests(RESTS[region] ?? `rests a hand on your ${region}`);
    case 'poke':
      return `${TAPS[region] ?? `pokes your ${region}`}${count === 1 ? '' : ` ${times}`}${isPoked(region) ? ' to get your attention' : ''}`;
  }
}

/**
 * What she reads when her Partner has touched her: one of a fixed set of sentences, made from the typed touch alone.
 * Every path to her uses it, so no caller can put words of its own here. The gateway signs a touch and the agent
 * compares the sentence, so both have to come from the same release.
 */
export function describeCompanionTouch({ next = [], ...first }: CompanionTouches): string {
  return `Your Partner ${[first, ...next].map(touchInWords).join(', then ')}.`;
}

export const COMPANION_LOCATION_TRANSITIONS = ['left', 'arrived'] as const;

export type CompanionLocationTransition = typeof COMPANION_LOCATION_TRANSITIONS[number];

/** Body of `POST /v1/companion/stimuli`. No caller-authored prompt text is accepted. */
export interface CompanionTouchStimulusRequest extends CompanionTouch {
  satelliteId: string;
  endpointId: string;
  claimType: string;
  sessionId: string;
  deviceId: string;
  responseMode: 'respond' | 'observe';
}

/**
 * Hub-derived place transition. Coordinates and caller-authored prose are not
 * members of this type and the HTTP parser rejects them as unknown fields.
 */
export interface CompanionLocationTransitionStimulusRequest {
  satelliteId: string;
  endpointId: string;
  claimType: string;
  sessionId: string;
  deviceId: string;
  kind: CompanionLocationTransition;
  placeId: string;
  placeLabel: string;
  responseMode: 'respond' | 'observe';
}

export type CompanionStimulusRequest =
  | CompanionTouchStimulusRequest
  | CompanionLocationTransitionStimulusRequest;

/** 200 body of `POST /v1/companion/stimuli`. */
export interface CompanionTouchStimulusResponse {
  status: 'accepted';
  messageId: string;
  response?: string;
}

/**
 * Internal (agent → gateway) sidecar describing where a previewable artifact
 * lives on disk. This NEVER enters a `CompanionEventEnvelope`; the gateway
 * strips it into its preview registry before publishing the redacted payload.
 */
export interface CompanionArtifactPreviewSource {
  artifactId: string;
  localPath: string;
  mediaType: string;
  sizeBytes: number;
}
