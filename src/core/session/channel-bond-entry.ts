import type { ChannelPrivacy } from '../../system/trust/context-envelope.js';
import { parseChannelVisibility } from './manager-primitives.js';
import type { SessionEntry } from './types.js';

/** Metadata key carrying the bond marker on merged foreign entries. */
export const CHANNEL_BOND_METADATA_KEY = 'channelBond';

/** Marker persisted (in-memory, snapshot-scoped) on merged foreign entries. */
export interface ChannelBondEntryMarker {
  kind: 'channel_bond';
  /** Physical channel the entry was read from. */
  sourceChannelId: string;
  /** Strictly parsed persisted visibility of the source entry. */
  sourceVisibility: ChannelPrivacy;
  /** Not a line of that channel, but the summary of what was said before the lines that are shown. */
  isSummary?: true;
  /** She answered this message with a movement alone. The line of the tool that says so stays in its channel. */
  answeredByMovement?: true;
}

function parseMetadataObject(metadata?: string): Record<string, unknown> | null {
  if (!metadata) return null;
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseChannelBondEntryMarker(metadata?: string): ChannelBondEntryMarker | null {
  // Fast path: unbonded systems never pay a JSON.parse on the render path.
  if (!metadata || !metadata.includes(CHANNEL_BOND_METADATA_KEY)) return null;
  const parsed = parseMetadataObject(metadata);
  if (!parsed) return null;
  const raw = parsed[CHANNEL_BOND_METADATA_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const marker = raw as Record<string, unknown>;
  if (marker.kind !== 'channel_bond') return null;
  if (typeof marker.sourceChannelId !== 'string' || !marker.sourceChannelId) return null;
  const sourceVisibility = parseChannelVisibility(
    typeof marker.sourceVisibility === 'string' ? marker.sourceVisibility : undefined,
  );
  if (sourceVisibility === undefined) return null;
  return {
    kind: 'channel_bond',
    sourceChannelId: marker.sourceChannelId,
    sourceVisibility,
    ...(marker.isSummary === true ? { isSummary: true } : {}),
    ...(marker.answeredByMovement === true ? { answeredByMovement: true } : {}),
  };
}

export function isBondedForeignEntry(entry: Pick<SessionEntry, 'metadata'>): boolean {
  return parseChannelBondEntryMarker(entry.metadata) !== null;
}

/**
 * Attaches the bond marker to an entry's metadata envelope, preserving every
 * existing key (intake screening taint/provenance rides along untouched).
 * Returns null when the existing metadata is present but not a JSON object —
 * an entry whose provenance cannot be preserved never crosses the bond.
 */
function buildMetadataWithBondMarker(
  existingMetadata: string | undefined,
  marker: ChannelBondEntryMarker,
): string | null {
  if (existingMetadata === undefined || existingMetadata === '') {
    return JSON.stringify({ [CHANNEL_BOND_METADATA_KEY]: marker });
  }
  const parsed = parseMetadataObject(existingMetadata);
  if (!parsed) return null;
  return JSON.stringify({ ...parsed, [CHANNEL_BOND_METADATA_KEY]: marker });
}

/**
 * A line of another channel as the current timeline may hold it, or null when
 * it cannot say how private it is or cannot carry its provenance along.
 *
 * Foreign ids are namespaced out of the target channel's id space so id-keyed
 * machinery (current-turn exclusion, leak guard, compaction coverage) can never
 * bind them to own-channel entries. The `- 1` keeps the id strictly negative
 * even for a source id of 0 (`-0 < 0` is false in JS).
 */
export function toForeignEntry(
  entry: SessionEntry,
  sourceChannelId: string,
  mark: Pick<ChannelBondEntryMarker, 'isSummary' | 'answeredByMovement'> = {},
): SessionEntry | null {
  const sourceVisibility = parseChannelVisibility(entry.channelVisibility);
  if (sourceVisibility === undefined) return null;
  const metadata = buildMetadataWithBondMarker(entry.metadata, {
    kind: 'channel_bond',
    sourceChannelId,
    sourceVisibility,
    ...mark,
  });
  if (metadata === null) return null;
  return {
    ...entry,
    id: -Math.abs(entry.id) - 1,
    metadata,
    originChannelId: entry.originChannelId ?? entry.channelId,
  };
}

/** The id a line of another channel has where it was said. */
export function sourceIdOfForeignEntry(entry: Pick<SessionEntry, 'id'>): number {
  return -entry.id - 1;
}

/** Whether the entry is a line that can be read again where it was said. */
export function isBondedForeignLine(entry: Pick<SessionEntry, 'metadata'>): boolean {
  const marker = parseChannelBondEntryMarker(entry.metadata);
  return marker !== null && !marker.isSummary;
}
