import type { Pool, PoolClient } from 'pg';
import { withPostgresClient } from '../postgres.js';
import {
  settleTurnRecordTexts,
  type OpenTurnRecordHandoff,
  type TurnRecordAnswer,
  type TurnRecordClaim,
  type TurnRecordCoverageStep,
  type TurnRecordRow,
  type TurnRecordRows,
  type TurnRecordSource,
} from './turn-record-rows.js';
import type { StoredTurnRecordLine, TurnRecordText } from './turn-record-store-port.js';

const HAS_OWN_TEXT = `(json_typeof(user_text) = 'string' OR json_typeof(assistant_text) = 'string')`;

/**
 * One at a time, until the end of the transaction: whoever copies texts of the
 * chat into the table and whoever takes them out. The one that comes second
 * sees what the first one did.
 *
 * The chat comes before the recorded turns, as in the migrations. A process
 * that starts meanwhile keeps the chat's table until it is through with both;
 * whoever had only the recorded turns would wait for it and it for them.
 */
async function holdTurnRecordTexts(client: Pick<PoolClient, 'query'>): Promise<void> {
  await client.query(`
    LOCK TABLE session_messages_projection IN ACCESS SHARE MODE;
    SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || '.session_turn_records.texts', 0))
  `);
}

/**
 * Takes texts out of the table whose message is no longer in the chat. Belongs
 * at the end of the transaction that takes the message out, so that a deleted
 * text is gone from both or from neither. A turn without any message in the
 * chat can only be withdrawn as a whole, which nothing here tells:
 * `alsoWithoutMessage` takes the texts of all of those, and the files are asked
 * for them from then on.
 */
export async function eraseWithdrawnTurnRecordTexts(
  client: Pick<PoolClient, 'query'>,
  channelId?: string,
  alsoWithoutMessage = false,
): Promise<void> {
  await holdTurnRecordTexts(client);
  await client.query(`
    UPDATE session_turn_records SET
      user_text = CASE WHEN json_typeof(user_text) = 'string' THEN NULL ELSE user_text END,
      assistant_text = CASE WHEN json_typeof(assistant_text) = 'string' THEN NULL ELSE assistant_text END
    WHERE ${HAS_OWN_TEXT}
      AND ($1::text IS NULL OR chat_channel_id = $1)
      AND ($2 AND user_entry_id IS NULL AND assistant_entry_id IS NULL OR EXISTS (
        SELECT 1 FROM unnest(ARRAY[user_entry_id, assistant_entry_id]) AS message(id)
        WHERE message.id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM session_messages_projection
          WHERE channel_id = chat_channel_id AND message_id = message.id
        )
      ))
  `, [channelId ?? null, alsoWithoutMessage]);
}

/** Removes everything the database holds of a channel's record files; returns how many records that were. */
export async function deleteTurnRecordRows(pool: Pool, channelId: string): Promise<number> {
  return withPostgresClient(pool, async (client) => {
    // The coverage first: a turn that is being recorded moves it on, so this
    // waits for that turn, and the second statement sees its row as well.
    await client.query('DELETE FROM session_turn_record_files WHERE source_channel_id = $1', [channelId]);
    const { rowCount } = await client.query(
      'DELETE FROM session_turn_records WHERE source_channel_id = $1',
      [channelId],
    );
    return rowCount ?? 0;
  });
}

export async function hasTurnRecordRows(
  client: Pick<PoolClient, 'query'>,
  channelId: string,
): Promise<boolean> {
  const { rowCount } = await client.query(`
    SELECT 1 FROM session_turn_record_files WHERE source_channel_id = $1
    UNION ALL SELECT 1 FROM session_turn_records WHERE source_channel_id = $1
    LIMIT 1
  `, [channelId]);
  return (rowCount ?? 0) > 0;
}

function jsonText(text: TurnRecordText): string | null {
  return text === null ? null : JSON.stringify(text);
}

