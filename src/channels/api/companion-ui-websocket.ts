import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import { isRfc4122Uuid } from '../../shared/utils/types.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import type {
  BrowserSessionAttachmentSnapshot,
  CompanionUiAttachmentSnapshot,
} from '../../shared/contracts/browser-session-attachment.js';
import type {
  CompanionUiSocketFrame,
  GatewayCompanionUiActionBroker,
} from '../../boundary/gateway/companion-ui-action-broker.js';
import type { CompanionUiAudioIngressPort } from '../../boundary/gateway/companion-ui-audio-ingress.js';
import type { CompanionUiSpokenTurn, GatewayCompanionUiSpeech } from '../../boundary/gateway/companion-ui-speech.js';
import { FleetAuthorizationDeniedError } from '../../boundary/gateway/fleet-authorization-context.js';
import {
  companionUiDeviceFreeCeiling,
  companionUiPromptContent,
  COMPANION_UI_MEDIA_FRAME_BYTES,
  COMPANION_UI_PROTOCOL_LIMITS,
  parseCompanionUiActionFrame,
  parseCompanionUiSessionConfigureFrame,
  parseCompanionUiSightFrame,
  type CompanionUiSessionConfigureFrame,
  type CompanionUiPhysicalCapabilityCeiling,
} from '../../boundary/fleet-auth/companion-ui-action.js';
import {
  COMPANION_APPROVALS_V2_CAPABILITY,
  COMPANION_EMBODIMENT_CAPABILITY,
  COMPANION_UI_CONTACT_UNLINKED_CAPABILITY,
  COMPANION_UI_DIALOGUE_CAPABILITY,
  COMPANION_UI_REPLY_DELTAS_CAPABILITY,
  COMPANION_UI_SPEECH_CAPABILITY,
  COMPANION_UI_THREAD_HISTORY_CAPABILITY,
  companionEventKindsForScopes,
  type CompanionApprovalRequestedPayload,
  type CompanionApprovalResolvedPayload,
  type CompanionEventEnvelope,
  type CompanionEventKind,
} from '../../shared/contracts/companion-relay.js';
import type { CompanionView } from '../../shared/contracts/companion-sight.js';
import type { CompanionEventRelay, CompanionEventSubscriber } from '../backplane/companion-relay/relay.js';
import {
  getBearerToken,
  hasCookieValue,
  isExpectedApiToken,
  principalFromApiKeyToken,
  type UnscopedApiAuthPrincipal,
} from '../backplane/http/auth.js';
import { isLoopbackHost } from '../../shared/net/hosts.js';
import { resolveFleetSessionCookie } from './server/fleet-auth-cookie.js';
import { REQUEST_CAPABILITY_ASSERTION_HEADERS } from '../../boundary/fleet-auth/request-capability-transport.js';
import { CompanionUiAudioSocketSession } from './companion-ui-audio-socket.js';
import { CompanionUiInteractions } from './companion-ui-interactions.js';
import {
  classifyCompanionUiActionFailure,
  companionUiActionFailureFrame,
  CompanionUiContactUnlinkedError,
  CompanionUiSocketDeniedError,
} from './companion-ui-action-failure.js';
import {
  BoundedWebSocketOutput,
  WEBSOCKET_OUTPUT_LIMITS,
} from '../../shared/net/bounded-websocket-output.js';
import { CompanionDisplayLinks, type CompanionDisplayConfig } from './companion-display.js';
import { CompanionUiReplyDeltaStream } from './companion-ui-reply-deltas.js';

const log = createComponentLogger('CompanionUiWebSocket');
const PATH_PATTERN = /^\/companion-ui\/companions\/([0-9a-f-]+)\/(ws|display)$/u;
const CLOSE = Object.freeze({ denied: 4403, authorityChanged: 4401, shutdown: 1012 });
const RUNTIME_LIMITS = Object.freeze({
  maxRequestIdsPerSocket: 4_096,
  /** A look belongs to what the person says in the next moments. After this it no longer shows what they mean. */
  viewsMaxAgeMs: 30_000,
  authorityPollMs: 5_000,
  /** A reverse proxy cuts a connection that has carried nothing for a while, often after a minute. */
  keepaliveMs: 25_000,
  maxPendingAudioFrames: 32,
  /** A page keeps its microphone for a minute without a connection, and may notice later than the gateway that it has none. */
  audioRemainsMs: 120_000,
});
/** What `session.ready` names as the device. */
const OPERATOR_KEY_DEVICE = Object.freeze({ id: 'operator-key', label: 'Operator key' });
const DISPLAY_DEVICE = Object.freeze({ id: 'display', label: 'Glasses' });
const DISPLAY_RESOURCES = new Set([
  'conversation.history', 'conversation.interact', 'conversation.interrupt', 'conversation.touch', 'shards.list',
]);
const DISPLAY_DETACHED = JSON.stringify({ schemaVersion: 1, type: 'display.detached' });
const BROWSER_DEVICE = Object.freeze({ id: 'browser', label: 'Browser' });
const FORBIDDEN_BROWSER_AUTHORITY_HEADERS = new Set([
  'x-author-id', 'x-author-name', 'x-canonical-contact-id', 'x-channel-id', 'x-channel-type',
  'x-companion-id', 'x-device-id', 'x-place-id', 'x-psfn-action', 'x-psfn-author',
  'x-psfn-author-id', 'x-psfn-author-name', 'x-psfn-capability', 'x-psfn-channel-id',
  'x-psfn-companion-id', 'x-psfn-request-capability', 'x-psfn-resource',
  ...REQUEST_CAPABILITY_ASSERTION_HEADERS,
]);

