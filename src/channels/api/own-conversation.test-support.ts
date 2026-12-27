import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import { vi } from 'vitest';
import { companionUiDeviceFreeCeiling } from '../../boundary/fleet-auth/companion-ui-action.js';
import { CompanionUiFrameDispatcher } from '../../boundary/gateway/companion-ui-dispatch.js';
import type { ContactStorePort } from '../../core/contacts/contact-store-port.js';
import { CompanionBody } from '../../core/embodiment/body.js';
import { createEmbodyTool } from '../../core/embodiment/embody-tool.js';
import { UserContinuityStore } from '../../core/session/continuity.js';
import type { SessionEntry } from '../../core/session/types.js';
import type { SessionStoreOptions } from '../../persistence/sessions/store.js';
import { companionUiThreadChannelId } from '../../shared/contracts/browser-session-attachment.js';
import { EventBus } from '../../shared/event-bus.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { FakePostgresPool } from '../../test-support/fake-postgres-contact-pool.js';
import { InMemoryTranscriptProjection } from '../../test-support/in-memory-transcript-projection.js';
import { createTestPostgresContactStore } from '../../test-support/postgres-contact-store.js';
import { captureWire, type WireReply } from '../../test-support/reasoning-wire.js';
import { deriveApiKeyPrincipalId } from '../backplane/http/auth.js';
import { DiscordAdapter } from '../discord/adapter.js';
import { createSignedInPages, type SignedInPerson } from './__tests__/signed-in-person.js';
import { createApiTurnHarness } from './agent-backend.test-support.js';
import type { ApiCompanionUiShardAction, ApiRuntimeChatRequest } from './types.js';

export const COMPANION = createCompanionId('11111111-1111-4111-8111-111111111111');
export const ROBIN_ON_DISCORD = '100000000000000001';
export const ROBIN_SIGNED_IN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const ROBINS_MESSAGES = '200000000000000002';
export const ROBINS_THREAD = companionUiThreadChannelId(COMPANION, ROBIN_SIGNED_IN);
/** Mirror notes are off by default; the owner turns them on per platform. */
export const MIRROR_NOTES: Partial<SubstrateConfig> = {
  sessionMirrorEnabled: true,
  sessionMirrorChannelOverrides: { discord: true, 'companion-ui-thread': true },
};

export interface DiscordMessageOptions {
  channelId?: string;
  authorId?: string;
  authorName?: string;
  /** A message in a server room; absent for private messages. */
  guildId?: string;
}

type AppFrame = Parameters<CompanionUiFrameDispatcher['dispatch']>[0];

export interface TwoChannelWorld {
  harness: ReturnType<typeof createApiTurnHarness>;
  contacts: ContactStorePort;
  contactPool: FakePostgresPool;
  projection: InMemoryTranscriptProjection;
  robin: SignedInPerson;
  /** Every request the model got, in order. */
  wire: Array<Record<string, unknown>>;
  /** What the model says next; asked for several times, one after the other. */
  replyWith(reply: Partial<WireReply>): void;
  onDiscord(content: string, options?: DiscordMessageOptions): Promise<void>;
  inTheApp(
    resource: string,
    body: Record<string, unknown>,
    options?: { person?: SignedInPerson } & Partial<Pick<AppFrame, 'signal' | 'page'>>,
  ): Promise<unknown>;
  /** The Garden's Presence page opened with the installation's key instead of a sign-in. */
  byOperatorKey(content: string): Promise<unknown>;
  stored(channelId: string): SessionEntry[];
  dispose(): void;
}

async function createDatabases(
  trust: 'trusted' | 'regular' | undefined,
): Promise<Pick<TwoChannelWorld, 'contacts' | 'contactPool' | 'projection'>> {
  const { store: contacts, pool: contactPool } = await createTestPostgresContactStore(
    trust ? undefined : ROBIN_ON_DISCORD,
  );
  return { contacts, contactPool, projection: new InMemoryTranscriptProjection() };
}

/**
 * Robin talks to the companion in private messages on Discord and in the app, each through its real
 * way in: the Discord adapter's message handler, and the gateway's dispatcher with a signed browser
 * frame. Only the network, the Discord client and the databases are stand-ins.
 */
