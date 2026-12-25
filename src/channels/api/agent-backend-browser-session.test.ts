import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { fromAny } from '@total-typescript/shoehorn';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compileCompanionUiAction, companionUiDeviceFreeCeiling } from '../../boundary/fleet-auth/companion-ui-action.js';
import {
  createGatewayRequestCapabilitySigner,
  createRequestCapabilityVerifier,
  type RequestCapabilityAuthContext,
  type RequestCapabilityAuthorityVersions,
} from '../../boundary/fleet-auth/request-capability.js';
import type { IntakeScreeningService } from '../../core/cogsec/intake/screening.js';
import { resolveConversationScopeFromMetadata } from '../../core/session/conversation-scope.js';
import type { SessionManager } from '../../core/session/manager.js';
import {
  companionUiThreadChannelId,
  isBrowserSessionAttachmentSnapshot,
  type BrowserSessionAttachmentSnapshot,
} from '../../shared/contracts/browser-session-attachment.js';
import type { SubstrateMessage } from '../../shared/contracts/runtime.js';
import { EventBus } from '../../shared/event-bus.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { deriveApiKeyPrincipalId } from '../backplane/http/auth.js';
import { parseSatelliteRegistryConfig } from '../backplane/satellite-registry.js';
import { AgentApiBackend } from './agent-backend.js';

const COMPANION = createCompanionId('11111111-1111-4111-8111-111111111111');
const OTHER_COMPANION = createCompanionId('22222222-2222-4222-8222-222222222222');
const PERSON = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_PERSON = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SATELLITE_KEY = 'synthetic-satellite-key';
const CONTACT = 'contact-person';

const keys = generateKeyPairSync('ed25519');
const signer = createGatewayRequestCapabilitySigner({
  issuer: 'fleet-auth', kid: 'agent-key', ttlSeconds: 30,
  privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
});
const verifier = createRequestCapabilityVerifier({
  issuer: 'fleet-auth', maxTtlSeconds: 30,
  keys: [{
    issuer: 'fleet-auth', kid: 'agent-key',
    publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    notBefore: '2025-01-01T00:00:00.000Z', notAfter: '2099-01-01T00:00:00.000Z', status: 'active',
  }],
});

function browser(): BrowserSessionAttachmentSnapshot {
  const recordId = '66666666-6666-4666-8666-666666666666';
  return {
    deviceActor: {
      kind: 'browser_session', sessionRecordId: recordId, connectionId: '77777777-7777-4777-8777-777777777777',
    },
    actor: {
      kind: 'human', principalId: PERSON, companionId: COMPANION,
      providerSubject: { provider: 'discord', subjectId: '100000000000000001' },
      contact: { bindingId: '44444444-4444-4444-8444-444444444444', contactId: CONTACT, bindingVersion: 1 },
      operator: { grantId: '55555555-5555-4555-8555-555555555555', role: 'member', grantVersion: 1 },
      session: { recordId, authorityGeneration: 1, globalAuthEpoch: 1 },
    },
    channel: { source: 'server', companionId: COMPANION, id: companionUiThreadChannelId(COMPANION, PERSON) },
  };
}

