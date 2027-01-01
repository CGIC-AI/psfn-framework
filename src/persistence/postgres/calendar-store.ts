import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  adjacentDate, type CalendarEntry, type CalendarItem, type CalendarRange,
  type CalendarStore, type CalendarViewer,
} from '../../core/scheduler/calendar.js';
import { formatActiveDate, resolveActiveTimezone } from '../../shared/time/active-timezone.js';
import { queryOne, queryRows } from '../postgres.js';

// Calendar data lives in the scheduler's tenant pool, but never enters the task queue.
const fields = 'event_id, revision, owner, title, starts, ends, tags, status, parent_id';
const scope = 'contact_id = $1 AND channel_id = ANY($2::text[])';
const quietTags = ['routine', 'chore', 'chores', 'housekeeping', 'background', 'mundane'];
const visible = `
  SELECT ${fields},
    CASE WHEN length(starts) = 10 THEN starts::date
      ELSE (starts::timestamptz AT TIME ZONE $3)::date END AS first_day,
    CASE WHEN length(ends) = 10 THEN ends::date
      ELSE (ends::timestamptz AT TIME ZONE $3)::date END AS last_day
  FROM scheduler_calendar
  WHERE ${scope}`;

function bindings(item: CalendarItem): unknown[] {
  return [item.owner, item.title, item.starts, item.ends, item.tags, item.status, item.parent_id ?? null];
}

export class PostgresCalendarStore implements CalendarStore {
  constructor(private readonly pool: Pool) {}

  async find(viewer: CalendarViewer, id: string): Promise<CalendarEntry | undefined> {
    return queryOne<CalendarEntry>(this.pool, `
      SELECT ${fields} FROM scheduler_calendar WHERE ${scope} AND event_id = $3
    `, [viewer.contactId, viewer.channels, id]);
  }

  async create(viewer: CalendarViewer, item: CalendarItem): Promise<CalendarEntry> {
    // Keep a turn retry tied to the original event, including after a reschedule.
    const key = createHash('sha256').update(JSON.stringify(bindings(item))).digest('hex');
    const row = await queryOne<CalendarEntry>(this.pool, `
      INSERT INTO scheduler_calendar (
        contact_id, channel_id, source_turn, updated_turn, event_id,
        owner, title, starts, ends, tags, status, parent_id, creation_key
      )
      SELECT $1, $3, $4, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13
      WHERE $12::uuid IS NULL OR EXISTS (
        SELECT 1 FROM scheduler_calendar WHERE ${scope} AND event_id = $12 AND parent_id IS NULL
      )
      ON CONFLICT (contact_id, channel_id, source_turn, creation_key)
        DO UPDATE SET source_turn = EXCLUDED.source_turn
      RETURNING ${fields}
    `, [viewer.contactId, viewer.channels, viewer.channelId, viewer.turnId, randomUUID(), ...bindings(item), key]);
    if (!row) throw new Error('Calendar parent is unavailable');
    return row;
  }

  async update(viewer: CalendarViewer, entry: CalendarEntry): Promise<CalendarEntry> {
    const row = await queryOne<CalendarEntry>(this.pool, `
      UPDATE scheduler_calendar AS current_event
      SET updated_turn = $5, revision = revision + 1, owner = $6, title = $7,
          starts = $8, ends = $9, tags = $10, status = $11, parent_id = $12
      WHERE ${scope} AND event_id = $3 AND revision = $4
        AND ($12::uuid IS NULL OR (
          $12 <> $3 AND EXISTS (
            SELECT 1 FROM scheduler_calendar WHERE ${scope} AND event_id = $12 AND parent_id IS NULL
          ) AND NOT EXISTS (SELECT 1 FROM scheduler_calendar WHERE parent_id = $3)
        ))
      RETURNING ${fields}
    `, [viewer.contactId, viewer.channels, entry.event_id, entry.revision, viewer.turnId, ...bindings(entry)]);
    if (!row) throw new Error('Calendar entry changed or link unavailable. Read the calendar again.');
    return row;
  }

  async list(viewer: CalendarViewer, range: CalendarRange): Promise<CalendarEntry[]> {
    return queryRows<CalendarEntry>(this.pool, `
      WITH events AS (${visible})
      SELECT ${fields} FROM events WHERE first_day <= $5::date AND last_day >= $4::date
        AND ($6::text IS NULL OR owner = $6) AND ($7::text IS NULL OR $7 = ANY(tags))
      ORDER BY first_day, starts, event_id LIMIT $8 OFFSET $9
    `, [viewer.contactId, viewer.channels, resolveActiveTimezone(), range.from, range.through,
      range.owner ?? null, range.tag ?? null, range.limit, range.offset ?? 0]);
  }

  async rolling(viewer: CalendarViewer, now: Date): Promise<CalendarEntry[]> {
    const today = formatActiveDate(now);
    // Filter noise before allocating slots. Keep an ongoing event and a couple of
    // earlier experiences in it, even after those outings leave the three days.
    return queryRows<CalendarEntry>(this.pool, `
      WITH candidates AS (
        ${visible} AND NOT (tags && $7::text[]) AND starts < $8
          AND (ends >= $9 OR (status = 'completed' AND parent_id IS NOT NULL))
      ), events AS (
        SELECT *, status = 'ongoing' AND first_day <= $5 AND last_day >= $5
          AND (length(ends) = 10 OR $10 BETWEEN starts AND ends) AS active
        FROM candidates
      ), windows AS (
        SELECT *, CASE
          WHEN active THEN 'active'
          WHEN last_day < $4 THEN 'earlier'
          WHEN first_day > $5 THEN 'tomorrow'
          WHEN status = 'completed' THEN 'recent'
          WHEN last_day < $5 THEN 'yesterday'
          ELSE 'today' END AS bucket
        FROM events
        WHERE first_day <= $6 AND (last_day >= $4 OR (
          status = 'completed' AND parent_id IN (SELECT event_id FROM events WHERE active)
        ))
      ), ranked AS (
        SELECT *, row_number() OVER (PARTITION BY bucket ORDER BY
          (status = 'cancelled') ASC,
          (bucket = 'active' AND 'trip' = ANY(tags)) DESC,
          (bucket = 'today' AND length(ends) > 10 AND ends < $10) ASC,
          ('important' = ANY(tags)) DESC,
          CASE WHEN bucket IN ('earlier', 'recent', 'yesterday') THEN ends END DESC,
          starts, event_id) AS slot FROM windows
      )
      SELECT ${fields} FROM ranked WHERE slot <= 2
      ORDER BY first_day, starts, event_id
    `, [viewer.contactId, viewer.channels, resolveActiveTimezone(), adjacentDate(today, -1),
      today, adjacentDate(today, 1), quietTags, adjacentDate(today, 3), adjacentDate(today, -2), now.toISOString()]);
  }
}
