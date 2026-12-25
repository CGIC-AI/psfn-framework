import type { SessionStore } from '../../../persistence/sessions/store.js';
import { isRecord } from '../../../shared/utils/types.js';
import { parseIcpDeliveryObservation } from '../icp-delivery-recovery.js';
import type { SessionEntry } from '../types.js';

type IcpDeliveryStatus = 'prepared' | 'delivered' | 'failed' | 'suppressed';
const DELIVERY_PROJECTION_PAGE_SIZE = 256;
/** Observations follow their reply closely, so reads near the tail need only the newest ones. */
const NEWEST_OBSERVATION_COUNT = 32;

function parseJsonObject(value: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${label} is malformed JSON`);
  }
  if (!isRecord(parsed)) throw new Error(`${label} must be a JSON object`);
  return parsed;
}

function pendingIcpSourceMessageId(entry: SessionEntry): string | null {
  if (entry.role !== 'assistant' || !entry.metadata) return null;
  const metadata = parseJsonObject(entry.metadata, 'Session metadata');
  if (metadata.icpDelivery === undefined) return null;
  if (!isRecord(metadata.icpDelivery)
    || metadata.icpDelivery.schemaVersion !== 1
    || metadata.icpDelivery.status !== 'pending') {
    throw new Error('ICP assistant delivery metadata must be schemaVersion 1 pending state');
  }
  if (!isRecord(metadata.turn)
    || typeof metadata.turn.sourceMessageId !== 'string'
    || !metadata.turn.sourceMessageId.trim()) {
    throw new Error('Pending ICP assistant entry requires turn.sourceMessageId');
  }
  return metadata.turn.sourceMessageId.trim();
}

type IcpDeliveryStatusResolver = (sourceMessageId: string) => IcpDeliveryStatus | null;

function isDeliveryObservation(entry: SessionEntry): boolean {
  return entry.role === 'system'
    && entry.content.startsWith('{"schemaVersion":1,"kind":"icp_delivery"');
}

function observedSourceMessageId(entry: SessionEntry): string {
  const value = parseJsonObject(entry.content, 'ICP delivery observation');
  if (typeof value.sourceMessageId !== 'string' || !value.sourceMessageId.trim()) {
    throw new Error('ICP delivery observation is malformed');
  }
  return value.sourceMessageId.trim();
}

/**
 * Delivery status for the pending rows of ONE projected read.
 *
 * The journal is scanned at most twice, for the newest observations and then
 * for all of them, however many pending rows the read covers: a scan per row
 * blocks the event loop for seconds once a companion DM holds hundreds of
 * observations. The resolver must not outlive its read, because a later
 * observation can change the status.
 *
 * Only the newest observation of a message decides, so only that one is
 * validated in full. If it is malformed, or a newer observation does not say
 * which message it is about, the read fails instead of releasing output that
 * may not have been delivered.
 */
function createDeliveryStatusResolver(
  store: SessionStore,
  channelId: string,
): IcpDeliveryStatusResolver {
  let newestObservations = new Map<string, SessionEntry>();
  let newestUnreadable: { id: number; error: unknown } | undefined;
  let scanned: 'none' | 'newest' | 'all' = 'none';
  const observedIds = new Map<number, string>();
  // Runs before the store checks a row's signature. An unreadable row must be
  // noted here: a row that fails that check is replaced and no longer looks
  // like an observation, which would let an older `delivered` one decide.
  const isReadableObservation = (entry: SessionEntry): boolean => {
    if (!isDeliveryObservation(entry)) return false;
    if (observedIds.has(entry.id)) return true;
    try {
      observedIds.set(entry.id, observedSourceMessageId(entry));
      return true;
    } catch (error) {
      if (!newestUnreadable || entry.id > newestUnreadable.id) newestUnreadable = { id: entry.id, error };
      return false;
    }
  };
  const scan = (limit: number): void => {
    const observations = store.findLatestEntries(channelId, isReadableObservation, limit);
    scanned = observations.length < limit ? 'all' : 'newest';
    newestObservations = new Map();
    for (const entry of observations) {
      const observedId = observedIds.get(entry.id)!;
      const newest = newestObservations.get(observedId);
      if (!newest || entry.id > newest.id) newestObservations.set(observedId, entry);
    }
  };
  const statuses = new Map<string, IcpDeliveryStatus | null>();
  return (sourceMessageId) => {
    const known = statuses.get(sourceMessageId);
    if (known !== undefined) return known;
    if (scanned === 'none') scan(NEWEST_OBSERVATION_COUNT);
    if (scanned === 'newest' && !newestObservations.has(sourceMessageId)) scan(Number.MAX_SAFE_INTEGER);
    const observation = newestObservations.get(sourceMessageId);
    if (newestUnreadable && newestUnreadable.id > (observation?.id ?? 0)) throw newestUnreadable.error;
    const status = observation
      ? parseIcpDeliveryObservation(observation.content, {
          channelId: observation.channelId,
          sourceMessageId,
        }).status
      : null;
    statuses.set(sourceMessageId, status);
    return status;
  };
}

function filterUndeliveredIcpAssistantEntries(
  entries: readonly SessionEntry[],
  resolveStatus: IcpDeliveryStatusResolver,
): SessionEntry[] {
  return entries.filter((entry) => {
    const sourceMessageId = pendingIcpSourceMessageId(entry);
    if (sourceMessageId === null) return true;
    const status = resolveStatus(sourceMessageId);
    return status === 'delivered';
  });
}

function deliveryContiguousCompactionPrefix(
  store: SessionStore,
  channelId: string,
  proposedEntries: readonly SessionEntry[],
): SessionEntry[] {
  if (proposedEntries.length === 0) return [];
  const coveredUpTo = store.getCompactionSummaries(channelId).reduce(
    (maximum, summary) => Math.max(maximum, summary.coveredUpTo),
    0,
  );
  const proposedIds = new Set(proposedEntries.map(entry => entry.id));
  const proposedEndId = proposedEntries[proposedEntries.length - 1]!.id;
  const resolveStatus = createDeliveryStatusResolver(store, channelId);
  let cursor = coveredUpTo + 1;

  while (cursor <= proposedEndId) {
    const pageEnd = Math.min(
      proposedEndId,
      cursor + DELIVERY_PROJECTION_PAGE_SIZE - 1,
    );
    const page = store.getEntriesInRange(channelId, cursor, pageEnd);
    for (const entry of page) {
      const sourceMessageId = pendingIcpSourceMessageId(entry);
      if (sourceMessageId !== null
        && (!proposedIds.has(entry.id)
          || resolveStatus(sourceMessageId) !== 'delivered')) {
        return proposedEntries.filter(candidate => candidate.id < entry.id);
      }
    }
    cursor = pageEnd + 1;
  }

  return [...proposedEntries];
}

/**
 * Read projection that keeps pending/failed/suppressed sender output out of
 * every ordinary context, extraction, and compaction consumer. Raw journal
 * reads remain available for restart-safe delivery recovery.
 */
export function createIcpDeliveryProjectionStore(store: SessionStore): SessionStore {
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property === 'getRecent') {
        return (channelId: string, limit: number): SessionEntry[] => {
          const normalizedLimit = Math.max(0, Math.floor(limit));
          if (normalizedLimit <= 0) return [];
          // Use the wrapped read surface rather than getLastEntry so composed
          // hot-tail views can contribute rows newer than the local journal.
          const lastEntry = target.getRecent(channelId, 1).at(-1);
          if (!lastEntry) return [];
          const resolveStatus = createDeliveryStatusResolver(target, channelId);
          let cursor = lastEntry.id;
          let projected: SessionEntry[] = [];
          while (cursor > 0 && projected.length < normalizedLimit) {
            const pageStart = Math.max(1, cursor - DELIVERY_PROJECTION_PAGE_SIZE + 1);
            const page = filterUndeliveredIcpAssistantEntries(
              target.getEntriesInRange(channelId, pageStart, cursor),
              resolveStatus,
            );
            projected = [...page, ...projected].slice(-normalizedLimit);
            cursor = pageStart - 1;
          }
          return projected;
        };
      }

      if (property === 'getEntriesInRange') {
        return (channelId: string, startId: number, endId: number): SessionEntry[] => (
          filterUndeliveredIcpAssistantEntries(
            target.getEntriesInRange(channelId, startId, endId),
            createDeliveryStatusResolver(target, channelId),
          )
        );
      }

      if (property === 'getEntriesBefore') {
        return (channelId: string, beforeId: number, limit: number): SessionEntry[] => {
          if (!Number.isFinite(beforeId) || !Number.isFinite(limit)) return [];
          const normalizedBeforeId = Math.max(0, Math.floor(beforeId));
          const normalizedLimit = Math.max(0, Math.floor(limit));
          if (normalizedBeforeId <= 0 || normalizedLimit <= 0) return [];

          const resolveStatus = createDeliveryStatusResolver(target, channelId);
          let cursor = normalizedBeforeId;
          let projected: SessionEntry[] = [];
          while (cursor > 0 && projected.length < normalizedLimit) {
            const page = target.getEntriesBefore(
              channelId,
              cursor,
              DELIVERY_PROJECTION_PAGE_SIZE,
            );
            if (page.length === 0) break;
            const earliestEntry = page[0]!;
            if (earliestEntry.id >= cursor) {
              throw new Error('SessionStore getEntriesBefore returned a non-decreasing page');
            }
            projected = [
              ...filterUndeliveredIcpAssistantEntries(page, resolveStatus),
              ...projected,
            ].slice(-normalizedLimit);
            cursor = earliestEntry.id;
            if (page.length < DELIVERY_PROJECTION_PAGE_SIZE) break;
          }
          return projected;
        };
      }

      if (property === 'findLatestEntries') {
        return (
          channelId: string,
          predicate: (entry: SessionEntry) => boolean,
          limit = 1,
          options: { stopBeforeTimestamp?: number } = {},
        ): SessionEntry[] => {
          const resolveStatus = createDeliveryStatusResolver(target, channelId);
          return target.findLatestEntries(
            channelId,
            candidate => predicate(candidate)
              && filterUndeliveredIcpAssistantEntries([candidate], resolveStatus).length === 1,
            limit,
            options,
          );
        };
      }

      if (property === 'getCompactionBoundarySafePrefix') {
        return (
          channelId: string,
          proposedEntries: readonly SessionEntry[],
        ): SessionEntry[] => deliveryContiguousCompactionPrefix(
          target,
          channelId,
          target.getCompactionBoundarySafePrefix(channelId, proposedEntries),
        );
      }

      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as SessionStore;
}