const ROW_COLUMNS: readonly (readonly [name: string, type: string, value: (row: TurnRecordRow) => unknown])[] = [
  ['row_offset', 'bigint', row => row.offset],
  ['row_bytes', 'bigint', row => row.bytes],
  ['turn_id', 'text', row => row.turnId],
  ['logical_session_id', 'text', row => row.logicalSessionId],
  ['completed_at', 'double precision', row => row.completedAt],
  ['record', 'json', row => row.record],
  ['chat_channel_id', 'text', row => row.chatChannelId],
  ['user_entry_id', 'bigint', row => row.userEntryId],
  ['assistant_entry_id', 'bigint', row => row.assistantEntryId],
  ['user_text', 'json', row => jsonText(row.userText)],
  ['assistant_text', 'json', row => jsonText(row.assistantText)],
  ['handoff_fingerprint', 'text', row => row.handoffFingerprint],
  ['handoff_original_fingerprint', 'text', row => row.handoffOriginalFingerprint],
  ['repaired_handoff', 'json', row => row.repairedHandoff],
];

interface Statement {
  readonly text: string;
  readonly values: unknown[];
}

/**
 * Moves the coverage of a file on. It returns a row only when the database was
 * where the step begins: of two that read the same lines, one counts.
 */
function moveCoverage({ channelId, segment, from, to }: TurnRecordCoverageStep): Statement {
  const values: unknown[] = [channelId, segment];
  const add = (...more: unknown[]): string[] => more.map(value => `$${String(values.push(value))}`);
  const columns = 'inode, covered_bytes, line_start, modified_ns, tail';
  const after = to ? add(to.inode, to.coveredBytes, to.lineStart, to.modifiedNs, to.tail).join(', ') : '';
  if (!from) {
    return {
      text: `INSERT INTO session_turn_record_files (source_channel_id, segment, ${columns})
        VALUES ($1, $2, ${after}) ON CONFLICT DO NOTHING RETURNING 1`,
      values,
    };
  }
  const before = add(from.inode, from.coveredBytes, from.lineStart, from.modifiedNs).join(', ');
  return {
    text: `${to
      ? `UPDATE session_turn_record_files SET (${columns}) = (${after})`
      : 'DELETE FROM session_turn_record_files'}
      WHERE source_channel_id = $1 AND segment = $2
        AND (inode, covered_bytes, line_start, modified_ns) = (${before})
      RETURNING 1`,
    values,
  };
}

/** Inserts the rows of a step whose first two parameters are the channel and the segment. */
function insertRows(rows: readonly TurnRecordRow[], values: unknown[]): string {
  const columns = ROW_COLUMNS.map(([, type, value]) => (
    `$${String(values.push(rows.map(value)))}::${type}[]`
  ));
  return `INSERT INTO session_turn_records (source_channel_id, segment, ${ROW_COLUMNS.map(([name]) => name).join(', ')})
    SELECT $1::text, $2::bigint, line.* FROM unnest(${columns.join(', ')}) AS line`;
}

/** What the chat holds of the messages these rows are about. */
async function readChatTexts(
  client: PoolClient,
  rows: readonly TurnRecordRow[],
): Promise<ReadonlyMap<string, ReadonlyMap<number, string>>> {
  const chats = new Map<string, Map<number, string>>();
  const wanted = rows.flatMap(({ chatChannelId, userEntryId, assistantEntryId }) => (
    chatChannelId === null ? [] : [userEntryId, assistantEntryId]
      .flatMap(id => id === null ? [] : [{ chatChannelId, id }])
  ));
  if (wanted.length === 0) return chats;
  const found = await client.query<{ channel_id: string; message_id: string; content: string }>(`
    SELECT message.channel_id, message.message_id, message.content
    FROM session_messages_projection AS message
    JOIN unnest($1::text[], $2::bigint[]) AS wanted(channel_id, message_id)
      USING (channel_id, message_id)
    WHERE NOT EXISTS (
      SELECT 1 FROM session_projection_drift AS drift
      WHERE drift.channel_id = message.channel_id AND drift.kind = 'redaction'
    )
  `, [wanted.map(message => message.chatChannelId), wanted.map(message => message.id)]);
  for (const { channel_id: channelId, message_id: id, content } of found.rows) {
    const chat = chats.get(channelId) ?? new Map<number, string>();
    chat.set(Number(id), content);
    chats.set(channelId, chat);
  }
  return chats;
}

