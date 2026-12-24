// A host can deliver a committed room event without opening a model or tool turn.
// Its journal is canonical. The SQL receipts contain only hashes, sequence and
// journal offsets so a retried delivery can recover without duplicating speech.
import { createHash } from 'node:crypto';
import type { AutomataBusSqlPool } from '../../faculties/automata/bus/postgres-store.js';
import type { SessionStore } from '../../persistence/sessions/store.js';
import type { SessionManager } from '../../core/session/manager.js';
import type { IntakeScreeningResult } from '../../core/cogsec/intake/screening.js';
import type { SessionEntry } from '../../core/session/types.js';
import { applyPromptAssemblySinkGate } from '../../core/session/intake-sink-gating.js';
import { roomContentWindowFloorMs } from '../../core/session/room-content-window.js';
import { resolveSessionEntryTurnContext } from '../../core/session/turn-provenance.js';
import { deriveDeterministicTurnId } from '../../core/turns/id.js';
import { isBoundedString, isRecord } from '../../shared/utils/types.js';

export interface HostRoomObservation {
  channelId: string;
  sourceMessageId: string;
  sequence: number;
  createdAtMs: number;
  actorId: string;
  actorKind: 'human' | 'machine_intelligence';
  text: string;
}
export interface RoomObservations {
  record(event: HostRoomObservation): Promise<'recorded' | 'replayed' | 'conflict'>;
  recent(channelId: string, limit: number): Promise<HostRoomObservation[]>;
}
interface RoomObservationDependencies {
  pool: AutomataBusSqlPool;
  manager: Pick<SessionManager, 'recordUserMessage' | 'isSessionRetiredOrQuarantined' | 'resolveSessionChannelId' | 'intakeScreening' | 'intakeSinkGate' | 'resolveRoomContentWindow'>;
  sessions: Pick<SessionStore, 'getLastEntry' | 'isJournalTurnTombstoned' | 'getEntriesInRange' | 'flushSessionJournal'>;
  classify(channelId: string, createdAtMs: number): Promise<unknown>;
}
interface Receipt {
  source_hash: string;
  event_hash: string;
  sequence: string;
  after_entry: string;
  journal_entry: string | null;
}
const MAX_RECENT = 12;
const MAX_ID = 128;
const MAX_TEXT = 200_000;
const RECOVERY_PAGE = 16;
const CHANNEL = /^hermes-room:[a-f0-9]{64}$/u;

