import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import WebSocket from 'ws';
import {
  createGatewayRequestCapabilitySigner,
  createRequestCapabilityVerifier,
} from '../../../boundary/fleet-auth/request-capability.js';
import { GuestOnlyHubDeviceAttachmentStore } from '../../../boundary/fleet-auth/hub-device-guest-attachments.js';
import { fleetAuthRoleAllowsAction } from '../../../boundary/fleet-auth/role-action-policy.js';
import { GatewayFleetAuthChildAssertionBroker } from '../../../boundary/gateway/fleet-auth-child-assertions.js';
import {
  createImmutableFleetAuthorizationContext,
  FleetAuthorizationDeniedError,
  type FleetAuthorizationContext,
  type FleetAuthorizationDenialReason,
  type FleetAuthorizationRequest,
} from '../../../boundary/gateway/fleet-authorization-context.js';
import { agentMethodParamDecoders } from '../../../boundary/gateway/methods/params/agent.js';
import { AgentApiBackend } from '../../../channels/api/agent-backend.js';
import { HUB_DEVICE_ASSERTION_HEADER } from '../../../channels/api/server/hub-device-ingress.js';
import { loadRuntimeChannelsConfig } from '../../../channels/backplane/config.js';
import { deriveApiKeyPrincipalId } from '../../../channels/backplane/http/auth.js';
import { CLIENT_CERT_HEADER_NAMES, TRUSTED_PROXY_TOKEN_HEADER } from '../../../channels/backplane/http/client-cert.js';
import { CompanionEventRelay } from '../../../channels/backplane/companion-relay/relay.js';
import { parseSatelliteRegistryConfig, SATELLITE_CLAIM_HEADERS } from '../../../channels/backplane/satellite-registry.js';
import { SessionManager } from '../../../core/session/manager.js';
import { createTurnId } from '../../../core/turns/id.js';
import type { MessageHandlerOptions } from '../../../shared/contracts/channel-prompt-port.js';
import type { CompanionView } from '../../../shared/contracts/companion-sight.js';
import type { SubstrateMessage, TurnRecord } from '../../../shared/contracts/runtime.js';
import type { ShardDirectoryPort } from '../../../shared/contracts/shard-directory.js';
import { EventBus } from '../../../shared/event-bus.js';
import { createCompanionId, type CompanionId } from '../../../shared/routing/companion-id.js';
import { markBrokenOff } from '../../../shared/utils/broken-off.js';
import type { FleetAuthAction, FleetAuthConfig, FleetAuthRole } from '../../../system/config/fleet-auth-config.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import type { EditableSettings } from '../../../system/settings.js';
import { openSessionStore } from '../../../test-support/in-memory-turn-record-rows.js';
import { testShadowIntakeScreening } from '../../../test-support/intake-screening.js';
import { startOptionalGatewayApiServer } from '../api-surface.js';
import { createGatewayCompanionConfigResolver } from '../companion-config-resolver.js';
import { createGatewayFleetIcpPosture } from '../fleet-portal-composition.js';

/**
 * The gateway API surface exactly as production composes it, on a real port, in
 * front of one real agent backend per companion. Only the edges are fakes: the
 * fleet authority rows (mutable, so a test can revoke or change them), the
 * signature over a Hub's device assertion, and the model turn.
 */

export const SURFACE_ORIGIN = 'https://fleet.example.test';
export const SURFACE_ADMIN_TOKEN = 'synthetic-admin-token-for-surface-tests';
export const COMPANION_ONE = createCompanionId('11111111-1111-4111-8111-111111111111');
export const COMPANION_TWO = createCompanionId('22222222-2222-4222-8222-222222222222');

const SATELLITE_KEY = 'synthetic-satellite-key-for-surface-tests';
const PROXY_TOKEN = 'synthetic-trusted-proxy-token-for-surface-tests';
const CERT_DIGEST = 'a'.repeat(64);
const PLACE_ID = 'office';

export interface SurfacePerson {
  readonly principalId: string;
  readonly subjectId: string;
  readonly contactId: string;
}

export const PERSON_ONE: SurfacePerson = {
  principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  subjectId: '100000000000000001',
  contactId: 'contact-person-one',
};
export const PERSON_TWO: SurfacePerson = {
  principalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  subjectId: '100000000000000002',
  contactId: 'contact-person-two',
};

type DisabledActionsByRole = FleetAuthConfig['rolePolicy']['disabledActionsByRole'];

