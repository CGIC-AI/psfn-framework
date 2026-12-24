import { writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fromAny } from '@total-typescript/shoehorn';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { GatewayApiRuntime } from '../../channels/api/gateway-runtime.js';
import { handleCompanionTouchStimulus } from '../../channels/api/server/companion-touch-stimulus-route.js';
import type { ApiAuthPrincipal } from '../../channels/backplane/http/auth.js';
import {
  loadSatelliteRegistryConfig,
  SATELLITE_CLAIM_HEADERS,
} from '../../channels/backplane/satellite-registry.js';
import type { AdminSessionMessagesData } from '../../operator/garden/services/types/sessions.js';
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
 * psfn-framework-ok7rb: a plain chat turn has no device and no room of its
 * own, so the room it is stored with is the virtual twin of the last physical
 * room the companion was in. The shakedown reported such turns stored without
 * any room.
 *
 * This runs the production agent process (`src/app/agent/main.ts`) against a
 * real gateway server and Postgres. Chat enters where the HTTP API hands it
 * over, a touch enters through its own route, and every stored turn is read
 * back over the Garden route of whichever agent process is running.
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

const OPERATOR: ApiAuthPrincipal = { id: 'api-key-operator', mode: 'api_key' };
const STUDIO_DISPLAY: ApiAuthPrincipal = { id: 'api-key-studio-display', mode: 'api_key', scope: 'satellite' };
const PHONE: ApiAuthPrincipal = { id: 'api-key-phone', mode: 'api_key', scope: 'satellite' };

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

beforeAll(async () => {
  postgres = await startPostgresTestHarness({ image: PGVECTOR_POSTGRES_TEST_IMAGE });
}, TIMEOUT_MS);

afterEach(async () => {
  try {
    await runtime?.stop();
  } finally {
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
  ): Promise<{ channelId: string; presence: string[] }> => {
    const result = await api.handleChatCompletion({
      request: { model: 'companion', messages: [{ role: 'user', content: text }] },
      principal,
      headers,
    });
    if (!result.ok) throw new Error(`Chat turn failed: ${result.error.type}`);
    const { channelId } = result.response;
    return { channelId, presence: await storedPresence(channelId, text) };
  };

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

  return { restart: live.restartAgent, say, storedPresence, headpatFromPhone };
}

describe('situated presence of a plain chat turn', () => {
  it('names the twin of the last physical room, across restarts and a phone touch (ok7rb)', async () => {
    const { restart, say, storedPresence, headpatFromPhone } = await startCompanion();
    const twin = expect.stringContaining('Shared mindspace: Shared Studio (virtual twin of Studio)');

    // No physical room is known yet: the turn is stored without one.
    expect((await say('Good morning.')).presence).toEqual([]);

    const atTheDisplay = await say('Look at this sketch.', STUDIO_DISPLAY, {
      [SATELLITE_CLAIM_HEADERS.claimType]: 'companion-app',
      [SATELLITE_CLAIM_HEADERS.satelliteId]: 'studio-display',
      [SATELLITE_CLAIM_HEADERS.endpointId]: 'main',
      [SATELLITE_CLAIM_HEADERS.sessionId]: 'easel',
    });
    expect(atTheDisplay.presence).toEqual([expect.stringContaining('Here: Studio (physical place)')]);

    await restart();
    const afterRestart = await say('How was the afternoon?');
    expect(afterRestart.presence).toEqual([twin]);

    // A touch names the phone, not a room, so it moves nobody.
    await headpatFromPhone();
    const afterTouch = await say('That was me.');
    expect(afterTouch.presence).toEqual([twin]);

    await restart();
    await expect(storedPresence(afterRestart.channelId, 'How was the afternoon?'))
      .resolves.toEqual(afterRestart.presence);
    await expect(storedPresence(afterTouch.channelId, 'That was me.'))
      .resolves.toEqual(afterTouch.presence);
  }, TIMEOUT_MS);
});
