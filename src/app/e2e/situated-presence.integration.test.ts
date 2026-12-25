import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fromAny } from '@total-typescript/shoehorn';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { GatewayApiRuntime } from '../../channels/api/gateway-runtime.js';
import { ApiServer } from '../../channels/api/server.js';
import { handleCompanionTouchStimulus } from '../../channels/api/server/companion-touch-stimulus-route.js';
import {
  principalFromApiKeyToken,
  principalFromSatelliteApiKeyToken,
  type ApiAuthPrincipal,
} from '../../channels/backplane/http/auth.js';
import {
  loadSatelliteRegistryConfig,
  SATELLITE_CLAIM_HEADERS,
} from '../../channels/backplane/satellite-registry.js';
import type { AdminAuditHistoryData } from '../../operator/garden/types.js';
import type { AdminSessionMessagesData } from '../../operator/garden/services/types/sessions.js';
import { EventBus } from '../../shared/event-bus.js';
import {
  PGVECTOR_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { createIcpCertificationFixture, type IcpCertificationFixture } from './icp-certification/fixture.js';
import {
  startIdlePurityRuntimeHarness,
  type IdlePurityRuntimeHarness,
} from './idle-purity-certification/runtime-harness.js';

/**
 * Where a companion is, as its stored turns and its operator see it. This runs
 * the production agent process (`src/app/agent/main.ts`) against a real gateway
 * server and Postgres. Chat enters where the HTTP API hands it over, a touch
 * and a presence observation enter through their own routes, and what was
 * stored is read back over the Garden routes of whichever agent is running.
 *
 * psfn-framework-ok7rb: a plain chat turn has no device and no room of its
 * own, so the room it is stored with is the virtual twin of the last physical
 * room the companion was in. The shakedown reported such turns stored without
 * any room.
 *
 * psfn-framework-s2vkl: the shakedown reported presence observations that were
 * answered with 202 and then left no trace.
 */

const TIMEOUT_MS = 120_000;

const PLACES = {
  schemaVersion: 1,
  sites: [
    { siteId: 'home', displayName: 'Home', kind: 'physical' },
    { siteId: 'mindspace', displayName: 'Mindspace', kind: 'virtual' },
  ],
  places: [
    { placeId: 'studio', siteId: 'home', displayName: 'Studio', kind: 'physical', affordances: [] },
    { placeId: 'hall', siteId: 'home', displayName: 'Hall', kind: 'physical', affordances: [] },
    {
      placeId: 'studio_twin',
      siteId: 'mindspace',
      displayName: 'Shared Studio',
      kind: 'virtual',
      mirrorsPlaceId: 'studio',
      affordances: [],
    },
  ],
};

const OPERATOR_KEY = 'presence-test-operator-key-5c21e7f04b9d';
const STUDIO_DISPLAY_KEY = 'presence-test-studio-display-key-17fd0b52';
const PHONE_KEY = 'presence-test-phone-key-83c4d6e2af05';
const OPERATOR = principalFromApiKeyToken(OPERATOR_KEY);
const STUDIO_DISPLAY = principalFromSatelliteApiKeyToken(STUDIO_DISPLAY_KEY);
const PHONE = principalFromSatelliteApiKeyToken(PHONE_KEY);

function satellite(input: {
  satelliteId: string;
  displayName: string;
  principal: ApiAuthPrincipal;
  capabilities: string[];
  placeId?: string;
}) {
  return {
    satelliteId: input.satelliteId,
    displayName: input.displayName,
    mobility: input.placeId ? 'static' : 'mobile',
    ...(input.placeId ? { placeId: input.placeId } : {}),
    endpoints: [{
      endpointId: 'main',
      displayName: `${input.displayName} App`,
      claimTypes: ['companion-app'],
      promptChannelType: 'voice_satellite',
      auth: { mode: 'api_key', apiKeyPrincipalIds: [input.principal.id] },
      defaultIdentity: {
        authorId: 'primary-user',
        authorName: 'Primary User',
        canonicalContactId: 'contact-primary-user',
        channelPrivacy: 'private',
      },
      maxCapabilities: input.capabilities,
      telemetryScopes: ['presence'],
    }],
  };
}

const SATELLITES = {
  schemaVersion: 1,
  enabled: true,
  satellites: [
    satellite({
      satelliteId: 'studio-display',
      displayName: 'Studio Display',
      principal: STUDIO_DISPLAY,
      capabilities: ['text'],
      placeId: 'studio',
    }),
    satellite({
      satelliteId: 'phone',
      displayName: 'Phone',
      principal: PHONE,
      capabilities: ['text', 'touch'],
    }),
  ],
};

let postgres: PostgresTestHarness | null = null;
let fixture: IcpCertificationFixture | null = null;
let runtime: IdlePurityRuntimeHarness | null = null;
let http: ApiServer | null = null;

beforeAll(async () => {
  postgres = await startPostgresTestHarness({ image: PGVECTOR_POSTGRES_TEST_IMAGE });
}, TIMEOUT_MS);

afterEach(async () => {
  try {
    await http?.stop();
    await runtime?.stop();
  } finally {
    http = null;
    runtime = null;
    fixture?.cleanup();
    fixture = null;
  }
}, TIMEOUT_MS);

afterAll(async () => {
  await postgres?.stop();
}, TIMEOUT_MS);

async function startCompanion() {
  if (!postgres) throw new Error('Postgres test harness is unavailable');
  const { databaseUrl } = await postgres.createDatabase();
  const files = createIcpCertificationFixture({ databaseUrl, topology: 'single_companion' });
  fixture = files;
  writeFileSync(join(files.systemDataDir, 'places.json'), JSON.stringify(PLACES));
  writeFileSync(join(files.systemDataDir, 'satellites.json'), JSON.stringify(SATELLITES));
  const registry = loadSatelliteRegistryConfig(files.systemDataDir);
  const live = await startIdlePurityRuntimeHarness({ databaseUrl, fixture: files });
  runtime = live;
  const api = new GatewayApiRuntime(live.gateway, { satelliteRegistryProvider: () => registry });

  /** The situated-presence sections stored with the turn that carries `text`. */
  const storedPresence = async (channelId: string, text: string): Promise<string[]> => (
    // The reply leaves the agent before its turn record is written.
    await vi.waitFor(async () => {
      const page = await live.readAdminJson(
        `/api/admin/sessions/${encodeURIComponent(channelId)}`,
      ) as AdminSessionMessagesData;
      const record = page.turns.find(turn => turn.record.userMessage.content === text)?.record;
      if (record?.status !== 'completed') throw new Error(`No completed turn is stored for "${text}"`);
      return (record.observability?.snapshot?.promptContext?.runtimeContextSections ?? [])
        .filter(section => section.id === 'runtime_situated_presence')
        .map(section => section.content);
    }, { timeout: 10_000, interval: 50 })
  );

  const say = async (
    text: string,
    principal: ApiAuthPrincipal = OPERATOR,
    headers: Record<string, string> = {},
  ): Promise<{ channelId: string; presence: string[]; prompt: string }> => {
    const result = await api.handleChatCompletion({
      request: { model: 'companion', messages: [{ role: 'user', content: text }] },
      principal,
      headers,
    });
    if (!result.ok) throw new Error(`Chat turn failed: ${result.error.type}`);
    const { channelId } = result.response;
    const prompt = live.modelPrompts.find(sent => sent.includes(text));
    if (!prompt) throw new Error(`No prompt carried "${text}"`);
    return { channelId, presence: await storedPresence(channelId, text), prompt };
  };

  const atTheStudioDisplay = {
    [SATELLITE_CLAIM_HEADERS.claimType]: 'companion-app',
    [SATELLITE_CLAIM_HEADERS.satelliteId]: 'studio-display',
    [SATELLITE_CLAIM_HEADERS.endpointId]: 'main',
    [SATELLITE_CLAIM_HEADERS.sessionId]: 'easel',
  };
  const sayInTheStudio = async (text: string) => await say(text, STUDIO_DISPLAY, atTheStudioDisplay);

  const headpatFromPhone = async (): Promise<void> => {
    const body = JSON.stringify({
      satelliteId: 'phone',
      endpointId: 'main',
      claimType: 'companion-app',
      sessionId: 'pocket',
      deviceId: 'phone-1',
      kind: 'headpat',
      region: 'head',
      count: 1,
      durationMs: 0,
      responseMode: 'respond',
    });
    const delivered: string[] = [];
    await handleCompanionTouchStimulus({
      req: fromAny<IncomingMessage, unknown>(Object.assign(Readable.from([body]), { headers: {} })),
      res: fromAny<ServerResponse, unknown>({ setHeader() {}, writeHead() {}, end() {} }),
      principal: PHONE,
      registry,
      companionId: files.companions[0].companionId,
      deps: {
        stimuli: {
          submit: async (message) => {
            const reply = await live.gateway.requestAgentVoiceStream(message);
            delivered.push(reply.content);
            return { status: 'accepted' };
          },
        },
      },
    });
    expect(delivered).toEqual([expect.stringMatching(/\S/u)]);
  };

  /** A satellite reports an observation over `POST /v1/telemetry/ingest`. */
  const report = async (
    satelliteId: string,
    apiKey: string,
    payload: Record<string, unknown>,
    channelId?: string,
  ) => {
    http ??= await startApiServer(api, files.companions[0].companionId);
    const address = fromAny<{ server: { address(): { port: number } } }, unknown>(http).server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/telemetry/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: satelliteId,
        eventType: 'external.telemetry.status',
        timestamp: new Date().toISOString(),
        nonce: `observation-${randomUUID()}`,
        scope: 'presence',
        payload,
        ...(channelId ? { channelId } : {}),
      }),
    });
    const body = await response.json() as { id?: string; error?: { type: string } };
    return { status: response.status, id: body.id, refusal: body.error?.type };
  };

  /** Garden audit entries that name the ingested telemetry event. */
  const auditedTelemetry = async (): Promise<string[]> => {
    const history = await live.readAdminJson(
      '/api/admin/audit/history?source=garden&query=eventId',
    ) as AdminAuditHistoryData;
    return history.entries.map(entry => entry.details ?? '');
  };

  return {
    restart: live.restartAgent, say, sayInTheStudio, storedPresence, headpatFromPhone,
    report, auditedTelemetry,
  };
}