/** The rows `resolveAuthorizationContext` reads, held in memory so a test can change them. */
class SurfaceFleetAuthority {
  private readonly sessions = new Map<string, {
    person: SurfacePerson;
    recordId: string;
    ended?: FleetAuthorizationDenialReason;
  }>();
  private readonly grants = new Map<string, {
    role: FleetAuthRole;
    grantId: string;
    bindingId: string;
    grantVersion: number;
  }>();
  private globalAuthEpoch = 1;
  private lookups: 'answered' | 'failing' | 'unanswered' = 'answered';
  readonly resolved: FleetAuthorizationRequest[] = [];

  constructor(private readonly disabledActionsByRole: DisabledActionsByRole) {}

  grant(person: SurfacePerson, companionId: string, role: FleetAuthRole, ids: {
    grantId?: string;
    bindingId?: string;
  } = {}): void {
    const key = `${person.principalId}:${companionId}`;
    const previous = this.grants.get(key);
    this.grants.set(key, {
      role,
      grantId: ids.grantId ?? previous?.grantId ?? randomUUID(),
      bindingId: ids.bindingId ?? previous?.bindingId ?? randomUUID(),
      grantVersion: (previous?.grantVersion ?? 0) + 1,
    });
  }

  removeCompanion(person: SurfacePerson, companionId: string): void {
    this.grants.delete(`${person.principalId}:${companionId}`);
  }

  signIn(person: SurfacePerson): string {
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(token, { person, recordId: randomUUID() });
    return token;
  }

  signOut(token: string): void {
    this.sessions.get(token)!.ended = 'session_revoked';
  }

  expire(token: string): void {
    this.sessions.get(token)!.ended = 'session_expired';
  }

  advanceGlobalEpoch(): void {
    this.globalAuthEpoch += 1;
  }

  /** Every lookup fails, as when the store's database is unreachable. */
  breakDown(): void {
    this.lookups = 'failing';
  }

  /** No lookup asked from now on ever returns, as when the store's connections are stuck. */
  hang(): void {
    this.lookups = 'unanswered';
  }

  recover(): void {
    this.lookups = 'answered';
  }

  /** The companions a session may read; like the store, it refuses only a session that is not good at all. */
  async resolvePortal(sessionToken: string, companionIds: readonly CompanionId[]) {
    const session = this.sessions.get(sessionToken);
    if (!session || session.ended) throw new FleetAuthorizationDeniedError(session?.ended ?? 'session_absent');
    const readable = await Promise.all(companionIds.map(companionId => (
      this.resolveAuthorizationContext({ sessionToken, companionId, audience: 'fleet', action: 'companion.read' })
        .then(() => [{ companionId, gardenLinkEligible: true }], (error: unknown) => {
          if (error instanceof FleetAuthorizationDeniedError) return [];
          throw error;
        }))));
    return { companions: readable.flat() };
  }

  async resolveAuthorizationContext(input: unknown): Promise<FleetAuthorizationContext> {
    const request = input as FleetAuthorizationRequest;
    this.resolved.push(request);
    if (this.lookups === 'failing') throw new Error('synthetic authority store outage');
    if (this.lookups === 'unanswered') await new Promise(() => undefined);
    const session = this.sessions.get(request.sessionToken);
    if (!session) throw new FleetAuthorizationDeniedError('session_absent');
    if (session.ended) throw new FleetAuthorizationDeniedError(session.ended);
    const grant = this.grants.get(`${session.person.principalId}:${request.companionId}`);
    if (!grant) throw new FleetAuthorizationDeniedError('role_absent');
    if (!fleetAuthRoleAllowsAction(grant.role, request.action)
      || this.disabledActionsByRole[grant.role].includes(request.action)) {
      throw new FleetAuthorizationDeniedError('role_action_denied');
    }
    return createImmutableFleetAuthorizationContext({
      request,
      facts: {
        principalId: session.person.principalId,
        providerSubjectId: session.person.subjectId,
        companionId: request.companionId,
        contact: { bindingId: grant.bindingId, contactId: session.person.contactId, bindingVersion: 1 },
        operator: { grantId: grant.grantId, role: grant.role, grantVersion: grant.grantVersion },
        session: {
          recordId: session.recordId,
          audience: 'fleet',
          assurance: 'oauth',
          provider: 'discord',
          providerSubjectId: session.person.subjectId,
          authnVersion: 1,
          authzVersion: 1,
          bindingVersion: 1,
          grantVersion: 1,
          policyVersion: 1,
        },
        authority: { authorityGeneration: 1, globalAuthEpoch: this.globalAuthEpoch },
      },
      authorizationEventId: request.confirmsEventId ?? randomUUID(),
      resolvedAt: new Date(),
    });
  }
}