export async function createTwoChannelWorld(options: {
  config?: Partial<SubstrateConfig>;
  /** Robin is the owner (`primary`) unless the test gives another trust. */
  trust?: 'trusted' | 'regular';
  sessionStore?: SessionStoreOptions;
  /** The same installation after a restart: its databases and files are still there. */
  restartOf?: TwoChannelWorld;
} = {}): Promise<TwoChannelWorld> {
  const { contacts, contactPool, projection } = options.restartOf ?? await createDatabases(options.trust);
  const contact = await contacts.resolveChannelIdentity('discord', ROBIN_ON_DISCORD, 'Robin');
  if (options.trust) await contacts.setTrustLevel(contact.id, options.trust);
  const robin: SignedInPerson = {
    principalId: ROBIN_SIGNED_IN, discordUserId: ROBIN_ON_DISCORD, contactId: contact.id,
  };

  const pages = createSignedInPages(COMPANION);
  const config = {
    ...options.config,
    ...(options.restartOf ? { dataDir: options.restartOf.harness.dataDir } : {}),
  };
  const harness = createApiTurnHarness({
    companionId: COMPANION,
    requestCapabilityVerifier: pages.verifier,
    contactStore: contacts,
    sight: fromPartial({ look: vi.fn(), forget: vi.fn() }),
  }, { config, sessionStore: { transcriptProjection: projection, ...options.sessionStore } });
  harness.agent.contactStore = contacts;
  harness.sessionManager.continuityStore = new UserContinuityStore(join(harness.dataDir, 'continuity'));
  harness.agent.registerTool(createEmbodyTool({
    body: new CompanionBody(harness.eventBus), motions: { list: () => [] }, screens: async () => 1,
  }), 'core');

  const nextReplies: Array<Partial<WireReply>> = [];
  const wire = captureWire({
    reply: () => ({ content: 'I hear you.', promptTokens: 3, completionTokens: 1, ...nextReplies.shift() }),
  });

  const discord = new DiscordAdapter(fromPartial({
    ttsProvider: 'disabled', sttProvider: 'disabled', discordToken: 'unused', characterName: 'Test Companion',
    modelRoster: {}, discordTriggerWords: [], discordTriggerReactions: [],
  }), new EventBus());
  await discord.init();
  discord.onMessage(async message => {
    if (message.routing?.responseMode !== 'observe') return await harness.agent.handleMessage(message);
    await harness.agent.observeMessage(message);
    return fromPartial({ content: '', channelId: message.channelId, metadata: {} });
  });

  const dispatcher = new CompanionUiFrameDispatcher({
    runtime: fromPartial({
      handleCompanionUiShardAction: (_companionId: string, input: ApiCompanionUiShardAction) => (
        harness.backend.handleCompanionUiShardAction({ ...input, requestId: input.companionUiCapability.requestId })
      ),
      handleChatCompletion: (request: ApiRuntimeChatRequest) => harness.backend.runChatCompletion(request),
    }),
    gateway: fromPartial({}),
  });
  const page = { heard: true, seen: true };
  let messageId = 300000000000000000n;

  return {
    harness, contacts, contactPool, projection, robin, wire,
    replyWith(reply) { nextReplies.push(reply); },
    async onDiscord(content, { channelId = ROBINS_MESSAGES, authorId = ROBIN_ON_DISCORD, authorName = 'Robin', guildId } = {}) {
      messageId += 1n;
      await fromAny<{ onDiscordMessage(message: unknown): Promise<void> }, unknown>(discord).onDiscordMessage({
        id: String(messageId), channelId, content, createdAt: new Date(),
        guild: guildId ? { id: guildId } : null,
        author: { id: authorId, username: authorName.toLowerCase(), displayName: authorName, bot: false },
        channel: {
          isTextBased: () => true, isThread: () => false, parentId: null,
          messages: { fetch: async () => new Map() },
          sendTyping: async () => undefined,
          send: async () => ({ edit: async () => undefined, delete: async () => undefined }),
        },
        mentions: { has: () => guildId !== undefined, users: new Map(), repliedUser: null },
        attachments: new Map(), reference: null,
        reply: async () => undefined,
      });
    },
    async inTheApp(resource, body, { person = robin, ...frame } = {}) {
      const { compiled, signed } = pages.sign(person, resource, body);
      return await dispatcher.dispatch({
        attachment: pages.attachment(person), compiled, childAssertion: { ...signed, target: compiled.target },
        interrupt: () => false, page, ...frame,
      });
    },
    async byOperatorKey(content) {
      return await dispatcher.dispatchOperatorKey({
        principal: { id: deriveApiKeyPrincipalId('operator-key'), mode: 'api_key' },
        companionId: COMPANION,
        physicalCeiling: companionUiDeviceFreeCeiling({ hears: true, speaks: false }),
        rawBody: Buffer.from(JSON.stringify({
          schemaVersion: 1, requestId: 'garden-chosen-id', action: 'companion.interact',
          resource: 'conversation.interact', body: { content },
        })),
        interrupt: () => false, page,
      });
    },
    stored: channelId => harness.sessionStore.getRecent(channelId, 200),
    dispose() {
      vi.unstubAllGlobals();
      harness.dispose();
    },
  };
}

/** A line of an earlier day, in a file of its own. The search index takes it in at the next start. */
export function writeOldLine(
  world: TwoChannelWorld,
  day: string,
  line: Pick<SessionEntry, 'channelId' | 'content' | 'authorId' | 'channelVisibility'>,
): void {
  const file = join(world.harness.dataDir, `${day.replaceAll('-', '')}_robin_user_111111.jsonl`);
  writeFileSync(file, `${JSON.stringify({
    type: 'message', id: 1, role: 'user', authorName: 'Robin', timestamp: Date.parse(day), ...line,
  })}\n`);
}

/** What the model was given as the conversation, oldest first, without the time in front of a line. */
export function conversationOf(request: Record<string, unknown> | undefined): Array<[role: string, text: string]> {
  const messages = (request?.messages ?? []) as Array<{ role: string; content: unknown }>;
  return messages
    .filter(message => message.role !== 'system')
    .map(message => {
      const text = typeof message.content === 'string'
        ? message.content
        : (message.content as Array<{ text?: string }> | null ?? []).map(part => part.text ?? '').join('');
      return [message.role, text.replace(/^\[\w{3} \d\d-\d\d-\d\d \d\d:\d\d\] /u, '')];
    });
}