const LINE_COLUMNS = `
  json_build_object('segment', segment, 'offset', row_offset, 'bytes', row_bytes) AS place,
  turn_id AS "turnId", record, user_text AS "userText", assistant_text AS "assistantText"`;

/** The one channel asked about. As an equality it lets the newest lines be read in the key's order. */
const OF_THE_CHANNEL = 'source_channel_id = ($1::text[])[1]';

/** The record files' copy in the companion's schema, kept by the transcript migration chain. */
export class PostgresTurnRecordRows implements TurnRecordRows {
  constructor(
    private readonly pool: Pool,
    /** Lets the chat messages that were said so far arrive in their table. */
    private readonly chatWritten: () => Promise<void>,
  ) {}

  /** Asks a question together with how much the database knew when it answered. */
  private async ask<T>(
    channelIds: readonly string[],
    question?: string,
    values: readonly unknown[] = [],
  ): Promise<TurnRecordAnswer<T>> {
    const { rows: [answer] } = await this.pool.query<{ covered: TurnRecordAnswer<T>['covered'] | null; rows: T[] | null }>(`
      SELECT
        (SELECT json_agg(file) FROM (
          SELECT source_channel_id AS "channelId", segment, inode, covered_bytes AS "coveredBytes",
            line_start AS "lineStart", modified_ns AS "modifiedNs", tail
          FROM session_turn_record_files WHERE source_channel_id = ANY($1::text[])
        ) AS file) AS covered,
        ${question ? `(SELECT json_agg(answer) FROM (${question}) AS answer)` : 'NULL::json'} AS rows
    `, [channelIds, ...values]);
    return { covered: answer?.covered ?? [], rows: answer?.rows ?? [] };
  }

  coverage(channelIds: readonly string[]): Promise<TurnRecordAnswer<never>> {
    return this.ask(channelIds);
  }

  async coveredChannelIds(): Promise<string[]> {
    const { rows } = await this.pool.query<{ id: string }>(
      'SELECT DISTINCT source_channel_id AS id FROM session_turn_record_files',
    );
    return rows.map(row => row.id);
  }

  async append(step: TurnRecordCoverageStep): Promise<boolean> {
    const { text, values } = moveCoverage(step);
    const { rowCount } = await this.pool.query(
      `WITH moved AS (${text}) ${insertRows(step.rows, values)} WHERE EXISTS (SELECT 1 FROM moved)`,
      values,
    );
    if ((rowCount ?? 0) > 0) return true;
    // As long as the database knows the file, and yet not the same: it was
    // changed inside. Now that it is longer that no longer shows, so it is
    // noted here.
    if (step.from) {
      await this.pool.query(
        `UPDATE session_turn_record_files SET tail = ''
          WHERE source_channel_id = $1 AND segment = $2 AND covered_bytes = $3 AND line_start = $3`,
        [step.channelId, step.segment, step.from.coveredBytes],
      );
    }
    return false;
  }

  async forgetTexts(channelId: string, place: { readonly segment: number; readonly offset: number }): Promise<void> {
    await this.pool.query(
      `UPDATE session_turn_records SET user_text = NULL, assistant_text = NULL
        WHERE source_channel_id = $1 AND segment = $2 AND row_offset = $3`,
      [channelId, place.segment, place.offset],
    );
  }

  async takeOver(step: TurnRecordCoverageStep): Promise<boolean> {
    await this.chatWritten();
    return withPostgresClient(this.pool, async (client) => {
      await holdTurnRecordTexts(client);
      const move = moveCoverage(step);
      if (((await client.query(move.text, move.values)).rowCount ?? 0) === 0) return false;
      if (step.replaceFrom !== undefined) {
        await client.query(
          'DELETE FROM session_turn_records WHERE source_channel_id = $1 AND segment = $2 AND row_offset >= $3',
          [step.channelId, step.segment, step.replaceFrom],
        );
      }
      if (step.rows.length > 0) {
        const values: unknown[] = [step.channelId, step.segment];
        const chats = await readChatTexts(client, step.rows);
        const settled = step.rows.map(row => (
          settleTurnRecordTexts(row, chats.get(row.chatChannelId ?? '') ?? new Map())
        ));
        await client.query(insertRows(settled, values), values);
      }
      return true;
    });
  }