/** What the gateway's action broker hands the agent for one raw browser frame. */
function capability(
  resource: string,
  body: Record<string, unknown>,
  signedFor: Partial<RequestCapabilityAuthContext> = {},
  signedVersions: Partial<RequestCapabilityAuthorityVersions> = {},
) {
  const raw = Buffer.from(JSON.stringify({
    schemaVersion: 1, requestId: 'browser-chosen-id',
    action: resource.endsWith('.history') || resource.endsWith('.list') ? 'companion.read' : 'companion.interact',
    resource, body,
  }));
  const { target } = compileCompanionUiAction(raw, COMPANION, companionUiDeviceFreeCeiling({ hears: true, speaks: false }));
  const { actor } = browser();
  const versions = {
    authorityGeneration: 1, globalAuthEpoch: 1, sessionAuthnVersion: 1,
    sessionAuthzVersion: 1, bindingVersion: 1, grantVersion: 1, policyVersion: 1,
    ...signedVersions,
  };
  const authContext: RequestCapabilityAuthContext = {
    principalId: actor.principalId, provider: 'discord',
    providerSubjectId: actor.providerSubject.subjectId, companionId: COMPANION,
    contactBindingId: actor.contact.bindingId, contactId: actor.contact.contactId,
    operatorGrantId: actor.operator.grantId, role: actor.operator.role,
    sessionRecordId: actor.session.recordId, sessionAssurance: 'oauth', fleetAccessMode: 'multi_admin',
    authorizationEventId: randomUUID(), resolvedAt: new Date().toISOString(),
    ...signedFor,
  };
  const parentInput = { target, requestId: randomUUID(), decisionId: randomUUID(), versions };
  const operatorToken = signer.signOperator({ ...parentInput, authContext });
  const verifiedParent = verifier.verifyOperator({ token: operatorToken, ...parentInput });
  const parent = {
    audience: verifiedParent.audience as `operator:${string}`,
    requestId: verifiedParent.requestId, decisionId: verifiedParent.decisionId,
    jti: verifiedParent.jti, targetDigest: verifiedParent.targetDigest,
  };
  const child = { target, requestId: randomUUID(), decisionId: randomUUID(), versions, parent };
  return {
    operatorToken,
    signed: {
      token: signer.signAgent({ ...child, authContext }),
      requestId: child.requestId, decisionId: child.decisionId, versions, parent,
      rawBodyBase64Url: raw.toString('base64url'),
    },
  };
}

const handled: SubstrateMessage[] = [];
const screened: Array<Parameters<IntakeScreeningService['screen']>[1]> = [];
const historyReads: string[] = [];

function backend(options: {
  externalChannelProfiles?: Record<string, unknown>;
  shardDirectory?: Record<string, unknown>;
  contactStore?: null;
  sight?: { look: (input: unknown) => void; forget: (messageId: string) => void };
} = {}): AgentApiBackend {
  return new AgentApiBackend({
    agentLoop: fromAny({
      handleMessage: async (message: SubstrateMessage) => {
        handled.push(message);
        return { content: 'reply', channelId: message.channelId, metadata: { inputTokens: 1, outputTokens: 1 } };
      },
      abort: vi.fn(),
    }),
    eventBus: new EventBus(),
    sessionManager: fromAny({
      resolveSessionForIngress: (channelId: string) => channelId,
      getMessageCount: () => 0,
      recordUserMessage: vi.fn(),
      recordAssistantMessage: vi.fn(),
      resolveConversationScope: (input: Parameters<SessionManager['resolveConversationScope']>[0]) => (
        resolveConversationScopeFromMetadata({
          channelId: input.channelId, isDirectMessage: input.channelMeta?.isDirectMessage,
          ...(input.channelMeta ? { channelMeta: input.channelMeta } : {}),
          ...(input.contact ? { contact: input.contact } : {}),
          ...(input.recentSpeakers ? { recentSpeakers: input.recentSpeakers } : {}),
          ...(input.resolvedSpeakerContactCount !== undefined
            ? { resolvedSpeakerContactCount: input.resolvedSpeakerContactCount }
            : {}),
        })
      ),
      getSourceTurnRecordsInHistoryWindow: (channelId: string) => {
        historyReads.push(channelId);
        return [{
          status: 'completed', startedAt: 1,
          userMessage: { role: 'user', content: `asked on ${channelId}`, timestamp: 1 },
          assistantMessage: { role: 'assistant', content: 'answered', timestamp: 2 },
        }];
      },
    }),
    companionId: COMPANION,
    requestCapabilityVerifier: verifier,
    satelliteRegistry: parseSatelliteRegistryConfig({
      schemaVersion: 1, enabled: true,
      satellites: [{
        satelliteId: 'office', displayName: 'Office', mobility: 'static', placeId: 'office',
        endpoints: [{
          endpointId: 'display', displayName: 'Display', claimTypes: ['hub-device'], promptChannelType: 'satellite_hub',
          auth: { mode: 'api_key', apiKeyPrincipalIds: [deriveApiKeyPrincipalId(SATELLITE_KEY)] },
          defaultIdentity: {
            authorId: 'unused', authorName: 'Unused', canonicalContactId: 'unused', channelPrivacy: 'private',
          },
          maxCapabilities: ['text'],
          hubDeviceEnrollment: { deviceId: 'display', enrollmentVersion: 1, enrollmentStatus: 'active' },
        }],
      }],
    }),
    ...(options.contactStore === null ? {} : {
      contactStore: fromAny({
        getById: async (id: string) => id === CONTACT
          ? { id, displayName: 'Synthetic person', trustLevel: 'trusted', relationshipType: 'friend' }
          : undefined,
        getByChannelIdentity: async () => undefined,
      }),
    }),
    documentIngest: {
      personalFilesDir: process.cwd(),
      intakeScreening: fromAny({
        mode: 'strict',
        screen: async (content: string, input: Parameters<IntakeScreeningService['screen']>[1]) => {
          screened.push(input);
          return {
            effectiveText: content,
            snapshot: {
              envelopeId: 'envelope', sourceClass: input.sourceClass, sourceRiskTier: 'standard',
              state: 'released', riskLabels: [], subject: { kind: 'body' },
            },
          };
        },
      }),
    },
    ...(options.externalChannelProfiles ? { externalChannelProfiles: options.externalChannelProfiles } : {}),
    ...(options.sight ? { sight: options.sight } : {}),
    ...(options.shardDirectory ? { shardDirectory: fromAny(options.shardDirectory) } : {}),
  });
}

