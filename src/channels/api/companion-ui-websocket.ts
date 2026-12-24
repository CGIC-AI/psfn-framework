import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { TLSSocket } from 'node:tls';
import type { Duplex } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type {
  SatelliteCapability,
  SatelliteClientCertIdentity,
  SatelliteRegistryConfig,
  SatelliteTelemetryScope,
} from '../../shared/contracts/satellite-registry.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import { isRfc4122Uuid } from '../../shared/utils/types.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import type { GatewayHubDeviceIngressService } from '../../boundary/fleet-auth/hub-device-ingress.js';
import type {
  BrowserSessionAttachmentSnapshot,
  CompanionUiAttachmentSnapshot,
} from '../../shared/contracts/browser-session-attachment.js';
import type {
  CompanionUiHubOrigin,
  CompanionUiSocketFrame,
  GatewayCompanionUiActionBroker,
} from '../../boundary/gateway/companion-ui-action-broker.js';
import type { CompanionUiAudioIngressPort } from '../../boundary/gateway/companion-ui-audio-ingress.js';
import type { GatewayCompanionUiSpeech } from '../../boundary/gateway/companion-ui-speech.js';
import { FleetAuthorizationDeniedError } from '../../boundary/gateway/fleet-authorization-context.js';
import {
  companionUiDeviceFreeCeiling,
  companionUiPromptContent,
  parseCompanionUiActionFrame,
  parseCompanionUiSessionConfigureFrame,
  type CompanionUiSessionConfigureFrame,
  type CompanionUiPhysicalCapabilityCeiling,
} from '../../boundary/fleet-auth/companion-ui-action.js';
import {
  COMPANION_APPROVALS_V2_CAPABILITY,
  COMPANION_EMBODIMENT_CAPABILITY,
  COMPANION_UI_REPLY_DELTAS_CAPABILITY,
  COMPANION_UI_SPEECH_CAPABILITY,
  COMPANION_UI_THREAD_HISTORY_CAPABILITY,
  companionEventKindsForScopes,
  type CompanionApprovalRequestedPayload,
  type CompanionApprovalResolvedPayload,
  type CompanionEventEnvelope,
  type CompanionEventKind,
} from '../../shared/contracts/companion-relay.js';
import type { CompanionEventRelay } from '../backplane/companion-relay/relay.js';
import {
  getBearerToken,
  hasCookieValue,
  isExpectedApiToken,
  principalFromApiKeyToken,
  principalFromSatelliteApiKeyToken,
  type UnscopedApiAuthPrincipal,
} from '../backplane/http/auth.js';
import { isLoopbackHost } from '../../shared/net/hosts.js';
import {
  deriveClientCertIdentity,
  stripClientCertHeaders,
} from '../backplane/http/client-cert.js';
import { resolveSatelliteClaim, SATELLITE_CLAIM_HEADERS } from '../backplane/satellite-registry.js';
import {
  extractCanonicalHubDeviceAssertion,
  resolveAuthenticatedHubDeviceConnection,
} from './server/hub-device-ingress.js';
import { readExclusiveFleetSessionCookie, resolveFleetSessionCookie } from './server/fleet-auth-cookie.js';
import { REQUEST_CAPABILITY_ASSERTION_HEADERS } from '../../boundary/fleet-auth/request-capability-transport.js';
import { CompanionUiAudioSocketSession } from './companion-ui-audio-socket.js';
import { CompanionUiInteractions } from './companion-ui-interactions.js';
import {
  classifyCompanionUiActionFailure,
  companionUiActionFailureFrame,
  CompanionUiSocketDeniedError,
} from './companion-ui-action-failure.js';
import type { CompanionUiAudioOutputRelay } from '../backplane/companion-ui-audio-output-relay.js';
import type { CompanionUiAudioOutputBinding } from '../../shared/contracts/companion-ui-audio-output.js';
import {
  CompanionUiSessionAuthority,
  parseCompanionUiSessionRenewal,
} from './companion-ui-session-renewal.js';
import { proxyCompanionUiBrowserUpgrade } from './companion-ui-hub-proxy.js';
import {
  BoundedWebSocketOutput,
  WEBSOCKET_OUTPUT_LIMITS,
} from '../../shared/net/bounded-websocket-output.js';
import { CompanionUiReplyDeltaStream } from './companion-ui-reply-deltas.js';

const log = createComponentLogger('CompanionUiWebSocket');
const PATH_PATTERN = /^\/companion-ui\/companions\/([0-9a-f-]+)\/ws$/u;
const CLOSE = Object.freeze({ denied: 4403, authorityChanged: 4401, shutdown: 1012 });
const RUNTIME_LIMITS = Object.freeze({
  maxPayloadBytes: 1_048_576,
  maxRequestIdsPerSocket: 4_096,
  authorityPollMs: 5_000,
  maxPendingAudioFrames: 32,
});
/** What `session.ready` names as the device where no Hub device stands behind the socket. */
const OPERATOR_KEY_DEVICE = Object.freeze({ id: 'operator-key', label: 'Operator key' });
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
 * ADMIN_TOKEN / API_KEY bearer carries no Hub device attachment and no fleet
 * authorization context; the gateway dispatches its frames with the key
 * principal exactly as the REST API would.
 */
