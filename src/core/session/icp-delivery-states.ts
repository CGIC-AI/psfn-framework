import { unwrapUnverifiedHistory } from '../../persistence/journals/journal-utils.js';
import { isRecord } from '../../shared/utils/types.js';
import { parseIcpDeliveryObservation, type IcpDeliveryObservation } from './icp-delivery-recovery.js';
import type { SessionEntry } from './types.js';

export type IcpDeliveryStatus = IcpDeliveryObservation['status'];

export const DELIVERY_PROJECTION_PAGE_SIZE = 256;

function observedSourceMessageId(observation: string): string {
  let value: unknown;
  try {
    value = JSON.parse(observation);
  } catch {
    throw new Error('ICP delivery observation is malformed JSON');
  }
  if (!isRecord(value) || typeof value.sourceMessageId !== 'string' || !value.sourceMessageId.trim()) {
    throw new Error('ICP delivery observation is malformed');
  }
  return value.sourceMessageId.trim();
}

/**
 * What the delivery observations of one conversation say about its replies. An
 * observation is written after the reply it is about, so only the lines behind
 * a reply can say something about it.
 *
 * The newest observation of a message decides, so only that one is validated in
 * full. If it is malformed, or a newer one does not say which message it is
 * about, the question fails instead of releasing output that may not have been
 * delivered.
 */
export class IcpDeliveryStates {
  /** Every observation from this line on is known. */
  private knownFrom = Number.MAX_SAFE_INTEGER;
  private readonly newest = new Map<string, { id: number; status?: IcpDeliveryStatus; error?: unknown }>();
  private newestUnreadable: { id: number; error: unknown } | undefined;

  covers(replyId: number): boolean {
    return replyId >= this.knownFrom;
  }

  /** Reads back to the line of a reply. A search asks for one reply after the other, so further back it is a page. */
  readBackTo(replyId: number, readRange: (startId: number, endId: number) => readonly SessionEntry[]): void {
    const startId = Math.max(1, Math.min(replyId, this.knownFrom - DELIVERY_PROJECTION_PAGE_SIZE));
    for (const entry of [...readRange(startId, this.knownFrom - 1)].reverse()) this.add(entry);
    this.knownFrom = startId;
  }

  add(entry: SessionEntry): void {
    if (entry.role !== 'system') return;
    const unverified = unwrapUnverifiedHistory(entry.content);
    const observation = unverified ?? entry.content;
    if (!observation.startsWith('{"schemaVersion":1,"kind":"icp_delivery"')) return;
    let sourceMessageId: string;
    try {
      sourceMessageId = observedSourceMessageId(observation);
    } catch (error) {
      if (entry.id > (this.newestUnreadable?.id ?? 0)) this.newestUnreadable = { id: entry.id, error };
      return;
    }
    // What a line says that failed its signature check does not count.
    if (unverified !== null || entry.id <= (this.newest.get(sourceMessageId)?.id ?? 0)) return;
    try {
      const { status } = parseIcpDeliveryObservation(observation, { channelId: entry.channelId, sourceMessageId });
      this.newest.set(sourceMessageId, { id: entry.id, status });
    } catch (error) {
      this.newest.set(sourceMessageId, { id: entry.id, error });
    }
  }

  statusOf(sourceMessageId: string, replyId: number): IcpDeliveryStatus | null {
    const newest = this.newest.get(sourceMessageId);
    const decisive = newest && newest.id > replyId ? newest : undefined;
    if (this.newestUnreadable && this.newestUnreadable.id > (decisive?.id ?? replyId)) {
      throw this.newestUnreadable.error;
    }
    if (decisive?.error) throw decisive.error;
    return decisive?.status ?? null;
  }
}
