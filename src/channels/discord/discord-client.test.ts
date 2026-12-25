import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Client } from 'discord.js';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { DiscordEvidenceAuthorityChange } from '../../boundary/fleet-auth/discord-evidence-types.js';
import type { SubstrateMessage } from '../../shared/contracts/runtime.js';
import { EventBus } from '../../shared/event-bus.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { DiscordAdapter } from './adapter.js';

// The adapter on the installed discord.js, against a small Discord on this
// machine. adapter.test.ts mocks the library, so only this notices when an
// update changes what the library sends or how it reads what Discord sends.

const BOT = { id: '100000000000000001', username: 'companion', discriminator: '0', global_name: 'Companion', avatar: null, bot: true };
const PERSON = { id: '100000000000000002', username: 'person', discriminator: '0', global_name: 'Person', avatar: null };
const GUILD_ID = '100000000000000003';
const LEFT_GUILD_ID = '100000000000000004';
const TEXT_CHANNEL_ID = '100000000000000005';
const DM_CHANNEL_ID = '100000000000000006';
const SENT_MESSAGE_ID = '200000000000000001';
const TIMESTAMP = '2026-01-01T00:00:00.000Z';
const INVALID_SEQUENCE = 4007;

function guild(id: string) {
  return {
    id,
    name: `guild ${id}`,
    owner_id: '100000000000000099',
    roles: [{ id, name: '@everyone', colors: { primary_color: 0 }, position: 0, permissions: '1024', flags: 0 }],
    channels: id === GUILD_ID
      ? [{ id: TEXT_CHANNEL_ID, type: 0, name: 'general', position: 0, permission_overwrites: [] }]
      : [],
    members: [{ user: BOT, roles: [], joined_at: TIMESTAMP, flags: 0 }],
    emojis: [],
    features: [],
  };
}

function message(id: string, channelId: string, author: object, extra: object) {
  return {
    id, channel_id: channelId, author, content: '', timestamp: TIMESTAMP, type: 0,
    mentions: [], mention_roles: [], mention_everyone: false, attachments: [], embeds: [],
    ...extra,
  };
}

interface RestCall {
  route: string;
  contentType: string;
  body: string;
}

/** The part of Discord the adapter talks to: the REST API and one gateway shard. */
class LocalDiscord {
  readonly calls: RestCall[] = [];
  guildIds = [GUILD_ID];
  identifies = 0;
  private socket: WebSocket | null = null;
  private sequence = 0;
  private readonly gateway: WebSocketServer;