export interface SurfaceModelTurn {
  readonly message: SubstrateMessage;
  /** Aborted when the agent was told to stop this turn. */
  readonly signal: AbortSignal;
  readonly stream: (text: string) => Promise<void>;
}

/** One companion's agent process: the real API backend and session store around a scripted model. */
export class SurfaceAgent {
  readonly eventBus = new EventBus();
  readonly turns: SubstrateMessage[] = [];
  /** The pictures that came with a message, by its id. */
  readonly shown = new Map<string, readonly CompanionView[]>();
  readonly sessions: SessionManager;
  readonly backend: AgentApiBackend;
  /** The scripted model; a test replaces it to stream, wait or fail. */
  respond: (turn: SurfaceModelTurn) => Promise<string> = async ({ message }) => `Reply to: ${message.content}`;
  /** What the agent does before it asks the model, when there is no model run to abort; a test replaces it to wait. */
  prepare: (message: SubstrateMessage) => Promise<void> = async () => undefined;
  /** Runs between the reply and its durable record; a test replaces it to hold the record back. */
  beforeRecord: () => Promise<void> = async () => undefined;
  private readonly running = new Map<string, AbortController>();
  private clock = Date.now();

  constructor(readonly companionId: CompanionId, private readonly options: {
    dataDir: string;
    verifier: ReturnType<typeof createRequestCapabilityVerifier>;
    satelliteRegistry: ReturnType<typeof parseSatelliteRegistryConfig>;
    contactIds: ReadonlySet<string>;
    appIdentities: Map<string, string>;
    shardDirectory?: ShardDirectoryPort;
    onStreamDelta: (requestId: string, text: string) => void;
    /** What the end of a model's answer waits for at the gateway. */
    mayFinish: (requestId: string) => Promise<void>;
  }) {
    this.sessions = new SessionManager(openSessionStore(options.dataDir), fromAny({
      primaryModel: 'test-model',
      primaryProvider: 'test',
      sessionHistoryBudgetPct: 6,
      memoryRetrievalBudgetPct: 2,
      sessionMessageLimit: 50,
      defaultContextWindow: 128_000,
      modelRoster: { chat: { model: 'test-model', provider: 'test', maxTokens: 1024, contextWindow: 128_000 } },
    }));
    this.backend = new AgentApiBackend({
      agentLoop: fromAny({
        handleMessage: (message: SubstrateMessage, _callbacks: undefined, options?: MessageHandlerOptions) => (
          this.handleMessage(message, options?.signal)
        ),
        abort: (requestId: string) => {
          const controller = this.running.get(requestId);
          controller?.abort();
          return { status: controller ? 'signaled' : 'not_active' };
        },
      }),
      eventBus: this.eventBus,
      sessionManager: this.sessions,
      companionId,
      contactStore: fromAny({
        getById: async (id: string) => options.contactIds.has(id)
          ? { id, displayName: 'Synthetic person', trustLevel: 'regular', relationshipType: 'friend' }
          : undefined,
        getByChannelIdentity: async () => undefined,
        listMutationAuditEntries: async () => [],
        linkChannelIdentity: async (contactId: string, _channel: string, principalId: string) => {
          const owner = options.appIdentities.get(principalId) ?? contactId;
          options.appIdentities.set(principalId, owner);
          return owner === contactId ? 'linked' : 'identity_conflict';
        },
      }),
      requestCapabilityVerifier: options.verifier,
      documentIngest: { personalFilesDir: options.dataDir, intakeScreening: null },
      satelliteRegistry: options.satelliteRegistry,
      onStreamDelta: options.onStreamDelta,
      sight: { look: ({ messageId, views }) => { this.shown.set(messageId, views); }, forget: () => undefined },
      ...(options.shardDirectory ? { shardDirectory: options.shardDirectory } : {}),
    });
  }