interface CompanionUiOperatorActionBroker {
  execute(input: CompanionUiSocketFrame & Readonly<{ principal: UnscopedApiAuthPrincipal }>): Promise<unknown>;
}

export interface CompanionUiWebSocketConfig {
  readonly browserHubOrigin?: string;
  readonly browserHubTimeoutMs?: number;
  /**
   * Exact origin the socket is pinned to. HTTPS, or plain HTTP on a loopback
   * host only (the same transport policy the key-authenticated REST API has).
   */
  readonly canonicalOrigin: string;
  /**
   * Hub path: a Satellite Hub backchannel (satellite key + Hub device
   * assertion) relaying a browser that carries a fleet SSO session cookie, or
   * an explicit guest. Composed whenever a Hub device verifier exists.
   */
  readonly satelliteApiKeys?: readonly string[];
  readonly satelliteRegistry?: SatelliteRegistryConfig;
  readonly trustedProxyClientCertToken?: string;
  readonly hubDeviceIngress?: GatewayHubDeviceIngressService;
  /**
   * SSO composition. It alone admits a signed-in person's own browser, straight
   * from its session cookie; a Hub relaying such a cookie needs it too.
   */
  readonly actionBroker?: GatewayCompanionUiActionBroker;
  /**
   * Key path (psfn-framework-7oh9y): ADMIN_TOKEN / API_KEY bearers admitted
   * directly on the upgrade, with no Hub, device assertion, or SSO session.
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
  /** Reads replies aloud to a session without a Hub, for each companion that has a voice. */
  readonly speech?: GatewayCompanionUiSpeech;
  readonly eventRelay: CompanionEventRelay;
  readonly audioOutputRelay?: CompanionUiAudioOutputRelay;
  readonly guestMode?: 'disabled' | 'explicit';
  readonly guestActionBroker?: Readonly<{
    execute(input: CompanionUiSocketFrame & CompanionUiHubOrigin): Promise<unknown>;
  }>;
  readonly authorityPollMs?: number;
  readonly maxPendingAudioFrames?: number;
  readonly createWebSocketServer?: () => WebSocketServer;
}

/**
 * A session with no Satellite Hub behind it: an operator key, or a signed-in
 * person's own browser.
 */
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

interface UpgradeAuthority {
  readonly companionId: CompanionId;
  readonly sessionToken?: string;
  readonly assertion: string;
  readonly clientCert?: SatelliteClientCertIdentity;
  readonly principal: ReturnType<typeof principalFromSatelliteApiKeyToken>;
  readonly connection: ReturnType<typeof resolveAuthenticatedHubDeviceConnection>;
  readonly physicalCeiling: Readonly<{
    capabilities: readonly SatelliteCapability[];
    telemetryScopes: readonly SatelliteTelemetryScope[];
  }>;
  readonly deviceTransport: Readonly<{
    principal: ReturnType<typeof principalFromSatelliteApiKeyToken>;
    headers: Readonly<Record<string, string>>;
    clientCert?: SatelliteClientCertIdentity;
  }>;
  readonly presentation: Readonly<{
    device: Readonly<{ id: string; label: string }>;
    place?: Readonly<{ id: string; label: string }>;
  }>;
  readonly audioOutputBinding: CompanionUiAudioOutputBinding;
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

/** A direct session speaks for itself; nothing on it may claim to speak for a Hub. */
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
  if (raw instanceof Buffer) return new Uint8Array(raw);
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
}

/**
 * Report one failed action frame. A denial or internal failure closes the
 * socket; a cancelled turn is the expected terminal of an interrupt, so the
 * socket stays open for the next request (psfn-framework-mg891).
 */
function reportActionFailure(
  target: Readonly<{
    output: BoundedWebSocketOutput;
    companionId: CompanionId;
    close: (code: number, reason: string) => void;
  }>,
  error: unknown,
  failure: ActionFailureContext,
): void {
  const code = classifyCompanionUiActionFailure(error, failure.dispatching);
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
  target.close(CLOSE.denied, code === 'denied' ? 'action denied' : 'action failed');
}

/**
 * Echo of the negotiated wire capabilities in `session.ready`. Thread history
 * is granted only where the session's source channel is durable across
 * reconnects: the operator key's channel and a signed-in person's own thread.
 * A Hub attachment channel is per connection (and a guest has no thread), so an
 * empty read there would erase the browser's in-session memory instead of
 * restoring it.
 */
