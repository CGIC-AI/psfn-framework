import { companionPicturePath } from '../../../src/shared/contracts/companion-pictures.js';
import type { HubStreamState } from './stream/hub-stream.js';

export type ArtifactCapabilityState = 'available' | 'unsupported';

export interface ArtifactShelfItem {
  id: string;
  label: string;
  mediaType: string;
  provenance: string;
  createdAt: string;
  /** Where the browser finds the picture; null for what cannot be shown here. */
  picture: string | null;
}

export interface ArtifactShelfState {
  capability: ArtifactCapabilityState;
  items: ArtifactShelfItem[];
  blockedReason: string | null;
}

export const ARTIFACTS_UNSUPPORTED_REASON =
  'This connection has not granted artifacts';

/** Until the gateway has granted artifacts to this connection, the shelf stays closed. */
function artifactCapabilityAcked(stream: HubStreamState): boolean {
  return stream.session?.capabilities?.output?.includes('artifact') ?? false;
}

export function deriveArtifactShelfState(stream: HubStreamState, companionId: string | null): ArtifactShelfState {
  if (!artifactCapabilityAcked(stream)) {
    return {
      capability: 'unsupported',
      items: [],
      blockedReason: ARTIFACTS_UNSUPPORTED_REASON,
    };
  }
  return {
    capability: 'available',
    items: stream.artifacts.map(({ previewable, ...item }) => ({
      ...item,
      picture: previewable && companionId ? companionPicturePath(companionId, item.id) : null,
    })),
    blockedReason: null,
  };
}