function hash(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function isActorKind(value: unknown): value is HostRoomObservation['actorKind'] {
  return value === 'human' || value === 'machine_intelligence';
}

function decode(entry: SessionEntry, channelId: string): HostRoomObservation | null {
  if (entry.channelId !== channelId || entry.role !== 'user' || entry.channelVisibility !== 'invite_only') return null;
  const metadata: unknown = JSON.parse(entry.metadata ?? '{}');
  if (!isRecord(metadata) || metadata.type !== 'observed_message' || !isRecord(metadata.roomObservation)) return null;
  const r = metadata.roomObservation;
  if (!isBoundedString(r.sourceMessageId, MAX_ID) || !isBoundedString(r.actorId, MAX_ID)
    || typeof r.sequence !== 'number' || !Number.isSafeInteger(r.sequence)
    || !isActorKind(r.actorKind)) return null;
  return { channelId, sourceMessageId: r.sourceMessageId, sequence: r.sequence, actorId: r.actorId,
    actorKind: r.actorKind, createdAtMs: entry.timestamp, text: entry.content };
}

export function createRoomObservations({ pool, manager, sessions, classify }: RoomObservationDependencies): RoomObservations {
  function assertChannel(channelId: string): void {
    if (typeof channelId !== 'string' || !CHANNEL.test(channelId) || manager.isSessionRetiredOrQuarantined(channelId)
      || manager.resolveSessionChannelId(channelId) !== channelId) throw new Error('Room channel is unavailable');
  }

  async function prepare(e: HostRoomObservation, sourceHash: string): Promise<IntakeScreeningResult | undefined> {
    const screened = await manager.intakeScreening?.screen(e.text, {
      sourceClass: 'public_contact', scope: 'strict', channelPrivacy: 'invite_only',
      origin: { ref: sourceHash }, sourceChannelId: e.channelId, sourceMessageId: e.sourceMessageId, atMs: e.createdAtMs,
    });
    if (screened?.withheld) throw new Error('Room observation withheld by intake policy');
    await classify(e.channelId, e.createdAtMs);
    return screened;
  }

  function append(e: HostRoomObservation, sourceHash: string, screened?: IntakeScreeningResult): number {
    const author = hash([e.channelId, e.actorKind, e.actorId]);
    const entryId = manager.recordUserMessage(e.channelId, screened?.effectiveText ?? e.text, author, author, false, '', {
      turnId: deriveDeterministicTurnId(sourceHash), requestId: sourceHash, sourceMessageId: sourceHash, actorKind: e.actorKind,
      sourceChannelId: e.channelId, capturedAtMs: e.createdAtMs, channelMeta: { isDirectMessage: false, privacyLevel: 'invite_only' },
      mirror: false,
      metadata: JSON.stringify({ type: 'observed_message', source: 'host_room', responseMode: 'observe',
        roomObservation: { sourceMessageId: e.sourceMessageId, sequence: e.sequence, actorId: e.actorId, actorKind: e.actorKind } }),
      ...(screened ? { intakeEnvelopes: [screened.snapshot] } : {}),
    });
    if (entryId === null) throw new Error('Room observation journal is unavailable');
    return entryId;
  }

  return {
    async record(e) {
      assertChannel(e.channelId);
      if (!isBoundedString(e.sourceMessageId, MAX_ID) || !isBoundedString(e.actorId, MAX_ID)
        || !isBoundedString(e.text, MAX_TEXT) || !Number.isSafeInteger(e.sequence) || e.sequence <= 0
        || !Number.isSafeInteger(e.createdAtMs) || e.createdAtMs < 0
        || !isActorKind(e.actorKind)) throw new Error('Invalid room observation');
      const source = hash([e.channelId, e.sourceMessageId]);
      const digest = hash([source, e.sequence, e.createdAtMs, e.actorId, e.actorKind, e.text]);
      const after = sessions.getLastEntry(e.channelId)?.id ?? 0;
      // The reservation commits first. Even if the writer dies immediately after
      // fsync, the replay knows the earliest possible journal entry to recover.
      await pool.query(`INSERT INTO host_room_observation_receipts
        (channel_id, source_hash, sequence, event_hash, after_entry) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT DO NOTHING`, [e.channelId, source, e.sequence, digest, after]);
      const { rows: existing } = await pool.query<Receipt>(
        'SELECT event_hash, journal_entry FROM host_room_observation_receipts WHERE channel_id=$1 AND source_hash=$2',
        [e.channelId, source],
      );
      if (!existing[0] || existing[0].event_hash !== digest) return 'conflict';
      if (existing[0].journal_entry !== null) return 'replayed';
      const turnId = deriveDeterministicTurnId(source);
      if (sessions.isJournalTurnTombstoned(e.channelId, turnId)) return 'replayed';
      // Classification and screening can borrow from this same PostgreSQL pool.
      // Complete these operations before holding a receipt lock or connection.
      const screened = await prepare(e, source);
      const client = await pool.connect();
      let committed = false;
      try {
        await client.query('BEGIN');
        const { rows } = await client.query<Receipt>(`SELECT source_hash, sequence, event_hash, after_entry, journal_entry
          FROM host_room_observation_receipts WHERE channel_id = $1 AND source_hash = $2 FOR UPDATE`, [e.channelId, source]);
        const receipt = rows[0];
        if (!receipt || receipt.event_hash !== digest || Number(receipt.sequence) !== e.sequence) {
          await client.query('ROLLBACK');
          return 'conflict';
        }
        if (receipt.journal_entry !== null) {
          await client.query('COMMIT');
          return 'replayed';
        }
        assertChannel(e.channelId);
        if (sessions.isJournalTurnTombstoned(e.channelId, turnId)) {
          await client.query('COMMIT');
          return 'replayed';
        }
        const cursor = Number(receipt.after_entry);
        const tail = sessions.getLastEntry(e.channelId)?.id ?? 0;
        const end = Math.min(tail, cursor + RECOVERY_PAGE);
        const recovered = end > cursor
          ? sessions.getEntriesInRange(e.channelId, cursor + 1, end)
            .find(entry => resolveSessionEntryTurnContext(entry).sourceMessageId === source)
          : undefined;
        if (!recovered && end < tail) {
          await client.query('UPDATE host_room_observation_receipts SET after_entry=$3 WHERE channel_id=$1 AND source_hash=$2', [e.channelId, source, end]);
          await client.query('COMMIT');
          committed = true;
          throw new Error('Room observation journal recovery is pending; retry delivery');
        }
        const id = recovered?.id ?? append(e, source, screened);
        sessions.flushSessionJournal(e.channelId);
        await client.query('UPDATE host_room_observation_receipts SET journal_entry=$3 WHERE channel_id=$1 AND source_hash=$2', [e.channelId, source, id]);
        await client.query('COMMIT');
        return recovered ? 'replayed' : 'recorded';
      } catch (error) {
        if (!committed) await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    async recent(channelId, limit) {
      assertChannel(channelId);
      if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_RECENT) throw new Error('Invalid room context limit');
      const { rows } = await pool.query<Pick<Receipt, 'journal_entry' | 'source_hash' | 'sequence'>>(
        `SELECT journal_entry,source_hash,sequence FROM host_room_observation_receipts
        WHERE channel_id=$1 AND journal_entry IS NOT NULL ORDER BY sequence DESC LIMIT $2`, [channelId, limit]);
      assertChannel(channelId);
      const floor = roomContentWindowFloorMs(manager.resolveRoomContentWindow(channelId));
      const entries: SessionEntry[] = [];
      for (const row of rows.reverse()) {
        const id = Number(row.journal_entry);
        const entry = sessions.getEntriesInRange(channelId, id, id)[0];
        const event = entry && decode(entry, channelId);
        if (event && event.createdAtMs >= floor && hash([channelId, event.sourceMessageId]) === row.source_hash
          && event.sequence === Number(row.sequence)) entries.push(entry);
      }
      const gated = applyPromptAssemblySinkGate(entries, manager.intakeSinkGate, { channelId, attemptRef: 'host_room_recent' });
      return gated.entries.flatMap(entry => decode(entry, channelId) ?? []);
    },
  };
}