  private constructor(private readonly server: Server) {
    this.gateway = new WebSocketServer({ server });
    this.gateway.on('connection', socket => {
      this.socket = socket;
      socket.on('message', (raw: Buffer) => { this.onGatewayPacket(JSON.parse(raw.toString()) as { op: number }); });
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }));
    });
    server.on('request', (request, response) => {
      const parts: Buffer[] = [];
      request.on('data', (part: Buffer) => { parts.push(part); });
      request.on('end', () => {
        const call = {
          route: `${request.method} ${request.url!.replace('/v10', '')}`,
          contentType: request.headers['content-type'] ?? '',
          body: Buffer.concat(parts).toString(),
        };
        this.calls.push(call);
        const [status, body] = this.answer(call.route);
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(body && JSON.stringify(body));
      });
    });
  }

  static async start(): Promise<LocalDiscord> {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return new LocalDiscord(server);
  }

  get host(): string {
    return `127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  dispatch(type: string, data: object): void {
    this.sequence += 1;
    this.socket!.send(JSON.stringify({ op: 0, t: type, s: this.sequence, d: data }));
  }

  /** Ends the gateway session in the way that makes the client identify again. */
  endSession(): void {
    this.socket!.close(INVALID_SEQUENCE);
  }

  async close(): Promise<void> {
    this.gateway.close();
    this.server.closeAllConnections();
    await new Promise(resolve => { this.server.close(resolve); });
  }

  private onGatewayPacket(packet: { op: number }): void {
    if (packet.op === 1) this.socket!.send(JSON.stringify({ op: 11 }));
    if (packet.op !== 2) return;
    this.identifies += 1;
    this.dispatch('READY', {
      v: 10,
      user: BOT,
      session_id: `session-${this.identifies}`,
      resume_gateway_url: `ws://${this.host}`,
      application: { id: BOT.id, flags: 0 },
      guilds: this.guildIds.map(id => ({ id, unavailable: true })),
    });
    for (const id of this.guildIds) this.dispatch('GUILD_CREATE', guild(id));
  }

  private answer(route: string): [status: number, body?: object] {
    const home = guild(GUILD_ID);
    switch (route) {
      case 'GET /gateway/bot':
        return [200, {
          url: `ws://${this.host}`,
          shards: 1,
          session_start_limit: { total: 1_000, remaining: 999, reset_after: 0, max_concurrency: 1 },
        }];
      case `GET /guilds/${GUILD_ID}/roles`:
        return [200, home.roles];
      case `GET /guilds/${GUILD_ID}/members/${BOT.id}`:
        return [200, home.members[0]];
      case `GET /guilds/${GUILD_ID}/members/${PERSON.id}`:
        return [404, { code: 10_007, message: 'Unknown Member' }];
      case `POST /channels/${DM_CHANNEL_ID}/messages`:
        return [200, message(SENT_MESSAGE_ID, DM_CHANNEL_ID, BOT, {})];
      case `POST /channels/${TEXT_CHANNEL_ID}/messages`:
        return [200, message(SENT_MESSAGE_ID, TEXT_CHANNEL_ID, BOT, {})];
      default:
        return [204];
    }
  }
}