async function startApiServer(api: GatewayApiRuntime, companionId: string): Promise<ApiServer> {
  const server = new ApiServer({
    port: 0,
    host: '127.0.0.1',
    companionId,
    agentLoop: fromAny({}),
    eventBus: new EventBus(),
    sessionManager: fromAny({}),
    runtime: api,
    apiKey: OPERATOR_KEY,
    satelliteApiKeys: [STUDIO_DISPLAY_KEY, PHONE_KEY],
  });
  await server.start();
  return server;
}

const STUDIO_TWIN = expect.stringContaining('Shared mindspace: Shared Studio (virtual twin of Studio)');

describe('situated presence of a plain chat turn', () => {
  it('names the twin of the last physical room, across restarts and a phone touch (ok7rb)', async () => {
    const { restart, say, sayInTheStudio, storedPresence, headpatFromPhone } = await startCompanion();

    // No physical room is known yet: the turn is stored without one.
    expect((await say('Good morning.')).presence).toEqual([]);

    expect((await sayInTheStudio('Look at this sketch.')).presence)
      .toEqual([expect.stringContaining('Here: Studio (physical place)')]);

    await restart();
    const afterRestart = await say('How was the afternoon?');
    expect(afterRestart.presence).toEqual([STUDIO_TWIN]);

    // A touch names the phone, not a room, so it moves nobody.
    await headpatFromPhone();
    const afterTouch = await say('That was me.');
    expect(afterTouch.presence).toEqual([STUDIO_TWIN]);

    await restart();
    await expect(storedPresence(afterRestart.channelId, 'How was the afternoon?'))
      .resolves.toEqual(afterRestart.presence);
    await expect(storedPresence(afterTouch.channelId, 'That was me.'))
      .resolves.toEqual(afterTouch.presence);
  }, TIMEOUT_MS);
});