/**
 * Key-path action broker (psfn-framework-7oh9y). A session admitted with an
 * ADMIN_TOKEN / API_KEY bearer carries no fleet authorization context; the
 * gateway dispatches its frames with the key principal exactly as the REST API
 * would.
 */
interface CompanionUiOperatorActionBroker {
  execute(input: CompanionUiSocketFrame & Readonly<{ principal: UnscopedApiAuthPrincipal }>): Promise<unknown>;
}

export interface CompanionUiWebSocketConfig {
  /**
   * Exact origin the socket is pinned to. HTTPS, or plain HTTP on a loopback
   * host only (the same transport policy the key-authenticated REST API has).
   */
  readonly canonicalOrigin: string;
  readonly display?: CompanionDisplayConfig;
  /** SSO composition: admits a signed-in person's browser from its session cookie. */
  readonly actionBroker?: GatewayCompanionUiActionBroker;
  /**
   * Key path (psfn-framework-7oh9y): ADMIN_TOKEN / API_KEY bearers admitted
   * directly on the upgrade, with no SSO session.
   * Fleet auth adds SSO; it is never a precondition for this surface.
   */
  readonly operatorKeys?: readonly string[];
  /**
   * The deployment ADMIN_TOKEN, admitted from its HttpOnly `psfn_token`
   * cookie so a browser (which cannot set an Authorization header on a
   * WebSocket) reaches the key path (key-or-SSO ruling). Must be one of
   * `operatorKeys`; the exact canonical Origin still gates the upgrade.
   */
  readonly adminTokenCookieKey?: string;
  readonly operatorActionBroker?: CompanionUiOperatorActionBroker;
  readonly audioIngress?: CompanionUiAudioIngressPort;
  readonly screenAudioTranscript?: (
    input: Readonly<{
      companionId: CompanionId;
      /** Absent on the key path: a key is its own authority. */
      attachment?: CompanionUiAttachmentSnapshot;
      requestId: string;
      transcript: string;
    }>,
  ) => Promise<string>;
  /** Reads replies aloud, for each companion that has a voice. */
  readonly speech?: GatewayCompanionUiSpeech;
  readonly eventRelay: CompanionEventRelay;
  readonly authorityPollMs?: number;
  readonly maxPendingAudioFrames?: number;
  readonly createWebSocketServer?: () => WebSocketServer;
}

/** An operator key, or a signed-in person's own browser. */
interface DirectSession {
  readonly device: Readonly<{ id: string; label: string }>;
  readonly companionId: CompanionId;
  readonly principalId: string;
  readonly physicalCeiling: CompanionUiPhysicalCapabilityCeiling;
  /** The signed-in person. A key is its own authority and has none. */
  readonly attachment?: BrowserSessionAttachmentSnapshot;
  /**
   * Rejects once the authority this socket opened with is gone. Absent for a
   * key: the bearer was verified on the upgrade and does not expire.
   */
  readonly refresh?: () => Promise<void>;
  readonly execute: (frame: CompanionUiSocketFrame) => Promise<unknown>;
}

function rawHeaderCount(request: IncomingMessage, name: string): number {
  let count = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === name) count += 1;
  }
  return count;
}

function hasForbiddenAuthorityHeader(request: IncomingMessage): boolean {
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (FORBIDDEN_BROWSER_AUTHORITY_HEADERS.has(request.rawHeaders[index]?.toLowerCase() ?? '')) return true;
  }
  return false;
}

/** A session speaks for itself; nothing on it may claim to speak for a Hub or a device. */
function assertNoDelegatedAuthority(request: IncomingMessage): void {
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index]?.toLowerCase() ?? '';
    if (name.startsWith('x-psfn-') || name.startsWith('x-identity-claim-')) {
      throw new Error('direct sessions carry no Hub or identity claims');
    }
  }
}