  claims(
    channelIds: readonly string[],
    turns: readonly TurnRecordSource[],
  ): Promise<TurnRecordAnswer<TurnRecordClaim>> {
    return this.ask(channelIds, `
      SELECT line.source_channel_id AS "channelId", line.turn_id AS "turnId", count(*) AS lines,
        count(line.record) AS readable, min(line.logical_session_id) AS "logicalSessionId"
      FROM (
        SELECT turn.* FROM unnest($2::text[], $3::text[]) AS asked(source_channel_id, turn_id)
        JOIN session_turn_records AS turn USING (source_channel_id, turn_id)
        UNION ALL
        SELECT * FROM session_turn_records WHERE source_channel_id = ANY($1) AND turn_id IS NULL
      ) AS line
      GROUP BY line.source_channel_id, line.turn_id
    `, [turns.map(turn => turn.channelId), turns.map(turn => turn.turnId)]);
  }

  linesOfTurn(channelId: string, turnId: string): Promise<TurnRecordAnswer<StoredTurnRecordLine>> {
    return this.ask([channelId], `
      SELECT ${LINE_COLUMNS} FROM session_turn_records
      WHERE ${OF_THE_CHANNEL} AND (turn_id = $2 OR turn_id IS NULL)
      LIMIT 2
    `, [turnId]);
  }

  linesBackwards(
    channelId: string,
    limit: number,
    before?: { readonly segment: number; readonly offset: number },
  ): Promise<TurnRecordAnswer<StoredTurnRecordLine>> {
    return this.ask([channelId], `
      SELECT ${LINE_COLUMNS} FROM session_turn_records
      WHERE ${OF_THE_CHANNEL}
        ${before ? 'AND (segment, row_offset) < ($3::bigint, $4::bigint)' : ''}
      ORDER BY segment DESC, row_offset DESC
      LIMIT $2
    `, [limit, ...(before ? [before.segment, before.offset] : [])]);
  }

  openHandoffs(
    channelIds: readonly string[],
    limit: number,
    after?: TurnRecordSource & Pick<OpenTurnRecordHandoff, 'completedAt'>,
  ): Promise<TurnRecordAnswer<OpenTurnRecordHandoff>> {
    // A turn that is recorded twice proves nothing about its work. Lines that
    // are damaged or hand over nothing usable do not count as a second one.
    return this.ask(channelIds, `
      SELECT source_channel_id AS "channelId", turn_id AS "turnId", completed_at AS "completedAt",
        record, repaired_handoff AS "repairedHandoff",
        handoff_original_fingerprint AS "originalFingerprint"
      FROM session_turn_records AS turn
      WHERE source_channel_id = ANY($1) AND handoff_fingerprint <> ''
        ${after ? `AND (completed_at, turn_id, source_channel_id)
          > ($3::double precision, $4::text, $5::text)` : ''}
        AND NOT EXISTS (
          SELECT 1 FROM agent_background_work_handoffs AS accepted
          WHERE accepted.logical_session_id = turn.logical_session_id
            AND accepted.source_turn_id = turn.turn_id
            AND accepted.manifest_fingerprint IN (turn.handoff_fingerprint, turn.handoff_original_fingerprint)
        )
        AND NOT EXISTS (
          SELECT 1 FROM session_turn_records AS other
          WHERE other.source_channel_id = turn.source_channel_id AND other.turn_id = turn.turn_id
            AND (other.segment, other.row_offset) <> (turn.segment, turn.row_offset)
            AND other.record IS NOT NULL AND other.handoff_fingerprint IS DISTINCT FROM ''
        )
      ORDER BY completed_at, turn_id, source_channel_id
      LIMIT $2
    `, [limit, ...(after ? [after.completedAt, after.turnId, after.channelId] : [])]);
  }
}