function readyEventCapabilities(input: Readonly<{
  approvals: boolean;
  replyDeltas: boolean;
  threadHistory: boolean;
  durableThread: boolean;
  embodiment: boolean;
  speech: boolean;
}>): readonly string[] {
  return [
    ...(input.approvals ? [COMPANION_APPROVALS_V2_CAPABILITY] : []),
    ...(input.replyDeltas ? [COMPANION_UI_REPLY_DELTAS_CAPABILITY] : []),
    ...(input.threadHistory && input.durableThread ? [COMPANION_UI_THREAD_HISTORY_CAPABILITY] : []),
    ...(input.embodiment ? [COMPANION_EMBODIMENT_CAPABILITY] : []),
    ...(input.speech ? [COMPANION_UI_SPEECH_CAPABILITY] : []),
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
  private readonly expectedOrigin: string;
  private readonly expectedHost: string;
  private readonly authorityPollMs: number;
  private readonly maxPendingAudioFrames: number;
  private readonly webSocketServer: WebSocketServer;
  private readonly activeSockets = new Map<WebSocket, BoundedWebSocketOutput>();
  private readonly pendingSockets = new Set<Duplex>();
  // Raw Hub-proxied browser upgrades hold a public and an upstream socket
  // each; they share the adapter's connection budget and stop() teardown.
  private readonly proxiedSockets = new Set<Duplex>();
  private pendingUpgrades = 0;
  private stopped = false;

  private readonly hubPath: boolean;
  private readonly keyPath: boolean;

  constructor(private readonly config: CompanionUiWebSocketConfig) {
    const origin = new URL(config.canonicalOrigin);
    const loopbackHttp = origin.protocol === 'http:' && isLoopbackHost(origin.hostname);
    if ((origin.protocol !== 'https:' && !loopbackHttp) || origin.origin !== config.canonicalOrigin) {
      throw new Error('Companion UI canonical origin must be an exact HTTPS origin (or HTTP on loopback)');
    }
    this.hubPath = (config.satelliteApiKeys?.length ?? 0) > 0
      && config.satelliteRegistry?.enabled === true
      && config.hubDeviceIngress !== undefined;
    this.keyPath = (config.operatorKeys?.length ?? 0) > 0
      && config.operatorActionBroker !== undefined;
    if (!this.hubPath && !this.keyPath && !config.actionBroker) {
      throw new Error(
        'Companion UI requires fleet sign-in, authenticated Satellite Hub registry authority or an operator key',
      );
    }
    if (this.hubPath && (config.satelliteApiKeys ?? []).some(
      key => (config.operatorKeys ?? []).some(operatorKey => isExpectedApiToken(key, operatorKey)),
    )) {
      throw new Error('Companion UI operator keys must be distinct from satellite keys');
    }
    if (Boolean(config.audioIngress) !== Boolean(config.screenAudioTranscript)) {
      throw new Error('Companion UI audio ingress requires screening');
    }
    this.expectedOrigin = origin.origin;
    if (config.browserHubOrigin) {
      const hubOrigin = new URL(config.browserHubOrigin);
      if (!['http:', 'https:'].includes(hubOrigin.protocol)
        || hubOrigin.origin !== config.browserHubOrigin
        || hubOrigin.username || hubOrigin.password || hubOrigin.origin === origin.origin
        || !Number.isSafeInteger(config.browserHubTimeoutMs) || Number(config.browserHubTimeoutMs) < 1) {
        throw new Error('Companion UI Hub origin must be an exact separate internal origin');
      }
    }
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
    this.webSocketServer = config.createWebSocketServer?.()
      ?? new WebSocketServer({
        noServer: true,
        maxPayload: RUNTIME_LIMITS.maxPayloadBytes,
        perMessageDeflate: false,
        autoPong: false,
      });
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const rawTarget = request.url ?? '';
    const path = rawTarget.split('?', 1)[0] ?? '';
    if (!path.startsWith('/companion-ui/')) return false;
    const match = PATH_PATTERN.exec(path);
    if (!match || rawTarget !== path || !isRfc4122Uuid(match[1])) {
      rejectUpgrade(socket, 404);
      return true;
    }
    if (this.adminTokenFromCookie(request) !== undefined) {
      void this.admitUpgrade(request, socket, head, match[1] as CompanionId);
    } else if (this.hubPath && this.config.browserHubOrigin && rawHeaderCount(request, 'authorization') === 0) {
      if (this.stopped || this.connectionCount() >= WEBSOCKET_OUTPUT_LIMITS.maxConnections) {
        rejectUpgrade(socket, 503);
        return true;
      }
      this.proxiedSockets.add(socket);
      socket.once('close', () => this.proxiedSockets.delete(socket));
      proxyCompanionUiBrowserUpgrade({ request, socket, head,
        hubOrigin: this.config.browserHubOrigin, canonicalOrigin: this.expectedOrigin,
        timeoutMs: this.config.browserHubTimeoutMs!, allowGuest: this.config.guestMode === 'explicit' });
    } else {
      void this.admitUpgrade(request, socket, head, match[1] as CompanionId);
    }
    return true;
  }

  rejectUnknownUpgrade(socket: Duplex): void {
    rejectUpgrade(socket, 404);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const socket of this.pendingSockets) socket.destroy();
    for (const socket of this.proxiedSockets) socket.destroy();
    for (const output of this.activeSockets.values()) output.close(CLOSE.shutdown, 'server shutdown');
    await new Promise<void>((resolve, reject) => {
      this.webSocketServer.close(error => {
        if (error && error.message !== 'The server is not running') reject(error);
        else resolve();
      });
    });
  }

  private connectionCount(): number {
    return this.activeSockets.size + this.pendingUpgrades + this.proxiedSockets.size;
  }

  private async admitUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    companionId: CompanionId,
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
        || this.activeSockets.size + this.proxiedSockets.size >= WEBSOCKET_OUTPUT_LIMITS.maxConnections) {
        webSocket.terminate();
        return false;
      }
      return true;
    };
    socket.once('close', releasePending);
    let authority: UpgradeAuthority;
    let resolvingPerson = false;
    try {
      const cookieKey = this.adminTokenFromCookie(request);
      const sessionToken = cookieKey === undefined ? this.browserSessionToken(request) : undefined;
      const fromCookie = cookieKey !== undefined || sessionToken !== undefined;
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
        this.webSocketServer.handleUpgrade(request, socket, head, webSocket => {
          if (promote(webSocket)) this.attachDirectSocket(webSocket, session);
        });
        return;
      }
      if (!this.hubPath) throw new Error('authenticated Hub backchannel required');
      authority = this.resolveUpgradeAuthority(request, companionId);
      const admission = await this.config.hubDeviceIngress!.admit({
        assertion: authority.assertion,
        connection: authority.connection,
        human: authority.sessionToken
          ? { kind: 'fleet_browser_session', sessionToken: authority.sessionToken }
          : { kind: 'guest' },
      });
      if (authority.sessionToken && admission.attachment.actor.kind !== 'human') {
        throw new Error('current human attachment required');
      }
      if (!authority.sessionToken && admission.attachment.actor.kind !== 'guest') {
        throw new Error('guest attachment required');
      }
      this.webSocketServer.handleUpgrade(request, socket, head, webSocket => {
        if (!promote(webSocket)) return;
        this.attachSocket(webSocket, authority, admission.attachment);
      });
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

  /** Ceiling of a session without a Hub device. */
  private directCeiling(companionId: CompanionId): CompanionUiPhysicalCapabilityCeiling {
    return companionUiDeviceFreeCeiling({
      hears: this.config.audioIngress !== undefined,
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

  /**
   * The fleet session of a browser that came here by itself, or undefined. With
   * a bearer beside it the cookie is some Hub's business, never this path's.
   */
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

  private resolveUpgradeAuthority(request: IncomingMessage, companionId: CompanionId): UpgradeAuthority {
    const sessionToken = readExclusiveFleetSessionCookie(request);
    const cookieCount = rawHeaderCount(request, 'cookie');
    if (sessionToken ? cookieCount !== 1 : cookieCount !== 0) throw new Error('invalid fleet session cookie');
    if (!sessionToken && this.config.guestMode !== 'explicit') throw new Error('fleet session required');
    if (sessionToken && !this.config.actionBroker) throw new Error('fleet SSO is not composed');
    const bearer = getBearerToken(request);
    const satelliteKey = this.config.satelliteApiKeys!.find(key => isExpectedApiToken(bearer, key));
    if (!satelliteKey) throw new Error('authenticated Hub backchannel required');
    const principal = principalFromSatelliteApiKeyToken(satelliteKey);
    const clientCert = deriveClientCertIdentity(request, {
      ...(this.config.trustedProxyClientCertToken
        ? { trustedProxyToken: this.config.trustedProxyClientCertToken }
        : {}),
    });
    if (!(request.socket instanceof TLSSocket) && clientCert?.source !== 'trusted_proxy') {
      throw new Error('WSS transport required');
    }
    const satellite = resolveSatelliteClaim({
      headers: request.headers,
      principal,
      registry: this.config.satelliteRegistry!,
      ...(clientCert ? { clientCert } : {}),
    });
    if (!satellite.ok) throw new Error('Hub claim denied');
    const assertion = extractCanonicalHubDeviceAssertion(request);
    const connection = resolveAuthenticatedHubDeviceConnection({
      req: request,
      principal,
      registry: this.config.satelliteRegistry!,
      companionId,
      ...(clientCert ? { clientCert } : {}),
    });
    delete request.headers.authorization;
    delete request.headers.cookie;
    stripClientCertHeaders(request.headers);
    const deviceHeaders = Object.freeze({
      [SATELLITE_CLAIM_HEADERS.claimType]: satellite.value.satellite.claimType,
      [SATELLITE_CLAIM_HEADERS.satelliteId]: satellite.value.satellite.satelliteId,
      [SATELLITE_CLAIM_HEADERS.endpointId]: satellite.value.satellite.endpointId,
      [SATELLITE_CLAIM_HEADERS.sessionId]: satellite.value.satellite.sessionId,
      [SATELLITE_CLAIM_HEADERS.capabilities]: satellite.value.satellite.capabilities.effective.join(','),
      [SATELLITE_CLAIM_HEADERS.telemetryScopes]: satellite.value.satellite.telemetryScopes.join(','),
    });
    return Object.freeze({
      companionId,
      ...(sessionToken ? { sessionToken } : {}),
      assertion,
      principal,
      connection,
      physicalCeiling: Object.freeze({
        capabilities: Object.freeze([...satellite.value.satellite.capabilities.effective]),
        telemetryScopes: Object.freeze([...satellite.value.satellite.telemetryScopes]),
      }),
      deviceTransport: Object.freeze({
        principal,
        headers: deviceHeaders,
        ...(clientCert ? { clientCert } : {}),
      }),
      presentation: Object.freeze({
        device: Object.freeze({
          id: connection.deviceId,
          label: satellite.value.satellite.endpointDisplayName,
        }),
        ...(connection.placeId ? {
          place: Object.freeze({
            id: connection.placeId,
            label: satellite.value.satellite.staticLocationLabel ?? connection.placeId,
          }),
        } : {}),
      }),
      audioOutputBinding: Object.freeze({
        companionId,
        principalId: principal.id,
        satelliteId: satellite.value.satellite.satelliteId,
        endpointId: satellite.value.satellite.endpointId,
        claimType: satellite.value.satellite.claimType,
        sessionId: satellite.value.satellite.sessionId,
      }),
      ...(clientCert ? { clientCert } : {}),
    });
  }

  private attachSocket(
    socket: WebSocket,
    authority: UpgradeAuthority,
    initialAttachment: Awaited<ReturnType<GatewayHubDeviceIngressService['admit']>>['attachment'],
  ): void {
    let closed = false;
    let configured = false;
    let replyDeltas = false;
    let readyCapabilities: readonly string[] = [];
    let audioSocket: CompanionUiAudioSocketSession | null = null;
    let unsubscribeEvents: (() => void) | null = null;
    let unsubscribeAudioOutput: (() => void) | null = null;
    let eventDelivery = Promise.resolve();
    let audioOutputDelivery = Promise.resolve();
    let pendingAudioOutputFrames = 0;
    const seenRequestIds = new Set<string>();
    const interactions = new CompanionUiInteractions();
    const audioCapable = Boolean(
      this.config.audioIngress
      && this.config.screenAudioTranscript
      && authority.physicalCeiling.capabilities.includes('audio_input')
      && authority.physicalCeiling.capabilities.includes('speech_to_text'),
    );
    const advertisedCapabilities = audioCapable
      ? authority.physicalCeiling.capabilities
      : authority.physicalCeiling.capabilities.filter(
        capability => capability !== 'audio_input' && capability !== 'speech_to_text',
      );
    const audioOutputCapable = Boolean(
      this.config.audioOutputRelay
      && authority.physicalCeiling.capabilities.includes('audio_output'),
    );
    const effectiveAdvertisedCapabilities = audioOutputCapable
      ? advertisedCapabilities
      : advertisedCapabilities.filter(capability => capability !== 'audio_output');
    let output!: BoundedWebSocketOutput;
    const close = (code: number, reason: string): void => {
      if (closed) return;
      closed = true;
      clearInterval(watch);
      unsubscribeEvents?.();
      unsubscribeEvents = null;
      unsubscribeAudioOutput?.();
      unsubscribeAudioOutput = null;
      audioSocket?.close(reason);
      audioSocket = null;
      output.close(code, reason);
    };
    output = new BoundedWebSocketOutput(socket, WEBSOCKET_OUTPUT_LIMITS, reason => {
      close(CLOSE.denied, reason);
    });
    this.activeSockets.set(socket, output);
    socket.on('ping', data => output.pong(data));
    const sessionAuthority = new CompanionUiSessionAuthority(
      authority.assertion, initialAttachment,
      async assertion => (await this.config.hubDeviceIngress!.admit({
        assertion,
        connection: authority.connection,
        human: authority.sessionToken
          ? { kind: 'fleet_browser_session', sessionToken: authority.sessionToken }
          : { kind: 'guest' },
      })).attachment,
      () => closed,
    );
    const refreshAuthority = () => sessionAuthority.refresh();
    const reserveRequestId = (requestId: string): void => {
      if (seenRequestIds.has(requestId)
        || seenRequestIds.size >= RUNTIME_LIMITS.maxRequestIdsPerSocket) {
        throw new CompanionUiSocketDeniedError('duplicate or exhausted request identifier');
      }
      seenRequestIds.add(requestId);
    };
    const dispatchAction = async (
      body: Uint8Array,
      signal?: AbortSignal,
      onReplyDelta?: (text: string) => void,
    ): Promise<unknown> => {
      await refreshAuthority();
      const common: CompanionUiSocketFrame & CompanionUiHubOrigin = {
        rawBody: body,
        companionId: authority.companionId,
        attachment: sessionAuthority.attachment,
        physicalCeiling: authority.physicalCeiling,
        deviceTransport: authority.deviceTransport as CompanionUiHubOrigin['deviceTransport'],
        interrupt: interactionId => interactions.interrupt(interactionId),
        ...(signal ? { signal } : {}),
        ...(onReplyDelta ? { onReplyDelta } : {}),
      };
      const result = authority.sessionToken
        ? await this.config.actionBroker!.execute({ ...common, sessionToken: authority.sessionToken })
        : await this.config.guestActionBroker?.execute(common);
      if (!authority.sessionToken && !this.config.guestActionBroker) {
        throw new CompanionUiSocketDeniedError('guest actions disabled');
      }
      return result;
    };
    if (this.config.audioIngress && this.config.screenAudioTranscript) {
      audioSocket = new CompanionUiAudioSocketSession({
        enabled: audioCapable,
        companionId: authority.companionId,
        ingress: this.config.audioIngress,
        maxPendingFrames: this.maxPendingAudioFrames,
        send: value => sendJson(output, value),
        refreshAuthority,
        attachment: () => sessionAuthority.attachment,
        reserveRequestId,
        dispatchAction,
        screenTranscript: this.config.screenAudioTranscript,
        interactions,
        terminateSocket: reason => close(CLOSE.denied, reason),
      });
    }
    const watch = setInterval(() => {
      void refreshAuthority().catch(() => close(CLOSE.authorityChanged, 'authority changed'));
    }, this.authorityPollMs);
    watch.unref();
    socket.on('message', (raw, isBinary) => {
      if (isBinary) {
        if (!configured || !audioSocket) {
          close(CLOSE.denied, 'audio stream not ready');
          return;
        }
        try {
          audioSocket.handleBinary(rawDataBytes(raw));
        } catch {
          close(CLOSE.denied, 'invalid audio frame');
        }
        return;
      }
      const body = rawDataBytes(raw);
      const failure: ActionFailureContext = { requestId: '', dispatching: false };
      void (async () => {
        if (!configured) {
          const negotiated = parseCompanionUiSessionConfigureFrame(body);
          if (!negotiated) throw new CompanionUiSocketDeniedError('session not configured');
          replyDeltas = negotiated.replyDeltas;
          configured = true;
          const eventCapabilities = authority.sessionToken
            && authority.physicalCeiling.telemetryScopes.includes('approvals')
            ? [COMPANION_APPROVALS_V2_CAPABILITY] as const
            : [];
          const allowedKinds = authority.sessionToken
            ? companionEventKindsForScopes(authority.physicalCeiling.telemetryScopes, negotiated)
            : [];
          if (authority.sessionToken) {
            unsubscribeEvents = this.config.eventRelay.subscribe({
              companionId: authority.companionId,
              allowedKinds,
              onEvent: (envelope) => {
                eventDelivery = eventDelivery.then(async () => {
                  await refreshAuthority();
                  if (!closed) {
                    sendJson(
                      output,
                      projectCompanionEventFrame(envelope, eventCapabilities),
                    );
                  }
                }).catch(() => {
                  close(CLOSE.authorityChanged, 'authority changed');
                });
              },
            });
          }
          if (audioOutputCapable) {
            unsubscribeAudioOutput = this.config.audioOutputRelay!.subscribe({
              binding: authority.audioOutputBinding,
              onFrame: (frame) => {
                if (closed) return;
                if (pendingAudioOutputFrames >= this.maxPendingAudioFrames) {
                  close(CLOSE.denied, 'audio output backpressure exceeded');
                  return;
                }
                pendingAudioOutputFrames += 1;
                audioOutputDelivery = audioOutputDelivery.then(async () => {
                  await refreshAuthority();
                  if (!closed) {
                    sendJson(output, {
                      schemaVersion: 1,
                      type: 'event',
                      event: frame,
                    });
                  }
                }).catch(() => {
                  close(CLOSE.authorityChanged, 'authority changed');
                }).finally(() => {
                  pendingAudioOutputFrames -= 1;
                });
              },
            });
          }
          readyCapabilities = readyEventCapabilities({
            approvals: eventCapabilities.length > 0,
            replyDeltas,
            threadHistory: negotiated.threadHistory,
            durableThread: false,
            embodiment: allowedKinds.includes('embodiment.action'),
            // A Hub speaks to its own browsers without being asked.
            speech: false,
          });
          sendJson(output, {
            schemaVersion: 1,
            type: 'session.ready',
            device: authority.presentation.device,
            ...(authority.presentation.place ? { place: authority.presentation.place } : {}),
            capabilities: effectiveAdvertisedCapabilities,
            telemetryScopes: authority.physicalCeiling.telemetryScopes,
            eventCapabilities: readyCapabilities,
          });
          return;
        }
        const renewal = parseCompanionUiSessionRenewal(body);
        if (renewal) {
          reserveRequestId(renewal.requestId);
          await sessionAuthority.renew(renewal.assertion);
          sendJson(output, {
            schemaVersion: 1, type: 'hub.session.renewed', requestId: renewal.requestId,
          });
          return;
        }
        if (audioSocket && await audioSocket.tryHandleControl(body)) return;
        const frame = parseCompanionUiActionFrame(body);
        reserveRequestId(frame.requestId);
        failure.requestId = frame.requestId;
        assertResourceNegotiated(frame.resource, readyCapabilities);
        failure.dispatching = true;
        const deltas = CompanionUiReplyDeltaStream.forFrame({
          negotiated: replyDeltas,
          resource: frame.resource,
          requestId: frame.requestId,
          send: value => { if (!closed) sendJson(output, value); },
        });
        failure.deltas = deltas;
        const run = (signal?: AbortSignal) => dispatchAction(body, signal, deltas?.push);
        const result = companionUiPromptContent(frame) === undefined
          ? await run()
          : await interactions.run(frame.requestId, run);
        deltas?.close();
        sendJson(output, {
          schemaVersion: 1,
          type: 'result',
          requestId: frame.requestId,
          ok: true,
          result,
        });
      })().catch((error: unknown) => {
        failure.deltas?.close();
        reportActionFailure({ output, companionId: authority.companionId, close }, error, failure);
      });
    });
    socket.once('close', () => {
      output.closed();
      this.activeSockets.delete(socket);
      close(CLOSE.authorityChanged, 'closed');
    });
    socket.once('error', () => close(CLOSE.authorityChanged, 'error'));
    log.info('Companion UI socket admitted', {
      companionId: authority.companionId,
      deviceId: authority.connection.deviceId,
    });
  }

  /** Runs a direct session: no Hub attachment to refresh and no assertion to renew. */
  private attachDirectSocket(socket: WebSocket, session: DirectSession): void {
    const { attachment, companionId, physicalCeiling, principalId } = session;
    let closed = false;
    let configured = false;
    let replyDeltas = false;
    let readyCapabilities: readonly string[] = [];
    let audioSocket: CompanionUiAudioSocketSession | null = null;
    let unsubscribeEvents: (() => void) | null = null;
    let eventDelivery = Promise.resolve();
    const seenRequestIds = new Set<string>();
    const interactions = new CompanionUiInteractions();
    let output!: BoundedWebSocketOutput;
    const close = (code: number, reason: string): void => {
      if (closed) return;
      closed = true;
      clearInterval(watch);
      unsubscribeEvents?.();
      unsubscribeEvents = null;
      audioSocket?.close(reason);
      audioSocket = null;
      speech?.close();
      output.close(code, reason);
    };
    output = new BoundedWebSocketOutput(socket, WEBSOCKET_OUTPUT_LIMITS, reason => {
      close(CLOSE.denied, reason);
    });
    this.activeSockets.set(socket, output);
    socket.on('ping', data => output.pong(data));
    const reserveRequestId = (requestId: string): void => {
      if (seenRequestIds.has(requestId)
        || seenRequestIds.size >= RUNTIME_LIMITS.maxRequestIdsPerSocket) {
        throw new CompanionUiSocketDeniedError('duplicate or exhausted request identifier');
      }
      seenRequestIds.add(requestId);
    };
    const assertOpen = (): void => {
      if (closed || this.stopped) throw new CompanionUiSocketDeniedError('session closed');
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
    ): Promise<unknown> => {
      assertOpen();
      return await session.execute({
        rawBody: body,
        companionId,
        physicalCeiling,
        interrupt: interactionId => interactions.interrupt(interactionId),
        page: {
          heard: readyCapabilities.includes(COMPANION_UI_SPEECH_CAPABILITY),
          seen: readyCapabilities.includes(COMPANION_EMBODIMENT_CAPABILITY),
        },
        ...(signal ? { signal } : {}),
        ...(onReplyDelta ? { onReplyDelta } : {}),
      });
    };
    const refreshAuthority = async (): Promise<void> => {
      assertOpen();
      await session.refresh?.();
    };
    const speech = physicalCeiling.capabilities.includes('audio_output') ? this.config.speech!.open({
      companionId,
      send: event => new Promise<void>(sent => {
        sendJson(output, { schemaVersion: 1, type: 'event', event }, sent);
      }),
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
        enabled: true,
        companionId,
        ingress: this.config.audioIngress!,
        maxPendingFrames: this.maxPendingAudioFrames,
        send: value => sendJson(output, value),
        refreshAuthority,
        attachment: () => attachment,
        reserveRequestId,
        dispatchAction,
        screenTranscript: this.config.screenAudioTranscript!,
        interactions,
        ...(speech ? { speech } : {}),
        terminateSocket: reason => close(CLOSE.denied, reason),
      });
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
    const eventCapabilities = physicalCeiling.telemetryScopes.includes('approvals')
      ? [COMPANION_APPROVALS_V2_CAPABILITY] as const
      : [];
    /** A page may ask again at any time: it does when it starts or stops drawing her body. */
    const configure = (wanted: CompanionUiSessionConfigureFrame): void => {
      configured = true;
      replyDeltas = wanted.replyDeltas;
      const allowedKinds = companionEventKindsForScopes(physicalCeiling.telemetryScopes, wanted);
      unsubscribeEvents?.();
      unsubscribeEvents = this.config.eventRelay.subscribe({
        companionId,
        allowedKinds,
        // The operator follows everything the companion does; a person only
        // what it does with them.
        ...(attachment ? { channelId: attachment.channel.id } : {}),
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
      });
      readyCapabilities = readyEventCapabilities({
        approvals: eventCapabilities.length > 0,
        replyDeltas,
        threadHistory: wanted.threadHistory,
        durableThread: true,
        embodiment: allowedKinds.includes('embodiment.action'),
        speech: wanted.speech && physicalCeiling.capabilities.includes('audio_output'),
      });
      sendJson(output, {
        schemaVersion: 1,
        type: 'session.ready',
        device: session.device,
        capabilities: physicalCeiling.capabilities,
        telemetryScopes: physicalCeiling.telemetryScopes,
        eventCapabilities: readyCapabilities,
      });
      speech?.setWanted(readyCapabilities.includes(COMPANION_UI_SPEECH_CAPABILITY));
    };
    socket.on('message', (raw, isBinary) => {
      if (isBinary) {
        if (!configured || !audioSocket) {
          close(CLOSE.denied, 'audio stream not ready');
          return;
        }
        try {
          audioSocket.handleBinary(rawDataBytes(raw));
        } catch {
          close(CLOSE.denied, 'invalid audio frame');
        }
        return;
      }
      const body = rawDataBytes(raw);
      const failure: ActionFailureContext = { requestId: '', dispatching: false };
      void (async () => {
        const wanted = parseCompanionUiSessionConfigureFrame(body);
        if (wanted) {
          // Counts towards the frames of a socket; no request can carry this name.
          reserveRequestId(`session.configure ${seenRequestIds.size}`);
          configure(wanted);
          return;
        }
        if (!configured) throw new CompanionUiSocketDeniedError('session not configured');
        if (parseCompanionUiSessionRenewal(body)) throw new CompanionUiSocketDeniedError('direct sessions do not renew');
        if (audioSocket && await audioSocket.tryHandleControl(body)) return;
        const frame = parseCompanionUiActionFrame(body);
        reserveRequestId(frame.requestId);
        failure.requestId = frame.requestId;
        assertResourceNegotiated(frame.resource, readyCapabilities);
        failure.dispatching = true;
        // In the order the frames came: what follows may be the turn that replaces this one.
        if (frame.resource === 'conversation.interrupt') speech?.stop();
        const isTurn = companionUiPromptContent(frame) !== undefined;
        const answerAloud = isTurn ? speech?.beginTurn() : undefined;
        const deltas = CompanionUiReplyDeltaStream.forFrame({
          negotiated: replyDeltas,
          resource: frame.resource,
          requestId: frame.requestId,
          send: value => { if (!closed) sendJson(output, value); },
        });
        failure.deltas = deltas;
        const run = (signal?: AbortSignal) => dispatchAction(body, signal, deltas?.push);
        const result = isTurn ? await interactions.run(frame.requestId, run) : await run();
        deltas?.close();
        sendJson(output, {
          schemaVersion: 1,
          type: 'result',
          requestId: frame.requestId,
          ok: true,
          result,
        });
        // A shard answers in writing only.
        if (frame.resource !== 'shards.interact') answerAloud?.(result);
      })().catch((error: unknown) => {
        failure.deltas?.close();
        reportActionFailure({ output, companionId, close }, error, failure);
      });
    });
    socket.once('close', () => {
      output.closed();
      this.activeSockets.delete(socket);
      close(CLOSE.authorityChanged, 'closed');
    });
    socket.once('error', () => close(CLOSE.authorityChanged, 'error'));
    log.info('Companion UI direct socket admitted', {
      companionId, principalId, device: session.device.id,
    });
  }
}