function rejectUpgrade(socket: Duplex, status: 400 | 401 | 403 | 404 | 503): void {
  if (socket.destroyed) return;
  const text = status === 400 ? 'Bad Request'
    : status === 401 ? 'Unauthorized'
      : status === 403 ? 'Forbidden'
        : status === 404 ? 'Not Found'
          : 'Service Unavailable';
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function rawDataBytes(raw: RawData): Uint8Array {
  if (raw instanceof Buffer) return raw;
  if (Array.isArray(raw)) return new Uint8Array(Buffer.concat(raw));
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
}

function sendJson(output: BoundedWebSocketOutput, value: unknown, settled?: () => void): boolean {
  return output.send(JSON.stringify(value), {}, settled);
}

interface ActionFailureContext {
  requestId: string;
  dispatching: boolean;
  deltas?: CompanionUiReplyDeltaStream;
  aloud?: CompanionUiSpokenTurn;
}

/**
 * Report one failed action frame. A denial or internal failure closes the
 * socket; a cancelled turn is the expected terminal of an interrupt, so the
 * socket stays open for the next request (psfn-framework-mg891), and so it does
 * where the page can say that nobody here is linked to the account.
 */
function reportActionFailure(
  target: Readonly<{
    output: BoundedWebSocketOutput;
    companionId: CompanionId;
    /** The page knows the code `contact_unlinked`. */
    contactUnlinked: boolean;
    close: (code: number, reason: string) => void;
  }>,
  error: unknown,
  failure: ActionFailureContext,
): void {
  const reason = classifyCompanionUiActionFailure(error, failure.dispatching);
  const code = reason === 'contact_unlinked' && !target.contactUnlinked ? 'internal_error' : reason;
  const details = {
    companionId: target.companionId,
    requestId: failure.requestId,
    code,
    error: toErrorMessage(error),
  };
  sendJson(target.output, companionUiActionFailureFrame(failure.requestId, code));
  if (code === 'cancelled') {
    log.info('Companion UI interaction cancelled', details);
    return;
  }
  if (code === 'denied') log.warn('Companion UI action denied', details);
  else log.error('Companion UI action failed', details);
  if (code === 'contact_unlinked') return;
  target.close(CLOSE.denied, code === 'denied' ? 'action denied' : 'action failed');
}

/**
 * Echo of the negotiated wire capabilities in `session.ready`. Thread history
 * needs no further condition: the operator key's channel and a signed-in
 * person's own thread both outlast the socket.
 */
function readyEventCapabilities(input: Readonly<{
  approvals: boolean;
  replyDeltas: boolean;
  threadHistory: boolean;
  embodiment: boolean;
  speech: boolean;
  dialogueOnly: boolean;
  contactUnlinked: boolean;
}>): readonly string[] {
  return [
    ...(input.approvals ? [COMPANION_APPROVALS_V2_CAPABILITY] : []),
    ...(input.replyDeltas ? [COMPANION_UI_REPLY_DELTAS_CAPABILITY] : []),
    ...(input.threadHistory ? [COMPANION_UI_THREAD_HISTORY_CAPABILITY] : []),
    ...(input.embodiment ? [COMPANION_EMBODIMENT_CAPABILITY] : []),
    ...(input.speech ? [COMPANION_UI_SPEECH_CAPABILITY] : []),
    ...(input.contactUnlinked ? [COMPANION_UI_CONTACT_UNLINKED_CAPABILITY] : []),
    ...(input.speech && input.dialogueOnly ? [COMPANION_UI_DIALOGUE_CAPABILITY] : []),
  ];
}

/**
 * A capability-gated read is admitted only on a session whose `session.ready`
 * echoed that capability: the server enforces the negotiation instead of
 * trusting the browser to send `conversation.history` only when granted.
 */
function assertResourceNegotiated(resource: string, readyCapabilities: readonly string[]): void {
  if (resource === 'conversation.history'
    && !readyCapabilities.includes(COMPANION_UI_THREAD_HISTORY_CAPABILITY)) {
    throw new CompanionUiSocketDeniedError('thread history was not negotiated');
  }
}

/**
 * A picture has an address now. A page loaded before that still asks for it
 * here, and shows this in its place; a refusal would end its connection.
 */
function pictureMovedFrame(requestId: string, artifactId: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    type: 'event',
    event: {
      type: 'artifact.preview.error',
      requestId,
      artifactId,
      message: 'Reload the app to open pictures. This version is out of date.',
    },
  };
}

function projectCompanionEventFrame(
  envelope: CompanionEventEnvelope,
  eventCapabilities: readonly string[],
): Readonly<{
  schemaVersion: 1;
  type: 'event';
  event: Readonly<{ type: CompanionEventKind; data: unknown }>;
}> {
  if (envelope.kind === 'approval.requested') {
    if (!eventCapabilities.includes(COMPANION_APPROVALS_V2_CAPABILITY)) {
      throw new Error('Companion UI approval event requires approvals.v2');
    }
    const payload = envelope.payload as CompanionApprovalRequestedPayload;
    if (!payload.sourceSystem || !payload.attribution || !payload.action
      || !payload.scope || !payload.reason || !payload.grantMode
      || payload.attribution.parentId !== envelope.companionId
      || payload.attribution.shardId !== envelope.shardId) {
      throw new Error('Companion UI approval event is missing required v2 fields');
    }
  } else if (envelope.kind === 'approval.resolved') {
    const payload = envelope.payload as CompanionApprovalResolvedPayload;
    if (!envelope.companionId || payload.shardId !== envelope.shardId) {
      throw new Error('Companion UI approval resolution has mismatched routing metadata');
    }
  }
  return Object.freeze({
    schemaVersion: 1,
    type: 'event',
    event: Object.freeze({ type: envelope.kind, data: envelope.payload }),
  });
}

export class CompanionUiWebSocketAdapter {
  private readonly displays?: CompanionDisplayLinks;
  private readonly expectedOrigin: string;
  private readonly expectedHost: string;
  private readonly authorityPollMs: number;
  private readonly maxPendingAudioFrames: number;
  private readonly webSocketServer: WebSocketServer;
  private readonly activeSockets = new Map<WebSocket, BoundedWebSocketOutput>();
  private readonly pendingSockets = new Set<Duplex>();
  /**
   * Every page that may listen, and the conversation it belongs to. One person may have several of them open. One
   * that has listened stays for a time after its connection: the page may come back for what was not answered.
   */
  private readonly listeners = new Map<CompanionUiAudioSocketSession, string>();
  private pendingUpgrades = 0;
  private stopped = false;

