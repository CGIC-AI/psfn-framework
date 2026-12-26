import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { makeGroupChatConfig } from '../../core/session/group-chat-harness/fixtures.js';
import { SessionManager } from '../../core/session/manager.js';
import { resolveSessionEntryTurnContext } from '../../core/session/turn-provenance.js';
import { createPostgresPool } from '../../persistence/postgres.js';
import { createPostgresTranscriptProjection } from '../../persistence/sessions/postgres-adapters.js';
import { SessionStore } from '../../persistence/sessions/store.js';
import { startPostgresTestHarness, type PostgresTestHarness } from '../../test-support/postgres-test-harness.js';
import { recordStatements } from '../../test-support/recorded-statements.js';
import { createRoomObservations, type HostRoomObservation } from './room-observations.js';

let harness: PostgresTestHarness | undefined;
beforeAll(async () => { harness = await startPostgresTestHarness(); });
afterAll(async () => { await harness?.stop(); });

it('records committed room speech once across restarts, projects group activity and serves only currently visible observations', async () => {
  if (!harness) throw new Error('Postgres unavailable');
  const { databaseUrl } = await harness.createDatabase();
  const pool = createPostgresPool(databaseUrl, { applicationName: 'room-observations-test', max: 1 });
  const dir = mkdtempSync(join(tmpdir(), 'psfn-room-observations-'));
  try {
    const projection = await createPostgresTranscriptProjection(databaseUrl, { pool });
    const open = () => {
      const sessions = new SessionStore(join(dir, 'sessions'), { transcriptProjection: projection });
      const manager = new SessionManager(sessions, makeGroupChatConfig(dir));
      return { sessions, manager, rooms: createRoomObservations({
        pool, sessions, manager, classify: () => pool.query('SELECT 1'),
      }) };
    };
    const first = open();
    const channelId = 'hermes-room:' + 'a'.repeat(64);
    const event: HostRoomObservation = {
      channelId, sourceMessageId: 'event-7', sequence: 7, createdAtMs: 43000,
      actorId: 'same-name', actorKind: 'human', text: 'A line delivered in this room.',
    };
    const other = { ...event, channelId: 'hermes-room:' + 'b'.repeat(64), text: 'Other room' };
    const reply = { ...event, sequence: 19, sourceMessageId: 'event-19', createdAtMs: 47000,
      actorKind: 'machine_intelligence' as const, text: 'An already published reply.' };
    await first.rooms.record(reply);
    expect((await Promise.all([first.rooms.record(event), first.rooms.record(event)])).sort())
      .toEqual(['recorded', 'replayed']);
    await first.rooms.record(other);
    expect(await first.rooms.record({ ...event, text: 'Rewritten' })).toBe('conflict');
    expect(await first.rooms.record({ ...event, sourceMessageId: 'different-event' })).toBe('conflict');
    first.manager.recordUserMessage('dm:owner', 'a private message', 'owner', 'Owner', true);
    first.manager.recordUserMessage(channelId, 'other context in this channel', 'another', 'Other', false);
    expect(await first.rooms.recent(channelId, 12)).toEqual([event, reply]);
    expect(await first.rooms.recent(channelId, 1)).toEqual([reply]);
    expect(await first.rooms.recent(other.channelId, 12)).toEqual([other]);
    await expect(first.rooms.recent('dm:owner', 1)).rejects.toThrow('unavailable');
    await expect(first.rooms.record({ ...event, sequence: 0 })).rejects.toThrow('Invalid');
    await expect(first.rooms.recent(channelId, 13)).rejects.toThrow('limit');

    const [replyEntry, eventEntry] = first.sessions.getRecent(channelId, 10);
    expect(eventEntry).toMatchObject({ content: event.text, timestamp: event.createdAtMs, channelVisibility: 'invite_only' });
    expect(eventEntry!.authorId).not.toBe(replyEntry!.authorId);
    expect(eventEntry!.authorId).not.toBe(event.actorId);
    expect(eventEntry!.authorId).not.toBe(first.sessions.getLastEntry(other.channelId)!.authorId);
    await projection.flushPendingWrites();
    const activity = await pool.query('SELECT activity_kind, processable FROM session_conversational_activity WHERE logical_session_id=$1 AND message_revision=$2', [channelId, eventEntry!.id]);
    expect(activity.rows).toEqual([{ activity_kind: 'group_conversation', processable: true }]);

    // Recover a delivery interrupted after the journal write and before SQL acknowledged it.
    await pool.query('UPDATE host_room_observation_receipts SET journal_entry=NULL WHERE channel_id=$1 AND sequence=$2', [channelId, event.sequence]);
    const persistedCount = first.sessions.count(channelId);
    const reloaded = open();
    expect(await reloaded.rooms.record(event)).toBe('replayed');
    expect(reloaded.sessions.count(channelId)).toBe(persistedCount);
    expect(await reloaded.rooms.recent(channelId, 12)).toEqual([event, reply]);
    reloaded.manager.setRoomContentWindowPort({ resolveWindow: () => ({ kind: 'windowed', floorMs: reply.createdAtMs }) });
    expect(await reloaded.rooms.recent(channelId, 12)).toEqual([reply]);
    reloaded.manager.setRoomContentWindowPort({ resolveWindow: () => ({ kind: 'closed' }) });
    expect(await reloaded.rooms.recent(channelId, 12)).toEqual([]);
    reloaded.manager.setRoomContentWindowPort(null);
    const turnId = resolveSessionEntryTurnContext(eventEntry!).turnId;
    await reloaded.sessions.appendTurnTombstone(channelId, turnId, 'redact');
    await pool.query('UPDATE host_room_observation_receipts SET journal_entry=NULL WHERE channel_id=$1 AND sequence=$2', [channelId, event.sequence]);
    expect(await reloaded.rooms.record(event)).toBe('replayed');
    expect(await reloaded.rooms.recent(channelId, 12)).toEqual([reply]);
    reloaded.manager.resetSourceChannelSession({ sourceChannelId: channelId, reason: 'retire observed room' });
    await expect(reloaded.rooms.recent(channelId, 1)).rejects.toThrow('unavailable');
    await expect(reloaded.rooms.record(event)).rejects.toThrow('unavailable');
  } finally {
    await pool.end();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('waits for the disk without a connection, and names a line in its receipt only once it is there', async () => {
  if (!harness) throw new Error('Postgres unavailable');
  const { databaseUrl } = await harness.createDatabase();
  const pool = createPostgresPool(databaseUrl, { applicationName: 'room-observations-test', max: 1 });
  const steps = recordStatements(pool);
  const dir = mkdtempSync(join(tmpdir(), 'psfn-room-observations-'));
  try {
    await createPostgresTranscriptProjection(databaseUrl, { pool });
    const sessions = new SessionStore(join(dir, 'sessions'));
    const rooms = createRoomObservations({
      pool, sessions, manager: new SessionManager(sessions, makeGroupChatConfig(dir)), classify: async () => undefined,
    });
    const event: HostRoomObservation = {
      channelId: 'hermes-room:' + 'c'.repeat(64), sourceMessageId: 'event-1', sequence: 1, createdAtMs: 43000,
      actorId: 'someone', actorKind: 'human', text: 'A line delivered in this room.',
    };
    const flush = sessions.flushSessionJournal.bind(sessions);
    const connectionsInUse: number[] = [];
    const flushed = vi.spyOn(sessions, 'flushSessionJournal').mockImplementation((channelId) => {
      connectionsInUse.push(pool.totalCount - pool.idleCount);
      steps.push('flush');
      flush(channelId);
    });
    const deliver = async () => {
      steps.length = 0;
      const outcome = await rooms.record(event);
      return { outcome, steps: steps.map(step => step.trim().split(/\s+/u)[0]) };
    };

    flushed.mockImplementationOnce(() => { throw new Error('the disk is full'); });
    await expect(deliver()).rejects.toThrow('the disk is full');
    // The line is in the file, but not acknowledged: the host delivers it again.
    expect(sessions.count(event.channelId)).toBe(1);
    expect(await deliver()).toEqual({ outcome: 'replayed', steps: ['INSERT', 'SELECT', 'flush', 'UPDATE'] });
    expect(sessions.count(event.channelId)).toBe(1);
    expect(await deliver()).toEqual({ outcome: 'replayed', steps: ['INSERT', 'SELECT'] });
    Object.assign(event, { sourceMessageId: 'event-2', sequence: 2 });
    expect(await deliver()).toEqual({ outcome: 'recorded', steps: ['INSERT', 'SELECT', 'flush', 'UPDATE'] });
    expect(connectionsInUse).toEqual([0, 0]);
  } finally {
    await pool.end();
    rmSync(dir, { recursive: true, force: true });
  }
});