  private async handleMessage(message: SubstrateMessage, calledOff?: AbortSignal) {
    const controller = new AbortController();
    this.turns.push(message);
    let written = '';
    try {
      await this.prepare(message);
      if (calledOff?.aborted) throw new Error('Request was aborted');
      this.running.set(message.id, controller);
      const content = await this.respond({
        message,
        signal: controller.signal,
        stream: async text => {
          if (!controller.signal.aborted) written += text;
          await this.eventBus.emit('agent.stream.delta', {
            channelId: message.channelId, text, originStage: 'agent.turn.prompt',
          });
          // A model writes on later. What comes at once is sent as one piece.
          await new Promise(resolve => { setImmediate(resolve); });
        },
      });
      if (!controller.signal.aborted) {
        await Promise.race([this.options.mayFinish(message.id), once(controller.signal, 'abort')]);
      }
      if (controller.signal.aborted) throw new Error('turn aborted');
      const response = {
        content,
        channelId: message.channelId,
        metadata: { inputTokens: 1, outputTokens: 1 },
      };
      // As in the real turn: the reply goes out before its record is durable.
      await this.eventBus.emit('agent.turn.end', fromAny({ message, response }));
      await this.beforeRecord();
      await this.recordTurn(message, { status: 'completed' }, content);
      return fromAny(response);
    } catch (error) {
      if (calledOff?.aborted) {
        const reason: NonNullable<TurnRecord['calledOff']> = calledOff.reason;
        await this.recordTurn(message, { status: 'failed', calledOff: reason }, (
          reason === 'client_disconnected' ? markBrokenOff(written) : ''
        ));
      }
      await this.eventBus.emit('agent.error', fromAny({ message, error }));
      throw error;
    } finally {
      this.running.delete(message.id);
    }
  }

  private async recordTurn(
    message: SubstrateMessage,
    outcome: Pick<TurnRecord, 'status' | 'calledOff'>,
    reply: string,
  ): Promise<void> {
    const at = this.clock += 10;
    const turnId = createTurnId();
    this.sessions.recordUserMessage(
      message.channelId, message.content, message.authorId, message.authorName, true, undefined,
      { turnId, requestId: message.id },
    );
    await this.sessions.recordTurn({
      schemaVersion: 1,
      turnId,
      requestId: message.id,
      sessionId: this.sessions.resolveSessionChannelId(message.channelId),
      channelId: message.channelId,
      channelType: message.channelType,
      startedAt: at,
      completedAt: at + 5,
      ...outcome,
      userMessage: {
        role: 'user', content: message.content, timestamp: message.timestamp.getTime(), sourceMessageId: message.id,
      },
      ...(reply ? { assistantMessage: { role: 'assistant' as const, content: reply, timestamp: at + 5 } } : {}),
      toolCalls: [],
      extractedMemoryIds: [],
      concernDeltaRefs: [],
      contactDeltaRefs: [],
      versionPointers: { model: 'test/model' },
      provenanceRefs: [],
    });
  }
}

export type SurfaceFrame = Record<string, unknown>;

/** One browser tab: a real WebSocket whose received frames a test can wait on. */
export class SurfaceSocket {
  readonly frames: SurfaceFrame[] = [];
  readonly closed: Promise<Readonly<{ code: number; reason: string }>>;
  private requests = 0;

  constructor(readonly socket: WebSocket) {
    socket.on('message', data => this.frames.push(JSON.parse(data.toString()) as SurfaceFrame));
    this.closed = new Promise(resolve => {
      socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });
  }

  async configure(...optional: string[]): Promise<SurfaceFrame> {
    return await this.describe(undefined, ...optional);
  }

  /** Configures the session and says how its screen shows her. */
  async describe(screen: unknown, ...optional: string[]): Promise<SurfaceFrame> {
    const before = this.frames.length;
    this.sendRaw({
      schemaVersion: 1, type: 'session.configure', eventCapabilities: ['approvals.v2', ...optional], screen,
    });
    return await this.next((frame, index) => index >= before && frame.type === 'session.ready');
  }

  sendRaw(value: unknown): void {
    this.socket.send(JSON.stringify(value));
  }

  /** Sends one action frame and returns its request id. */
  send(
    action: FleetAuthAction,
    resource: string,
    body: Record<string, unknown> = {},
    requestId = `request-${++this.requests}`,
  ): string {
    this.sendRaw({ schemaVersion: 1, requestId, action, resource, body });
    return requestId;
  }

  async result(requestId: string): Promise<SurfaceFrame> {
    return await this.next(frame => frame.type === 'result' && frame.requestId === requestId);
  }

  async request(
    action: FleetAuthAction,
    resource: string,
    body: Record<string, unknown> = {},
  ): Promise<SurfaceFrame> {
    return await this.result(this.send(action, resource, body));
  }

  async say(content: string): Promise<SurfaceFrame> {
    return await this.request('companion.interact', 'conversation.interact', { content });
  }

