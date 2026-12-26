import { describe, expect, it } from 'vitest';
import { ARTIFACTS_UNSUPPORTED_REASON, deriveArtifactShelfState } from './artifacts.js';
import {
  createInitialHubStreamState,
  reduceHubStreamState,
  type HubStreamState,
} from './stream/hub-stream.js';

function ackedState(at = '2026-06-17T00:00:00.000Z'): HubStreamState {
  return reduceHubStreamState(createInitialHubStreamState(at), {
    type: 'hub.inbound',
    at,
    event: {
      message: {
        type: 'hello.ack',
        sessionId: 'session-1',
        channelId: 'channel-1',
        deviceId: 'device-1',
        deviceName: 'Device',
        satelliteId: 'satellite-1',
        satelliteName: 'Satellite',
        capabilities: {
          input: ['text'],
          output: ['text', 'artifact', 'tool_activity'],
          control: ['interrupt', 'approvals'],
          safety: ['confirmation_required'],
        },
      },
    },
  });
}

function withArtifact(
  state: HubStreamState,
  data: {
    id: string;
    label: string;
    mediaType: string;
    provenance: string;
    createdAt: string;
    previewable: boolean;
  },
  at = '2026-06-17T00:00:01.000Z',
): HubStreamState {
  return reduceHubStreamState(state, {
    type: 'hub.inbound',
    at,
    event: { message: { type: 'artifact.created', data } },
  });
}

const sampleArtifact = {
  id: 'art-1',
  label: 'Report',
  mediaType: 'image/png',
  provenance: 'tool:renderer',
  createdAt: '2026-06-17T00:00:01.000Z',
  previewable: true,
};

const COMPANION = '11111111-1111-4111-8111-111111111111';

describe('artifact shelf fail-closed state', () => {
  it('stays closed until the gateway has granted artifacts', () => {
    const state = withArtifact(createInitialHubStreamState(), sampleArtifact);
    expect(deriveArtifactShelfState(state, COMPANION)).toEqual({
      capability: 'unsupported',
      items: [],
      blockedReason: ARTIFACTS_UNSUPPORTED_REASON,
    });
  });

  it('knows where the browser finds a picture', () => {
    const shelf = deriveArtifactShelfState(withArtifact(ackedState(), sampleArtifact), COMPANION);
    expect(shelf).toEqual({
      capability: 'available',
      items: [{
        id: 'art-1',
        label: 'Report',
        mediaType: 'image/png',
        provenance: 'tool:renderer',
        createdAt: '2026-06-17T00:00:01.000Z',
        picture: `/v1/companions/${COMPANION}/pictures/art-1`,
      }],
      blockedReason: null,
    });
  });

  it('has no address for what is not a picture, and none without a companion', () => {
    const other = withArtifact(ackedState(), { ...sampleArtifact, previewable: false });
    expect(deriveArtifactShelfState(other, COMPANION).items[0]?.picture).toBeNull();
    expect(deriveArtifactShelfState(withArtifact(ackedState(), sampleArtifact), null).items[0]?.picture).toBeNull();
  });

  it('lets no id lead the browser anywhere else', () => {
    const { items } = deriveArtifactShelfState(
      withArtifact(ackedState(), { ...sampleArtifact, id: '../../../fleet-auth/logout?now=1#x' }), COMPANION,
    );
    expect(new URL(items[0]!.picture!, 'https://companion.example.test').href)
      .toBe(`https://companion.example.test/v1/companions/${COMPANION}/pictures/..%2F..%2F..%2Ffleet-auth%2Flogout%3Fnow%3D1%23x`);
  });
});