  private readonly keyPath: boolean;

  constructor(private readonly config: CompanionUiWebSocketConfig) {
    const origin = new URL(config.canonicalOrigin);
    const loopbackHttp = origin.protocol === 'http:' && isLoopbackHost(origin.hostname);
    if ((origin.protocol !== 'https:' && !loopbackHttp) || origin.origin !== config.canonicalOrigin) {
      throw new Error('Companion UI canonical origin must be an exact HTTPS origin (or HTTP on loopback)');
    }
    this.keyPath = (config.operatorKeys?.length ?? 0) > 0
      && config.operatorActionBroker !== undefined;
    if (!this.keyPath && !config.actionBroker) {
      throw new Error('Companion UI requires fleet sign-in or an operator key');
    }
    if (Boolean(config.audioIngress) !== Boolean(config.screenAudioTranscript)) {
      throw new Error('Companion UI audio ingress requires screening');
    }
    this.expectedOrigin = origin.origin;
    this.expectedHost = origin.host;
    this.authorityPollMs = config.authorityPollMs ?? RUNTIME_LIMITS.authorityPollMs;
    if (!Number.isSafeInteger(this.authorityPollMs) || this.authorityPollMs < 250) {
      throw new Error('Companion UI authority poll interval is invalid');
    }
    this.maxPendingAudioFrames = config.maxPendingAudioFrames
      ?? RUNTIME_LIMITS.maxPendingAudioFrames;
    if (!Number.isSafeInteger(this.maxPendingAudioFrames)
      || this.maxPendingAudioFrames < 1) {
      throw new Error('Companion UI audio backpressure limit is invalid');
    }
    if (config.display) {
      this.displays = new CompanionDisplayLinks(config.display, origin.origin, this.authorityPollMs,
        () => !this.stopped && this.connectionCount() < WEBSOCKET_OUTPUT_LIMITS.maxConnections, RUNTIME_LIMITS.keepaliveMs);
    }
    this.webSocketServer = config.createWebSocketServer?.()
      ?? new WebSocketServer({
        noServer: true,
        maxPayload: COMPANION_UI_MEDIA_FRAME_BYTES,
        perMessageDeflate: false,
        autoPong: false,
      });
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const rawTarget = request.url ?? '';
    const path = rawTarget.split('?', 1)[0] ?? '';
    if (!path.startsWith('/companion-ui/')) return false;
    const match = PATH_PATTERN.exec(path);
    const display = match?.[2] === 'display';
    if (!match || rawTarget !== path || !isRfc4122Uuid(match[1]) || (display && !this.displays)) {
      rejectUpgrade(socket, 404);
      return true;
    }
    void this.admitUpgrade(request, socket, head, match[1] as CompanionId, display);
    return true;
  }

  rejectUnknownUpgrade(socket: Duplex): void {
    rejectUpgrade(socket, 404);
  }