describe('a presence observation', () => {
  it('reaches the conversation of its satellite, or is refused with a reason (s2vkl)', async () => {
    const { say, sayInTheStudio, report, auditedTelemetry } = await startCompanion();
    const note = '[Presence] Someone is present in the Studio.';
    const studio = await sayInTheStudio('Look at this sketch.');
    expect(studio.prompt).not.toContain(note);

    const observed = await report('studio-display', STUDIO_DISPLAY_KEY, { present: true }, studio.channelId);
    expect(observed.status).toBe(202);
    const audited = [expect.stringContaining(`eventId=${observed.id}`)];
    await vi.waitFor(async () => expect(await auditedTelemetry()).toEqual(audited), { timeout: 10_000 });
    expect((await sayInTheStudio('Who came in?')).prompt).toContain(note);

    // What nobody can be told is refused and leaves no trace.
    const chat = await say('Is anyone home?');
    const refusal = async (...observation: Parameters<typeof report>) => {
      const { status, refusal: reason } = await report(...observation);
      return `${status} ${reason}`;
    };
    const display = ['studio-display', STUDIO_DISPLAY_KEY] as const;
    expect([
      await refusal(...display, { present: true }),
      await refusal(...display, { present: true }, chat.channelId),
      await refusal(...display, { confidence: 1 }, studio.channelId),
      await refusal(...display, { present: true, placeId: 'hall' }, studio.channelId),
      await refusal('phone', PHONE_KEY, { present: true }, studio.channelId),
      // The operator's own key is no credential of the studio display.
      await refusal('studio-display', OPERATOR_KEY, { present: true }, studio.channelId),
    ]).toEqual([
      '422 observation_names_no_conversation',
      '422 observation_names_foreign_conversation',
      '422 unrecognized_presence_event_shape',
      '422 claimed_place_does_not_match_satellite_binding',
      '422 satellite_has_no_place_binding',
      '403 satellite_principal_not_allowed',
    ]);
    expect(await auditedTelemetry()).toEqual(audited);
    // She was told where someone is, not moved there, and only in the studio.
    const later = await say('Good night.');
    expect(later.presence).toEqual([STUDIO_TWIN]);
    expect(later.prompt).not.toContain('[Presence]');
  }, TIMEOUT_MS);
});