describe('DiscordAdapter on the installed discord.js', () => {
  let discord: LocalDiscord;
  let adapter: DiscordAdapter;

  beforeEach(async () => {
    discord = await LocalDiscord.start();
    adapter = new DiscordAdapter(
      fromPartial<SubstrateConfig>({ discordToken: 'local-token', sttProvider: 'disabled', ttsProvider: 'disabled' }),
      new EventBus(),
      { enableDiscordEvidenceLifecycle: true },
    );
    (adapter as unknown as { client: Client }).client.rest.options.api = `http://${discord.host}`;
  });

  afterEach(async () => {
    await adapter.stop();
    await discord.close();
  });

  async function start(): Promise<void> {
    await adapter.init();
    await adapter.start();
    await vi.waitFor(() => { expect(adapter.isConnected()).toBe(true); });
  }

  async function callTo(route: string): Promise<RestCall> {
    return await vi.waitFor(() => {
      const call = discord.calls.find(candidate => candidate.route.startsWith(route));
      expect(call, route).toBeDefined();
      return call!;
    });
  }

  it('answers a direct message from a channel it has not seen before', async () => {
    const received: SubstrateMessage[] = [];
    adapter.onMessage(async incoming => {
      received.push(incoming);
      return {
        content: 'hello back',
        channelId: incoming.channelId,
        metadata: { model: 'test', inputTokens: 0, outputTokens: 0, durationMs: 0 },
      };
    });
    await start();

    discord.dispatch('MESSAGE_CREATE', message('300000000000000001', DM_CHANNEL_ID, PERSON, {
      channel_type: 1,
      content: 'hello',
      attachments: [{
        id: '400000000000000001',
        filename: 'photo.png',
        content_type: 'image/png',
        size: 10,
        flags: 8, // spoiler
        url: 'https://cdn.discordapp.com/photo.png',
        proxy_url: 'https://media.discordapp.net/photo.png',
      }],
    }));

    const reply = await callTo(`POST /channels/${DM_CHANNEL_ID}/messages`);
    expect(JSON.parse(reply.body)).toMatchObject({ content: 'hello back' });
    expect(received).toEqual([expect.objectContaining({
      content: 'hello',
      authorId: PERSON.id,
      attachments: [{ url: 'https://cdn.discordapp.com/photo.png', contentType: 'image/png', name: 'photo.png' }],
    })]);
  });

  it('uploads a file', async () => {
    await start();
    // Node's own fetch leaves its dispatcher where discord.js looks for one.
    await fetch(`http://${discord.host}`);

    await adapter.outbound.sendMedia!({ channelId: TEXT_CHANNEL_ID }, fromPartial({
      name: 'note.txt',
      dataBase64: Buffer.from('file body').toString('base64'),
    }));

    const upload = await callTo(`POST /channels/${TEXT_CHANNEL_ID}/messages`);
    expect(upload.contentType).toMatch(/^multipart\/form-data; boundary=/u);
    expect(upload.body).toContain('filename="note.txt"');
    expect(upload.body).toContain('file body');
  });

  it('takes the answer to a clarification from the pressed button', async () => {
    await start();
    const answer = adapter.outbound.deliverClarification!(
      { id: 'question-1', question: 'Tea or coffee?', choices: ['tea', 'coffee'] },
      TEXT_CHANNEL_ID,
      5_000,
      PERSON.id,
    );
    const question = await callTo(`POST /channels/${TEXT_CHANNEL_ID}/messages`);
    const { components } = JSON.parse(question.body) as { components: { components: { custom_id: string }[] }[] };
    // The adapter listens for the button once it has read the answer to its POST.
    const { client } = adapter as unknown as { client: Client };
    await vi.waitFor(() => { expect(client.listenerCount('interactionCreate')).toBe(1); });

    discord.dispatch('INTERACTION_CREATE', {
      id: '500000000000000001',
      application_id: BOT.id,
      type: 3,
      token: 'interaction-token',
      guild_id: GUILD_ID,
      channel: { id: TEXT_CHANNEL_ID, type: 0 },
      member: { user: PERSON, roles: [], joined_at: TIMESTAMP, permissions: '0', flags: 0 },
      message: message(SENT_MESSAGE_ID, TEXT_CHANNEL_ID, BOT, { components }),
      data: { component_type: 2, custom_id: components[0]!.components[1]!.custom_id },
      entitlements: [],
      authorizing_integration_owners: {},
    });

    expect(JSON.stringify(await answer)).toContain('"selectedChoice":"coffee"');
    const update = await callTo('POST /interactions/');
    expect(JSON.parse(update.body)).toMatchObject({
      type: 7,
      data: { components: [{ components: [{ disabled: true }, { disabled: true }] }] },
    });
  });

  it('knows from the API error code that a person is not in the guild', async () => {
    await start();
    await expect(adapter.discordEvidence.observeDiscordEvidence({
      providerSubjectId: PERSON.id,
      targets: [{ guildId: GUILD_ID }],
    })).resolves.toMatchObject({
      status: 'observed',
      targets: [{ status: 'membership_removed', guildId: GUILD_ID }],
    });
  });

  it('reports a guild the bot was removed from while it was disconnected', async () => {
    discord.guildIds = [GUILD_ID, LEFT_GUILD_ID];
    await start();
    const changes: DiscordEvidenceAuthorityChange[] = [];
    adapter.discordEvidence.subscribeDiscordEvidenceLifecycle(change => { changes.push(change); });

    discord.guildIds = [GUILD_ID];
    discord.endSession();
    // discord.js waits five seconds between two identifies.
    await vi.waitFor(() => { expect(changes).toContainEqual({ kind: 'ready' }); }, { timeout: 15_000 });

    expect(discord.identifies).toBe(2);
    expect(changes).toContainEqual({ kind: 'observer', availability: 'unavailable', guildId: LEFT_GUILD_ID });
    expect(changes).not.toContainEqual({ kind: 'observer', availability: 'unavailable', guildId: GUILD_ID });
  }, 20_000);
});