  deltas(requestId: string): string {
    return this.frames
      .filter(frame => frame.type === 'delta' && frame.requestId === requestId)
      .map(frame => String(frame.text))
      .join('');
  }

  async next(match: (frame: SurfaceFrame, index: number) => boolean): Promise<SurfaceFrame> {
    return await eventually(() => {
      const found = this.frames.find(match);
      if (!found) {
        throw new Error(`frame did not arrive (socket state ${this.socket.readyState}); saw ${JSON.stringify(this.frames)}`);
      }
      return found;
    });
  }

  async close(): Promise<void> {
    this.socket.close();
    await this.closed;
  }
}

/** Polls until `read` stops throwing; the last error is the failure. */
export async function eventually<T>(read: () => T | Promise<T>, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await read();
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('test port was not allocated');
  probe.close();
  await once(probe, 'close');
  return address.port;
}

export interface CompanionUiSurfaceOptions {
  /** A Satellite Hub with one enrolled display. Without it nothing of a Hub is configured. */
  readonly hub?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly config?: Record<string, unknown>;
  readonly disabledActionsByRole?: DisabledActionsByRole;
  readonly shardDirectory?: (companionId: CompanionId) => ShardDirectoryPort;
  readonly confirmations?: readonly unknown[];
  /** The settings.overlay.json of a companion; text is written as it is. */
  readonly overlays?: Readonly<Record<string, EditableSettings | string>>;
  /** The companion of the `api` channel. A Hub's is the first one. */
  readonly apiCompanion?: CompanionId;
  /** Satellites other than the Hub's display. */
  readonly satellites?: readonly unknown[];
  /** Refuses the companions that may not use a speech provider. */
  readonly mayUseProviders?: (companionId: string | undefined) => boolean;
  /** Calls of the gateway that only this test needs. */
  readonly gateway?: Record<string, unknown>;
}