  signOutOperatorDisplays(): void { this.displays?.signOutOperator(); }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.displays?.stop();
    for (const socket of this.pendingSockets) socket.destroy();
    for (const output of this.activeSockets.values()) output.close(CLOSE.shutdown, 'server shutdown');
    await new Promise<void>((resolve, reject) => {
      this.webSocketServer.close(error => {
        if (error && error.message !== 'The server is not running') reject(error);
        else resolve();
      });
    });
  }

  private connectionCount(): number {
    return this.activeSockets.size + this.pendingUpgrades + (this.displays?.connections ?? 0);
  }

  private async admitUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    companionId: CompanionId,
    display: boolean,
  ): Promise<void> {
    if (this.stopped
      || this.connectionCount() >= WEBSOCKET_OUTPUT_LIMITS.maxConnections) {
      rejectUpgrade(socket, 503);
      return;
    }
    this.pendingUpgrades += 1;
    this.pendingSockets.add(socket);
    let pending = true;
    const releasePending = (): void => {
      if (!pending) return;
      pending = false;
      this.pendingUpgrades -= 1;
      this.pendingSockets.delete(socket);
      socket.off('close', releasePending);
    };
    const promote = (webSocket: WebSocket): boolean => {
      releasePending();
      if (this.stopped
        || this.connectionCount() >= WEBSOCKET_OUTPUT_LIMITS.maxConnections) {
        webSocket.terminate();
        return false;
      }
      return true;
    };
    socket.once('close', releasePending);
    let resolvingPerson = false;
    try {
      const cookieKey = this.adminTokenFromCookie(request);
      const sessionToken = cookieKey === undefined ? this.browserSessionToken(request) : undefined;
      const fromCookie = cookieKey !== undefined || sessionToken !== undefined;
      if (display && !fromCookie) throw new CompanionUiSocketDeniedError('display requires a signed-in browser');
      this.assertUpgradeMetadata(request, fromCookie ? 'cookie' : 'bearer');
      const operatorKey = cookieKey ?? (this.keyPath
        ? this.config.operatorKeys!.find(key => isExpectedApiToken(getBearerToken(request), key))
        : undefined);
      if (operatorKey !== undefined || sessionToken !== undefined) {
        // A bearer comes without cookies, a browser with exactly one Cookie header.
        if (rawHeaderCount(request, 'cookie') !== (fromCookie ? 1 : 0)) throw new Error('unexpected cookie');
        assertNoDelegatedAuthority(request);
        delete request.headers.authorization;
        delete request.headers.cookie;
        resolvingPerson = operatorKey === undefined;
        const session = operatorKey !== undefined
          ? this.operatorKeySession(companionId, operatorKey)
          : await this.browserSession(companionId, sessionToken!);
        if (display && !this.displays?.has(companionId)) throw new CompanionUiSocketDeniedError('unknown companion');
        this.webSocketServer.handleUpgrade(request, socket, head, webSocket => {
          if (!promote(webSocket)) return;
          if (!display) return this.attachDirectSocket(webSocket, session);
          const { capabilities, telemetryScopes } = session.physicalCeiling;
          this.displays!.control(webSocket, {
            companionId, principalId: session.principalId, refresh: session.refresh,
            sessionRecordId: session.attachment?.deviceActor.sessionRecordId,
            attach: bridge => this.attachDirectSocket(bridge, {
              ...session,
              device: DISPLAY_DEVICE,
              physicalCeiling: {
                capabilities,
                telemetryScopes: telemetryScopes.filter(scope => scope === 'status' || scope === 'emotion'),
              },
            }),
          });
        });
        return;
      }
      throw new CompanionUiSocketDeniedError('no operator key and no fleet session');
    } catch (error) {
      releasePending();
      if (classifyCompanionUiActionFailure(error, resolvingPerson) === 'denied') {
        rejectUpgrade(socket, 403);
        return;
      }
      // A refused person is on the fleet audit record. A store that cannot
      // answer leaves no other trace than this.
      log.error('Companion UI upgrade failed', { companionId, error: toErrorMessage(error) });
      rejectUpgrade(socket, 503);
    }
  }

  /** The ADMIN_TOKEN carried by exactly one `psfn_token` cookie, or undefined. */
  private adminTokenFromCookie(request: IncomingMessage): string | undefined {
    const key = this.config.adminTokenCookieKey;
    if (!this.keyPath || !key
      || rawHeaderCount(request, 'authorization') !== 0
      || rawHeaderCount(request, 'cookie') !== 1
      || !(this.config.operatorKeys ?? []).some(operatorKey => isExpectedApiToken(key, operatorKey))) {
      return undefined;
    }
    return hasCookieValue(request, 'psfn_token', key) ? key : undefined;
  }

  private assertUpgradeMetadata(request: IncomingMessage, credential: 'bearer' | 'cookie' = 'bearer'): void {
    if (this.stopped
      || rawHeaderCount(request, 'host') !== 1
      || rawHeaderCount(request, 'origin') !== 1
      || rawHeaderCount(request, 'authorization') !== (credential === 'cookie' ? 0 : 1)
      || rawHeaderCount(request, 'sec-websocket-protocol') !== 0
      || request.headers.host !== this.expectedHost
      || request.headers.origin !== this.expectedOrigin
      || hasForbiddenAuthorityHeader(request)) throw new Error('invalid upgrade metadata');
  }

  /** What this gateway can offer a session with her: whether she can hear, and whether she can speak. */
  private directCeiling(companionId: CompanionId): CompanionUiPhysicalCapabilityCeiling {
    return companionUiDeviceFreeCeiling({
      hears: this.config.audioIngress?.available(companionId) ?? false,
      speaks: this.config.speech?.available(companionId) ?? false,
    });
  }

  /** Key path: the key IS the human authority. */
  private operatorKeySession(companionId: CompanionId, operatorKey: string): DirectSession {
    const principal = principalFromApiKeyToken(operatorKey);
    const connectionId = randomUUID();
    return {
      device: OPERATOR_KEY_DEVICE,
      companionId,
      principalId: principal.id,
      physicalCeiling: this.directCeiling(companionId),
      execute: frame => this.config.operatorActionBroker!.execute({ ...frame, principal, connectionId }),
    };
  }

  /** The fleet session of a browser, or undefined. A browser never sends a bearer beside it. */
  private browserSessionToken(request: IncomingMessage): string | undefined {
    if (!this.config.actionBroker || rawHeaderCount(request, 'authorization') !== 0) return undefined;
    const cookie = resolveFleetSessionCookie(request);
    return cookie.state === 'valid' ? cookie.token : undefined;
  }

  /**
   * Direct path: resolves the person before the upgrade completes. Their
   * authority is checked again by the action broker on every frame, and by
   * `refresh` where no frame arrives: on the poll and before each event.
   */
  private async browserSession(companionId: CompanionId, sessionToken: string): Promise<DirectSession> {
    const broker = this.config.actionBroker!;
    const person = {
      sessionToken, companionId, connectionId: randomUUID(), physicalCeiling: this.directCeiling(companionId),
    };
    const admission = await broker.admitBrowserSession(person);
    const { attachment, physicalCeiling } = admission;
    return {
      device: BROWSER_DEVICE,
      companionId,
      principalId: attachment.actor.principalId,
      physicalCeiling,
      attachment,
      refresh: async () => {
        const confirmed = await broker.admitBrowserSession({
          ...person, confirmsEventId: admission.authorizationEventId,
        });
        if (!isDeepStrictEqual(confirmed, admission)) {
          throw new CompanionUiSocketDeniedError('browser session authority changed');
        }
      },
      execute: frame => broker.execute({ ...frame, sessionToken, attachment }),
    };
  }

  private attachDirectSocket(socket: WebSocket, session: DirectSession): void {
    const { attachment, companionId, physicalCeiling, principalId } = session;
    const display = session.device === DISPLAY_DEVICE;
    // As in the store: a person has a thread of their own, and all operator keys share one.
    const conversation = `${companionId} ${attachment?.channel.id ?? 'operator'}`;
    let closed = false;
    /** The last frame that configured the session. */
    let configured: CompanionUiSessionConfigureFrame | undefined;
    let readyCapabilities: readonly string[] = [];
    /** The newest look at what the person shows her. Somebody who goes on after a pause still means the same one. */
    let shown: readonly CompanionView[] = [];
    let shownTimer: ReturnType<typeof setTimeout> | undefined;
    const show = (views: readonly CompanionView[]): void => {
      clearTimeout(shownTimer);
      shown = views;
      if (views.length > 0) shownTimer = setTimeout(() => { shown = []; }, RUNTIME_LIMITS.viewsMaxAgeMs).unref();
    };
    let audioSocket: CompanionUiAudioSocketSession | null = null;
    let subscriber: CompanionEventSubscriber | undefined;
    let unsubscribeEvents: (() => void) | null = null;
    let eventDelivery = Promise.resolve();
    const seenRequestIds = new Set<string>();
    const interactions = new CompanionUiInteractions();
    let output!: BoundedWebSocketOutput;
    let pings = 0;
    /** Who waits for the answer to a ping: then the page has everything that was sent before it. */
    const waitingForPong: { readonly ping: number; readonly answered: () => void }[] = [];
    const ping = (answered?: () => void): void => {
      pings += 1;
      if (answered) waitingForPong.push({ ping: pings, answered });
      output.ping(Buffer.from(String(pings)));
    };
    const close = (code: number, reason: string, detached = false): void => {
      if (closed) return;
      closed = true;
      show([]);
      clearInterval(watch);
      clearInterval(keepalive);
      unsubscribeEvents?.();
      unsubscribeEvents = null;
      const listener = audioSocket;
      listener?.close(reason);
      if (listener?.hasListened && !display) {
        setTimeout(() => { this.listeners.delete(listener); }, RUNTIME_LIMITS.audioRemainsMs).unref();
      } else if (listener) this.listeners.delete(listener);
      audioSocket = null;
      speech?.close();
      for (const { answered } of waitingForPong.splice(0)) answered();
      if (detached) output.closed();
      else output.close(code, reason);
    };
    output = new BoundedWebSocketOutput(socket, WEBSOCKET_OUTPUT_LIMITS, reason => {
      close(CLOSE.denied, reason);
    });
    this.activeSockets.set(socket, output);
    const onPing = (data: Buffer): void => { output.pong(data); };
    socket.on('ping', onPing);
    const reportFailure = (error: unknown, failure: ActionFailureContext): void => {
      reportActionFailure({ output, companionId, contactUnlinked: configured?.contactUnlinked ?? false, close }, error, failure);
    };
    const reserveRequestId = (requestId: string): void => {
      if (seenRequestIds.has(requestId)
        || seenRequestIds.size >= RUNTIME_LIMITS.maxRequestIdsPerSocket) {
        throw new CompanionUiSocketDeniedError('duplicate or exhausted request identifier');
      }
      seenRequestIds.add(requestId);
    };
    const assertOpen = (): void => {
      if (closed || this.stopped || socket.readyState !== WebSocket.OPEN) {
        throw new CompanionUiSocketDeniedError('session closed');
      }
    };
    const authorityLost = (error: unknown): void => {
      if (closed) return;
      log.info('Companion UI session authority ended', {
        companionId,
        principalId,
        reason: error instanceof FleetAuthorizationDeniedError ? error.code : toErrorMessage(error),
      });
      close(CLOSE.authorityChanged, 'authority changed');
    };
    const dispatchAction = async (
      body: Uint8Array,
      signal?: AbortSignal,
      onReplyDelta?: (text: string) => void,
      views: readonly CompanionView[] = [],
      mayFinish?: () => Promise<void>,
    ): Promise<unknown> => {
      assertOpen();
      const seen = readyCapabilities.includes(COMPANION_EMBODIMENT_CAPABILITY);
      return await session.execute({
        rawBody: body,
        companionId,
        physicalCeiling,
        interrupt: interactionId => interactions.interrupt(interactionId),
        page: {
          heard: readyCapabilities.includes(COMPANION_UI_SPEECH_CAPABILITY),
          seen,
          ...(seen && configured?.screen ? { screen: configured.screen } : {}),
          ...(views.length > 0 ? { views } : {}),
        },
        ...(signal ? { signal } : {}),
        ...(onReplyDelta ? { onReplyDelta } : {}),
        ...(mayFinish ? { mayFinish } : {}),
      });
    };
    const refreshAuthority = async (): Promise<void> => {
      assertOpen();
      await session.refresh?.();
    };
    const speech = physicalCeiling.capabilities.includes('audio_output') ? this.config.speech!.open({
      companionId,
      // A slow line has one sentence to carry at a time. With more, whatever comes after them would be late by as
      // much: an answer, a movement, and the end of a reply that nobody wants to hear any more.
      send: async event => {
        await new Promise<void>(sent => { sendJson(output, { schemaVersion: 1, type: 'event', event }, sent); });
        if (event.data === 'audio-end' && !closed) await new Promise<void>(ping);
      },
      refresh: async () => {
        try {
          await refreshAuthority();
        } catch (error) {
          authorityLost(error);
          throw error;
        }
      },
    }) : undefined;
    if (physicalCeiling.capabilities.includes('speech_to_text')) {
      audioSocket = new CompanionUiAudioSocketSession({
        companionId,
        ingress: this.config.audioIngress!,
        maxPendingFrames: this.maxPendingAudioFrames,
        send: value => sendJson(output, value),
        refreshAuthority,
        attachment: () => attachment,
        reserveRequestId,
        dispatchAction: (body, signal, onReplyDelta, mayFinish) => (
          dispatchAction(body, signal, onReplyDelta, shown, mayFinish)
        ),
        screenTranscript: this.config.screenAudioTranscript!,
        interactions,
        ...(speech ? { speech } : {}),
        reportTurnFailure: error => {
          if (!(error instanceof CompanionUiContactUnlinkedError) || !configured?.contactUnlinked) return false;
          // No request of the page has this turn.
          reportFailure(error, { requestId: '', dispatching: true });
          return true;
        },
        others: () => [...this.listeners]
          .filter(([page, talksIn]) => page !== audioSocket && talksIn === conversation)
          .map(([page]) => page),
        terminateSocket: reason => close(CLOSE.denied, reason),
      });
      this.listeners.set(audioSocket, conversation);
    }
    // A store that has not answered by the next beat no longer vouches for this person.
    let unanswered = false;
    const watch = session.refresh ? setInterval(() => {
      if (unanswered) {
        authorityLost(new Error('authority check unanswered'));
        return;
      }
      unanswered = true;
      void session.refresh!().then(() => { unanswered = false; }, authorityLost);
    }, this.authorityPollMs) : undefined;
    watch?.unref();
    // A device that loses its network says no goodbye, and would count for minutes as a screen that shows her.
    // Its connection stays all the same: on a slow line a ping waits behind a sentence of hers.
    let unansweredPings = 0;
    const answers = (): boolean => unansweredPings < 2;
    /** Any frame of the page is one, also while its answer to a ping is still on the way. */
    const signOfLife = (): void => {
      const isBack = !answers();
      unansweredPings = 0;
      if (isBack && subscriber) this.config.eventRelay.tellBody(subscriber);
    };
    const onPong = (data: Buffer): void => {
      signOfLife();
      // Of several pings a browser may answer only the last.
      while (waitingForPong[0] && waitingForPong[0].ping <= Number(data)) waitingForPong.shift()!.answered();
    };
    socket.on('pong', onPong);
    const keepalive = setInterval(() => {
      unansweredPings += 1;
      ping();
    }, RUNTIME_LIMITS.keepaliveMs);
    keepalive.unref();
    const eventCapabilities = physicalCeiling.telemetryScopes.includes('approvals')
      ? [COMPANION_APPROVALS_V2_CAPABILITY] as const
      : [];
    const sendReady = (): void => {
      sendJson(output, {
        schemaVersion: 1,
        type: 'session.ready',
        device: session.device,
        capabilities: physicalCeiling.capabilities,
        telemetryScopes: physicalCeiling.telemetryScopes,
        eventCapabilities: readyCapabilities,
      });
    };
    /** A page may ask again at any time: when it starts or stops drawing her body, or draws it in another way. */
    const configure = (wanted: CompanionUiSessionConfigureFrame): void => {
      const before = configured;
      configured = wanted;
      // Only the description is new. Another subscription would tell the page again what it knows.
      if (before && isDeepStrictEqual({ ...wanted, screen: null }, { ...before, screen: null })) {
        sendReady();
        return;
      }
      const allowedKinds = companionEventKindsForScopes(physicalCeiling.telemetryScopes, wanted);
      const former = subscriber;
      subscriber = {
        companionId,
        allowedKinds,
        // The operator follows everything the companion does; a person only
        // what it does with them.
        ...(attachment ? { channelId: attachment.channel.id } : {}),
        answers,
        onEvent: (envelope) => {
          eventDelivery = eventDelivery.then(async () => {
            try {
              await session.refresh?.();
            } catch (error) {
              authorityLost(error);
            }
            if (!closed) sendJson(output, projectCompanionEventFrame(envelope, eventCapabilities));
          }).catch(() => {
            close(CLOSE.denied, 'event projection failed');
          });
        },
      };
      unsubscribeEvents = this.config.eventRelay.subscribe(subscriber, former);
      readyCapabilities = readyEventCapabilities({
        approvals: eventCapabilities.length > 0,
        replyDeltas: wanted.replyDeltas,
        threadHistory: wanted.threadHistory,
        embodiment: allowedKinds.includes('embodiment.action'),
        speech: wanted.speech && physicalCeiling.capabilities.includes('audio_output'),
        contactUnlinked: wanted.contactUnlinked,
        dialogueOnly: wanted.dialogueOnly === true,
      });
      sendReady();
      speech?.setWanted(readyCapabilities.includes(COMPANION_UI_SPEECH_CAPABILITY), wanted.dialogueOnly);
    };
    const onMessage = (raw: RawData, isBinary: boolean): void => {
      if (closed || socket.readyState !== WebSocket.OPEN) return;
      // The relay owns this frame. A new HUD page configures a fresh session on
      // the same authorized connection. No sight, speech or PCM crosses pages.
      if (display && !isBinary && Buffer.isBuffer(raw) && raw.byteLength === DISPLAY_DETACHED.length
        && raw.toString() === DISPLAY_DETACHED) {
        socket.off('message', onMessage).off('ping', onPing).off('pong', onPong);
        socket.off('close', onClose).off('error', onError);
        close(1000, 'display detached', true);
        this.attachDirectSocket(socket, session);
        return;
      }
      signOfLife();
      if (isBinary) {
        if (!configured || !audioSocket) {
          close(CLOSE.denied, 'audio stream not ready');
          return;
        }
        try {
          const audio = rawDataBytes(raw);
          if (audio.byteLength > COMPANION_UI_PROTOCOL_LIMITS.maxFrameBytes) throw new Error('Oversized audio');
          audioSocket.handleBinary(audio);
        } catch {
          close(CLOSE.denied, 'invalid audio frame');
        }
        return;
      }
      const body = rawDataBytes(raw);
      const failure: ActionFailureContext = { requestId: '', dispatching: false };
      void (async () => {
        const large = body.byteLength > COMPANION_UI_PROTOCOL_LIMITS.maxFrameBytes;
        if (large && (display || !configured || !physicalCeiling.capabilities.includes('image_upload'))) {
          throw new CompanionUiSocketDeniedError('file upload unavailable');
        }
        const wanted = large ? undefined : parseCompanionUiSessionConfigureFrame(body);
        if (wanted) {
          // Counts towards the frames of a socket; no request can carry this name.
          reserveRequestId(`session.configure ${seenRequestIds.size}`);
          configure(wanted);
          return;
        }
        if (!configured) throw new CompanionUiSocketDeniedError('session not configured');
        const views = large ? undefined : parseCompanionUiSightFrame(body);
        if (views) {
          reserveRequestId(`session.sight ${seenRequestIds.size}`);
          show(views);
          return;
        }
        if (!large && audioSocket && await audioSocket.tryHandleControl(body)) return;
        const frame = parseCompanionUiActionFrame(body);
        if (display && (!DISPLAY_RESOURCES.has(frame.resource) || 'attachments' in frame.body)) {
          throw new CompanionUiSocketDeniedError('resource unavailable on a display');
        }
        reserveRequestId(frame.requestId);
        failure.requestId = frame.requestId;
        if (frame.resource === 'artifact.preview') {
          sendJson(output, pictureMovedFrame(frame.requestId, (frame.body as Readonly<{ id: string }>).id));
          return;
        }
        assertResourceNegotiated(frame.resource, readyCapabilities);
        failure.dispatching = true;
        // In the order the frames came: what follows may be the turn that replaces this one.
        if (frame.resource === 'conversation.interrupt') speech?.skip();
        const isTurn = companionUiPromptContent(frame) !== undefined;
        // A shard answers in writing only, and is shown nothing.
        const inPerson = isTurn && frame.resource !== 'shards.interact';
        if (inPerson) {
          for (const [page, talksIn] of this.listeners) if (talksIn === conversation) page.writesInstead();
        }
        const aloud = inPerson ? speech?.beginTurn(() => { interactions.interrupt(frame.requestId); }) : undefined;
        failure.aloud = aloud;
        const deltas = CompanionUiReplyDeltaStream.forFrame({
          negotiated: configured.replyDeltas,
          resource: frame.resource,
          requestId: frame.requestId,
          send: value => { if (!closed) sendJson(output, value); },
        });
        failure.deltas = deltas;
        const run = (signal?: AbortSignal) => dispatchAction(body, signal, deltas && (text => {
          deltas.push(text);
          aloud?.write(text);
        }), inPerson ? shown : []);
        const result = isTurn ? await interactions.run(frame.requestId, run) : await run();
        deltas?.close();
        sendJson(output, {
          schemaVersion: 1,
          type: 'result',
          requestId: frame.requestId,
          ok: true,
          result,
        });
        aloud?.answer(result);
      })().catch((error: unknown) => {
        failure.deltas?.close();
        failure.aloud?.end();
        reportFailure(error, failure);
      });
    };
    const onClose = (): void => {
      output.closed();
      this.activeSockets.delete(socket);
      close(CLOSE.authorityChanged, 'closed');
    };
    const onError = (): void => close(CLOSE.authorityChanged, 'error');
    socket.on('message', onMessage);
    socket.once('close', onClose);
    socket.once('error', onError);
    log.info('Companion UI direct socket admitted', {
      companionId, principalId, device: session.device.id,
    });
  }
}