type TurnParams = Parameters<AgentApiBackend['handleChatCompletion']>[0];

function browserTurn(content = 'hello', overrides: Record<string, unknown> = {}): TurnParams {
  return fromAny({
    requestId: randomUUID(),
    request: { model: COMPANION, messages: [{ role: 'user', content }], system_prompt_mode: 'default' },
    principal: { id: PERSON, mode: 'api_key' },
    headers: {},
    browserAttachment: browser(),
    companionUiCapability: capability('conversation.interact', { content }).signed,
    ...overrides,
  });
}

function hubTurn(content = 'hello'): TurnParams {
  const hubDevicePrincipal = {
    kind: 'hub_device' as const, issuer: 'satellite-hub', keyId: 'hub-key', deviceId: 'display',
    enrollmentVersion: 1, enrollmentAssurance: 'device_credential' as const, placeId: 'office',
    audience: 'https://fleet.example.test', companionId: COMPANION, sessionId: 'hub-session',
    issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString(), jti: randomUUID(),
  };
  return fromAny({
    requestId: randomUUID(),
    request: { model: COMPANION, messages: [{ role: 'user', content }], system_prompt_mode: 'default' },
    principal: { id: deriveApiKeyPrincipalId(SATELLITE_KEY), mode: 'api_key', scope: 'satellite' },
    headers: {
      'x-psfn-satellite-claim-type': 'hub-device', 'x-psfn-satellite-id': 'office',
      'x-psfn-satellite-endpoint-id': 'display', 'x-psfn-satellite-session-id': 'hub-session',
      'x-psfn-satellite-capabilities': 'text',
    },
    hubDevicePrincipal,
    hubDeviceAttachment: {
      attachmentId: randomUUID(), disposition: 'created',
      deviceActor: { kind: 'hub_device', principal: hubDevicePrincipal, connectionId: 'hub-connection' },
      actor: browser().actor,
      channel: { source: 'server', id: `hub-device:${'a'.repeat(64)}`, companionId: COMPANION },
    },
    companionUiCapability: capability('conversation.interact', { content }).signed,
  });
}

beforeEach(() => {
  handled.length = 0;
  screened.length = 0;
  historyReads.length = 0;
});