export async function startCompanionUiSurface(options: CompanionUiSurfaceOptions = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ui-surface-'));
  const disabledActionsByRole = options.disabledActionsByRole ?? { owner: [], admin: [], member: [], guest: [] };
  const authority = new SurfaceFleetAuthority(disabledActionsByRole);
  const keys = generateKeyPairSync('ed25519');
  const signer = createGatewayRequestCapabilitySigner({
    issuer: 'fleet-auth', kid: 'active-key', ttlSeconds: 30,
    privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  });
  const verifier = createRequestCapabilityVerifier({
    issuer: 'fleet-auth', maxTtlSeconds: 30,
    keys: [{
      issuer: 'fleet-auth', kid: 'active-key',
      publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      notBefore: '2025-01-01T00:00:00.000Z', notAfter: '2099-01-01T00:00:00.000Z', status: 'active',
    }],
  });
  const childAssertions = new GatewayFleetAuthChildAssertionBroker({
    signer,
    verifier,
    replay: fromAny({
      consume: async (input: { consumeResult: unknown }) => ({ outcome: 'consumed', result: input.consumeResult }),
    }),
    authority: {
      reauthorize: async input => ({
        decision: 'allow', decisionId: randomUUID(), versions: input.parent.versions,
      }),
    },
  });
  const satelliteRegistry = parseSatelliteRegistryConfig({
    schemaVersion: 1, enabled: options.hub === true || options.satellites !== undefined,
    satellites: options.satellites ?? (!options.hub ? [] : [{
      satelliteId: 'office', displayName: 'Office', mobility: 'static', placeId: PLACE_ID,
      endpoints: [{
        endpointId: 'display', displayName: 'Display', claimTypes: ['hub-device'], promptChannelType: 'satellite_hub',
        auth: {
          mode: 'mtls', apiKeyPrincipalIds: [deriveApiKeyPrincipalId(SATELLITE_KEY)],
          clientCertFingerprintSha256: CERT_DIGEST,
        },
        defaultIdentity: {
          authorId: 'unused', authorName: 'Unused', canonicalContactId: 'unused', channelPrivacy: 'private',
        },
        maxCapabilities: ['text', 'touch', 'audio_output'],
        telemetryScopes: ['status'],
        hubDeviceEnrollment: { deviceId: 'display', enrollmentVersion: 1, enrollmentStatus: 'active' },
      }],
    }]),
  });

  const streams = new Map<string, (text: string) => void>();
  const heldAnswers = new Map<string, () => Promise<void>>();
  const contactIds = new Set([PERSON_ONE.contactId, PERSON_TWO.contactId]);
  /** The contact that the app identity of a signed-in person is linked to, by their principal. */
  const appIdentities = new Map<string, string>();
  const agents = new Map([COMPANION_ONE, COMPANION_TWO].map(companionId => [companionId, new SurfaceAgent(companionId, {
    dataDir: mkdtempSync(join(dataDir, 'agent-')),
    verifier,
    satelliteRegistry,
    contactIds,
    appIdentities,
    onStreamDelta: (requestId, text) => streams.get(requestId)?.(text),
    mayFinish: async requestId => { await heldAnswers.get(requestId)?.(); },
    ...(options.shardDirectory ? { shardDirectory: options.shardDirectory(companionId) } : {}),
  })]));

  /** The gateway-to-agent RPC: the strict decoder runs on exactly what crossed the wire. */
  const requestCompanionAgent = async (companionId: string, method: string, params: unknown): Promise<unknown> => {
    const backend = agents.get(createCompanionId(companionId))?.backend;
    if (!backend) throw new Error(`No ready agent for ${companionId}`);
    const decode = agentMethodParamDecoders[method as keyof typeof agentMethodParamDecoders];
    const decoded: never = fromAny(decode(JSON.parse(JSON.stringify(params))));
    switch (method) {
      case 'api.health': return await backend.handleHealth();
      case 'api.chat.completion': return await backend.handleChatCompletion(decoded);
      case 'api.chat.cancel': return await backend.cancelChatCompletion(decoded);
      case 'api.companion-ui.shard.action': return await backend.handleCompanionUiShardAction(decoded);
      case 'api.companion-ui.key-shard.action': return await backend.handleCompanionUiKeyShardAction(decoded);
      case 'shard.directory.owner': return backend.handleShardOwner(decoded);
      default: throw new Error(`unexpected agent method ${method}`);
    }
  };

  const eventBus = new EventBus();
  const previewRoots = new Map([...agents.keys()].map(companionId => [companionId, join(dataDir, `images-${companionId}`)]));
  for (const root of previewRoots.values()) mkdirSync(root);
  const relay = new CompanionEventRelay({
    eventBus,
    approvalBindingOf: () => ({ companionId: COMPANION_ONE }),
    previewRootByCompanionId: Object.fromEntries(previewRoots),
  });
  const port = await freePort();
  const companions = [...agents.keys()].map((companionId, index) => ({
    companionId,
    companionDataDir: join(dataDir, `companion-${index}`),
    characterCardPath: join(dataDir, `companion-${index}`, 'character-card.json'),
    personalWorkspacePath: join(dataDir, `workspace-${index}`),
    postgresSchema: `companion_${index}`,
  }));
  for (const { companionId, companionDataDir } of companions) {
    const overlay = options.overlays?.[companionId];
    if (overlay === undefined) continue;
    mkdirSync(companionDataDir);
    writeFileSync(
      join(companionDataDir, 'settings.overlay.json'),
      typeof overlay === 'string' ? overlay : JSON.stringify(overlay),
    );
  }
  const broker = {
    resolveAuthorizationContext: (input: unknown) => authority.resolveAuthorizationContext(input),
    displayStateBinding: (context: FleetAuthorizationContext) => createHash('sha256')
      .update(`${context.principalId}:${context.authority.globalAuthEpoch}`).digest('hex'),
  };
  const hubDevices = new GuestOnlyHubDeviceAttachmentStore();
  const issuedAt = new Date();
  const env: NodeJS.ProcessEnv = {
    ADMIN_TOKEN: SURFACE_ADMIN_TOKEN,
    ...(options.hub ? {
      API_SATELLITE_KEYS: SATELLITE_KEY,
      API_TRUSTED_PROXY_CLIENT_CERT_TOKEN: PROXY_TOKEN,
    } : {}),
    ...options.env,
  };
  const config = fromPartial<SubstrateConfig>({
    characterName: 'Synthetic Companion',
    sttProvider: 'disabled',
    ttsProvider: 'disabled',
    fleetAuth: {
      canonicalOrigin: SURFACE_ORIGIN,
      callbackPath: '/fleet/callback',
      provider: { kind: 'discord' },
      rolePolicy: { disabledActionsByRole },
    },
    companionFleet: {
      persistenceRoot: dataDir, workspacesRoot: dataDir, sharedWorkspacePath: dataDir, companions,
    },
    ...options.config,
  });
  const apiCompanion = options.apiCompanion ?? (options.hub ? COMPANION_ONE : undefined);
  const server = await startOptionalGatewayApiServer(fromAny({
    apiPort: port,
    apiHost: '127.0.0.1',
    adminPort: 19_199,
    env,
    config,
    // The speech settings have the same names in both, except for the voice of ElevenLabs.
    configForCompanion: createGatewayCompanionConfigResolver({ config, sharedSettings: fromAny(config), companions }),
    eligibilityGate: {
      requireAllowed: (_operation: unknown, _requirements: unknown, companionId?: string) => {
        if (options.mayUseProviders?.(companionId) === false) throw new Error('not eligible');
      },
    },
    multiCompanion: true,
    intakeScreeningMode: 'shadow',
    intakeScreeningForCompanion: () => testShadowIntakeScreening(),
    satelliteRegistryProvider: () => satelliteRegistry,
    // Devices speak to one companion, whoever else the fleet has.
    ...(apiCompanion ? {
      channelsConfig: { ...loadRuntimeChannelsConfig(dataDir, {}), api: { companionId: apiCompanion } },
    } : {}),
    companionRelay: { relay },
    gateway: {
      isApiReady: () => true,
      isIcpAutonomyConfigured: () => false,
      requestCompanionAgent,
      // The `api` channel surface belongs to the first companion.
      requestAgent: (method: string, params: unknown) => requestCompanionAgent(COMPANION_ONE, method, params),
      subscribeApiStream: (requestId: string, onDelta: (text: string) => void) => {
        streams.set(requestId, onDelta);
        return () => streams.delete(requestId);
      },
      holdAnswers: (requestId: string, mayFinish: () => Promise<void>) => {
        heldAnswers.set(requestId, mayFinish);
        return () => heldAnswers.delete(requestId);
      },
      getFleetConnectionSnapshot: () => ({ generatedAt: 1, connections: [] }),
      listOperatorConfirmations: () => ({ pending: [] }),
      listCompanionUiConfirmations: () => options.confirmations ?? [],
      ownerOfConfirmation: () => COMPANION_ONE,
      recordSharedSatelliteObservationAudit: async () => undefined,
      ...options.gateway,
    },
    fleetAuthBroker: broker,
    fleetAuthEscalation: {},
    fleetAuthTrustedHostRecovery: {},
    fleetAuthLifecycleCeremonies: {},
    fleetAuthOperatorAccountAuthority: {},
    fleetAuthChildAssertions: childAssertions,
    fleetAuthRequestCapabilities: signer,
    fleetAuthRequestCapabilityVerifier: verifier,
    fleetAuthRequestCapabilityReplay: { consume: async () => ({ outcome: 'consumed' }) },
    fleetAuthGardenDoorAuthorizationAudit: { record: async () => undefined },
    fleetPortalAuthorization: {
      resolve: (input: { sessionToken: string }) => authority.resolvePortal(input.sessionToken, [...agents.keys()]),
    },
    fleetPortalIcpPosture: createGatewayFleetIcpPosture({
      fleetCompanionIds: [...agents.keys()],
      reportReadFailure: () => undefined,
    }).source,
    fleetModelUsage: {},
    hubDeviceAssertionVerifier: !options.hub ? undefined : {
      verifyAndConsumeHubDeviceAssertion: async (token: string, expected: Record<string, unknown>) => ({
        kind: 'hub_device', issuer: 'satellite-hub', keyId: 'hub-key', deviceId: expected.deviceId,
        enrollmentVersion: expected.enrollmentVersion, enrollmentAssurance: 'device_credential',
        placeId: expected.placeId, audience: SURFACE_ORIGIN, companionId: expected.companionId,
        sessionId: expected.sessionId, issuedAt, expiresAt: new Date(issuedAt.getTime() + 600_000), jti: token,
      }),
      attachHubDeviceHuman: hubDevices.attach.bind(hubDevices),
      fenceHubDeviceAttachment: hubDevices.fenceDevice.bind(hubDevices),
    },
  }));
  if (!server) throw new Error('the gateway API surface did not start');

  const sockets: SurfaceSocket[] = [];
  /** One raw upgrade, and whatever comes of it is the caller's to handle. */
  const dial = (companionId: string, headers: Record<string, string | string[]>): WebSocket => new WebSocket(
    `ws://127.0.0.1:${port}/companion-ui/companions/${companionId}/ws`,
    { headers: { Host: new URL(SURFACE_ORIGIN).host, Origin: SURFACE_ORIGIN, ...headers } as Record<string, string> },
  );
  /** Opens one raw upgrade; resolves to the socket, or to the HTTP status that refused it. */
  const upgrade = async (
    companionId: string,
    headers: Record<string, string | string[]>,
  ): Promise<SurfaceSocket | number> => {
    const socket = dial(companionId, headers);
    const client = new SurfaceSocket(socket);
    return await new Promise((resolve, reject) => {
      socket.once('open', () => { sockets.push(client); resolve(client); });
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      socket.once('error', reject);
    });
  };
  /** Asks for one upgrade, header by header, and leaves the connection to the test. */
  const askRaw = (companionId: string, headers: readonly string[]): Socket => {
    const socket = connect(port, '127.0.0.1');
    socket.write([
      `GET /companion-ui/companions/${companionId}/ws HTTP/1.1`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version: 13',
      ...headers,
      '', '',
    ].join('\r\n'));
    return socket;
  };
  /** The status of one upgrade that an HTTP client would merge or refuse to send. */
  const upgradeRaw = async (companionId: string, headers: readonly string[]): Promise<number> => {
    const socket = askRaw(companionId, headers);
    const [reply] = await once(socket, 'data') as [Buffer];
    socket.destroy();
    return Number(/^HTTP\/1\.1 (\d{3}) /u.exec(reply.toString('latin1'))?.[1]);
  };
  const open = async (
    companionId: string,
    headers: Record<string, string>,
  ): Promise<SurfaceSocket> => {
    const outcome = await upgrade(companionId, headers);
    if (typeof outcome === 'number') throw new Error(`upgrade refused with ${outcome}`);
    return outcome;
  };

  return {
    port,
    authority,
    contactIds,
    appIdentities,
    eventBus,
    relay,
    dial,
    upgrade,
    askRaw,
    upgradeRaw,
    /** Announces an image the companion made in one conversation; returns its artifact id. */
    announceArtifact: async (companionId: CompanionId, channelId: string | undefined, bytes: string): Promise<string> => {
      const id = `artifact-${randomUUID()}`;
      const localPath = join(previewRoots.get(companionId)!, `${id}.png`);
      writeFileSync(localPath, bytes);
      await eventBus.emit('companion.artifact.created', {
        payload: {
          id, label: 'Synthetic image', mediaType: 'image/png', provenance: 'image_generation',
          createdAt: new Date().toISOString(), previewable: true,
        },
        preview: { artifactId: id, localPath, mediaType: 'image/png', sizeBytes: Buffer.byteLength(bytes) },
        companionId,
        ...(channelId ? { channelId } : {}),
        timestamp: Date.now(),
      });
      return id;
    },
    agent: (companionId: CompanionId): SurfaceAgent => agents.get(companionId)!,
    sessionCookie: (token: string): string => `__Host-psfn_session=${token}`,
    /** An ADMIN_TOKEN / API_KEY owner. */
    openKey: (companionId: CompanionId, key = SURFACE_ADMIN_TOKEN) => open(companionId, {
      Authorization: `Bearer ${key}`,
    }),
    /** All a Satellite Hub presents for its enrolled display. */
    hubHeaders: (hubSessionId = randomUUID()): Record<string, string> => ({
      Authorization: `Bearer ${SATELLITE_KEY}`,
      [HUB_DEVICE_ASSERTION_HEADER]: `assertion-${hubSessionId}`,
      [SATELLITE_CLAIM_HEADERS.claimType]: 'hub-device',
      [SATELLITE_CLAIM_HEADERS.satelliteId]: 'office',
      [SATELLITE_CLAIM_HEADERS.endpointId]: 'display',
      [SATELLITE_CLAIM_HEADERS.sessionId]: hubSessionId,
      [SATELLITE_CLAIM_HEADERS.capabilities]: 'text,touch,audio_output',
      [SATELLITE_CLAIM_HEADERS.telemetryScopes]: 'status',
      [TRUSTED_PROXY_TOKEN_HEADER]: PROXY_TOKEN,
      [CLIENT_CERT_HEADER_NAMES.fingerprintSha256]: CERT_DIGEST,
    }),
    /** The person's own browser, straight at the gateway. */
    openBrowser: (companionId: CompanionId, token: string) => open(companionId, {
      Cookie: `__Host-psfn_session=${token}`,
    }),
    close: async (): Promise<void> => {
      for (const client of sockets) client.socket.terminate();
      await server.stop();
      relay.stop();
      for (const agent of agents.values()) agent.backend.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export type CompanionUiSurface = Awaited<ReturnType<typeof startCompanionUiSurface>>;