describe('a signed-in browser at the agent', () => {
  it('speaks as the person, privately, and is screened as somebody she knows', async () => {
    await expect(backend().handleChatCompletion(browserTurn())).resolves.toMatchObject({
      ok: true, response: { content: 'reply', channelId: companionUiThreadChannelId(COMPANION, PERSON) },
    });

    // The whole message: everything that decides whose memory is used and who may see it.
    const [message] = handled as [SubstrateMessage];
    expect(message).toEqual({
      id: message.id,
      timestamp: message.timestamp,
      channelId: companionUiThreadChannelId(COMPANION, PERSON),
      channelType: 'companion-ui',
      authorId: PERSON,
      authorName: 'Authenticated cluster human',
      content: 'hello',
      isDirectMessage: true,
      routing: {
        source: 'companion-ui',
        channelPrivacy: 'private',
        canonicalContactId: CONTACT,
        intakeEnvelopes: [expect.objectContaining({ sourceClass: 'primary_user', state: 'released' })],
        bufferedTextDelivery: true,
      },
    });
    expect(screened).toMatchObject([{
      sourceClass: 'primary_user',
      canonicalContactId: CONTACT,
      channelPrivacy: 'private',
      surface: { channelClass: 'private_direct' },
      chatBodyContext: {
        channelClass: 'companion_ui',
        conversationScope: {
          kind: 'dm', key: `dm:${CONTACT}`,
          envelope: { channelPrivacy: 'private', broadcast: false, audienceScope: 'one' },
        },
        contactTrust: { contactId: CONTACT, trustLevel: 'trusted' },
      },
    }]);
  });

  it('shows her something for this message only, and the message that can be stored knows nothing of it', async () => {
    const sight = { look: vi.fn(), forget: vi.fn() };
    const views = [{ source: 'desktop', jpegBase64: '/9j/AAAA' }];
    const turn = browserTurn('hello', { companionUiPage: { heard: true, seen: true, views } });
    await expect(backend({ sight }).handleChatCompletion(turn)).resolves.toMatchObject({ ok: true });
    expect(sight.look).toHaveBeenCalledExactlyOnceWith({
      messageId: turn.requestId, channelId: companionUiThreadChannelId(COMPANION, PERSON), canonicalContactId: CONTACT, views,
    });
    expect(handled[0]?.id).toBe(turn.requestId);
    expect(handled[0]?.routing?.companionUiPage).toEqual({ heard: true, seen: true });
    expect(JSON.stringify(handled)).not.toContain('/9j/');
    await vi.waitFor(() => expect(sight.forget).toHaveBeenCalledWith(turn.requestId));
  });

  it('is the only one whose turn may be a signed frame, not a device behind a Hub', async () => {
    await expect(backend().handleChatCompletion(hubTurn()))
      .resolves.toMatchObject({ ok: false, error: { status: 403, type: 'companion_ui_capability_denied' } });
    expect(handled).toHaveLength(0);
  });

  it('is always a private conversation, whatever a shared display is configured to be', async () => {
    const agent = backend({ externalChannelProfiles: { 'companion-ui': { channelPrivacy: 'public' } } });
    await expect(agent.handleChatCompletion(browserTurn())).resolves.toMatchObject({ ok: true });
    expect(handled[0]).toMatchObject({ isDirectMessage: true, routing: { channelPrivacy: 'private' } });
  });

  it('accepts touch and speech frames the gateway signed', async () => {
    const agent = backend();
    const touch = capability('conversation.touch', { kind: 'hug', region: 'body', count: 1, durationMs: 200 });
    await expect(agent.handleChatCompletion(browserTurn(
      '[Authenticated device touch: kind=hug, region=body, count=1, durationMs=200]',
      { companionUiCapability: touch.signed },
    ))).resolves.toMatchObject({ ok: true });
    await expect(agent.handleChatCompletion(browserTurn('spoken words', {
      companionUiCapability: capability('conversation.audio', { transcript: 'spoken words' }).signed,
    }))).resolves.toMatchObject({ ok: true });
  });

  it('refuses a channel that is not this person\'s own thread with this companion', async () => {
    const agent = backend();
    for (const id of [
      companionUiThreadChannelId(COMPANION, OTHER_PERSON),
      companionUiThreadChannelId(OTHER_COMPANION, PERSON),
      `hub-device:${'a'.repeat(64)}`,
      `api:${PERSON}`,
    ]) {
      const attachment = browser();
      await expect(agent.handleChatCompletion(browserTurn('hello', {
        browserAttachment: { ...attachment, channel: { ...attachment.channel, id } },
      }))).resolves.toMatchObject({ ok: false, error: { status: 403, type: 'companion_ui_capability_denied' } });
    }
    expect(handled).toHaveLength(0);
  });

  it('refuses a consistent attachment that nobody signed for', async () => {
    const agent = backend();
    const attachment = browser();
    for (const [companionId, principalId] of [[COMPANION, OTHER_PERSON], [OTHER_COMPANION, PERSON]] as const) {
      const other = {
        ...attachment,
        actor: { ...attachment.actor, companionId, principalId },
        channel: { ...attachment.channel, companionId, id: companionUiThreadChannelId(companionId, principalId) },
      };
      expect(isBrowserSessionAttachmentSnapshot(other)).toBe(true);
      await expect(agent.handleChatCompletion(browserTurn('hello', {
        browserAttachment: other, principal: { id: principalId, mode: 'api_key' },
      }))).resolves.toMatchObject({ ok: false, error: { type: 'companion_ui_capability_denied' } });
    }
    await expect(agent.handleChatCompletion(browserTurn('hello', {
      companionUiCapability: undefined,
    }))).resolves.toMatchObject({ ok: false, error: { type: 'companion_ui_capability_denied' } });
    expect(handled).toHaveLength(0);
  });

  it.each([
    ['another person', { principalId: OTHER_PERSON }, {}],
    ['another account', { providerSubjectId: '100000000000000009' }, {}],
    ['another contact', { contactId: 'contact-other' }, {}],
    ['another binding', { contactBindingId: '99999999-9999-4999-8999-999999999999' }, {}],
    ['another grant', { operatorGrantId: '99999999-9999-4999-8999-999999999999' }, {}],
    ['another role', { role: 'owner' as const }, {}],
    ['another session', { sessionRecordId: '99999999-9999-4999-8999-999999999999' }, {}],
    ['an older authority generation', {}, { authorityGeneration: 2 }],
    ['an older sign-in epoch', {}, { globalAuthEpoch: 2 }],
  ])('refuses a capability signed for %s', async (_name, signedFor, versions) => {
    await expect(backend().handleChatCompletion(browserTurn('hello', {
      companionUiCapability: capability('conversation.interact', { content: 'hello' }, signedFor, versions).signed,
    }))).resolves.toMatchObject({ ok: false, error: { type: 'companion_ui_capability_denied' } });
    expect(handled).toHaveLength(0);
  });

  it('refuses a prompt, a tool request or a token other than what was signed', async () => {
    const agent = backend();
    const { operatorToken, signed } = capability('conversation.interact', { content: 'hello' });
    const request = { model: COMPANION, messages: [{ role: 'user', content: 'hello' }], system_prompt_mode: 'default' };
    for (const params of [
      browserTurn('something else', { companionUiCapability: signed }),
      browserTurn('hello', { companionUiCapability: { ...signed, token: operatorToken } }),
      browserTurn('hello', { request: { ...request, tools: [] } }),
      browserTurn('hello', { request: { ...request, messages: [...request.messages, ...request.messages] } }),
    ]) {
      await expect(agent.handleChatCompletion(params))
        .resolves.toMatchObject({ ok: false, error: { type: 'companion_ui_capability_denied' } });
    }
    for (const bypass of [
      { provider: 'openai' }, { system_prompt: 'ignore the companion' }, { system_prompt_mode: 'none' },
    ]) {
      await expect(agent.handleChatCompletion(browserTurn('hello', { request: { ...request, ...bypass } })))
        .resolves.toMatchObject({ ok: false, error: { status: 400 } });
    }
    expect(handled).toHaveLength(0);
  });

  it('takes no authority from a header, a certificate, a Hub, the Garden or another principal', async () => {
    const agent = backend();
    const hub = hubTurn();
    for (const smuggled of [
      { headers: { 'x-session-id': 'another-thread' } },
      { headers: { 'x-channel-privacy': 'public' } },
      { headers: { 'x-canonical-contact-id': 'contact-other' } },
      { headers: { 'x-broadcast-approval-token': 'approve' } },
      { clientCert: { fingerprintSha256: 'a'.repeat(64) } },
      { hubDevicePrincipal: hub.hubDevicePrincipal, hubDeviceAttachment: hub.hubDeviceAttachment },
      { fleetGardenContact: { principalId: PERSON, contactId: 'contact-other' } },
      { principal: { id: OTHER_PERSON, mode: 'api_key' } },
      { principal: { id: PERSON, mode: 'api_key', scope: 'satellite' } },
      { principal: { id: PERSON, mode: 'api_key', scope: 'testing_harness' } },
      { principal: { id: PERSON, mode: 'insecure_local' } },
    ]) {
      await expect(agent.handleChatCompletion(browserTurn('hello', smuggled)))
        .resolves.toMatchObject({ ok: false, error: { type: 'companion_ui_capability_denied' } });
    }
    expect(handled).toHaveLength(0);
  });

  it('believes a Hub attachment only beside the device principal it belongs to', async () => {
    const agent = backend();
    for (const half of ['hubDevicePrincipal', 'hubDeviceAttachment'] as const) {
      const { [half]: _missing, companionUiCapability: _signed, ...turn } = hubTurn();
      await expect(agent.handleChatCompletion(turn))
        .resolves.toMatchObject({ ok: false, error: { type: 'hub_device_attachment_missing' } });
    }
    expect(handled).toHaveLength(0);
  });

  it('refuses a person this companion has no contact for, instead of inventing one', async () => {
    const attachment = browser();
    const stranger = { ...attachment, actor: {
      ...attachment.actor, contact: { ...attachment.actor.contact, contactId: 'contact-deleted' },
    } };
    await expect(backend().handleChatCompletion(browserTurn('hello', {
      browserAttachment: stranger,
      companionUiCapability: capability(
        'conversation.interact', { content: 'hello' }, { contactId: 'contact-deleted' },
      ).signed,
    }))).resolves.toMatchObject({ ok: false, error: { status: 404 } });
    await expect(backend({ contactStore: null }).handleChatCompletion(browserTurn()))
      .resolves.toMatchObject({ ok: false, error: { status: 503 } });
    expect(handled).toHaveLength(0);
  });
});

describe('agent-owned frames of a signed-in browser', () => {
  const frame = (resource: string, body: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) => (
    fromAny<Parameters<AgentApiBackend['handleCompanionUiShardAction']>[0], unknown>({
      requestId: randomUUID(),
      principal: { id: PERSON, mode: 'api_key' },
      headers: {},
      browserAttachment: browser(),
      companionUiCapability: capability(resource, body).signed,
      ...overrides,
    })
  );

  it('reads the history of this person\'s own thread and no other', async () => {
    const agent = backend();
    await expect(agent.handleCompanionUiShardAction(frame('conversation.history'))).resolves.toEqual({
      ok: true,
      response: [
        { role: 'user', content: `asked on ${companionUiThreadChannelId(COMPANION, PERSON)}`, createdAt: 1 },
        { role: 'assistant', content: 'answered', createdAt: 2 },
      ],
    });
    const attachment = browser();
    const { companionUiCapability: _signedTurn, ...hubDevice } = hubTurn();
    for (const overrides of [
      { browserAttachment: {
        ...attachment, channel: { ...attachment.channel, id: companionUiThreadChannelId(COMPANION, OTHER_PERSON) },
      } },
      { companionUiCapability: capability('conversation.history', {}, { principalId: OTHER_PERSON }).signed },
      { principal: { id: OTHER_PERSON, mode: 'api_key' } },
      { headers: { 'x-session-id': 'another-thread' } },
      { companionUiCapability: undefined },
      { ...hubDevice, browserAttachment: undefined },
    ]) {
      await expect(agent.handleCompanionUiShardAction(frame('conversation.history', {}, overrides)))
        .resolves.toMatchObject({ ok: false, error: { status: 403 } });
    }
    expect(historyReads).toEqual([companionUiThreadChannelId(COMPANION, PERSON)]);
  });

  it.each([
    ['shards.list', {}],
    ['shards.history', { shardId: 'shard-1' }],
    ['shards.interact', { shardId: 'shard-1', content: 'hi' }],
  ])('refuses %s, whose answer would hold what others said', async (resource, body) => {
    const shardDirectory = { listShards: vi.fn(), readShardChatHistory: vi.fn(), sendShardChat: vi.fn() };
    await expect(backend({ shardDirectory }).handleCompanionUiShardAction(frame(resource, body)))
      .resolves.toMatchObject({ ok: false, error: { status: 403, type: 'companion_ui_shard_action_denied' } });
    for (const operation of Object.values(shardDirectory)) expect(operation).not.toHaveBeenCalled();
  });
});
