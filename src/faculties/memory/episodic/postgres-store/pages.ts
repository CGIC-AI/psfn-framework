import type { Pool } from 'pg';
import { queryRows } from '../../../../persistence/postgres.js';
import type {
  EpisodePage,
  EpisodePageOptions,
  EpisodeThreadListOptions,
  EpisodeThreadOverview,
} from '../store-port.js';
import {
  ACTIVE_CANONICAL_EPISODE_FILTER,
  mapEpisodeRow,
  normalizeInstant,
  normalizeLimit,
  normalizeOffset,
  parseOptionalText,
  type PostgresEpisodeRow,
} from './rows.js';
import { episodeSubjectPredicate } from './subject-filter.js';

type EpisodePageRow = { total: number; matching: number } & (
  PostgresEpisodeRow | { id: null; episode_json: null }
);

interface EpisodeThreadRow {
  thread_id: string;
  episode_count: number;
  first_started_at: Date;
  last_ended_at: Date;
  last_title: string;
  last_participants: string[];
}

function hasEpisode(row: EpisodePageRow): row is EpisodePageRow & PostgresEpisodeRow {
  return row.id !== null;
}

/** An empty page still answers one row: the counts. */
export async function queryEpisodePage(pool: Pool, options: EpisodePageOptions): Promise<EpisodePage> {
  const from = normalizeInstant(options.from, 'from');
  const to = normalizeInstant(options.to, 'to');
  const threadId = parseOptionalText(options.threadId, 'threadId');
  if (from !== undefined && to !== undefined && from > to) {
    throw new Error('from must be before or equal to to');
  }
  const params: unknown[] = [];
  const filters = [ACTIVE_CANONICAL_EPISODE_FILTER];
  if (from !== undefined) filters.push(`ended_at >= $${params.push(from)}`);
  if (to !== undefined) filters.push(`started_at <= $${params.push(to)}`);
  if (threadId !== undefined) filters.push(`thread_id = $${params.push(threadId)}`);
  const matching = filters.join(' AND ');
  const visible = options.subjectFilter ? episodeSubjectPredicate(options.subjectFilter, params) : 'TRUE';
  const limitIndex = params.push(normalizeLimit(options.limit));
  const offsetIndex = params.push(normalizeOffset(options.offset));

  const rows = await queryRows<EpisodePageRow>(pool, `
    SELECT page.id, page.episode_json, counted.total, counted.matching
    FROM (
      SELECT COUNT(*) FILTER (WHERE ${visible})::int AS total, COUNT(*)::int AS matching
      FROM l01_episodes
      WHERE ${matching}
    ) counted
    LEFT JOIN (
      SELECT id, episode_json, started_at
      FROM l01_episodes
      WHERE ${matching} AND ${visible}
      ORDER BY started_at DESC, id DESC
      LIMIT $${limitIndex} OFFSET $${offsetIndex}
    ) page ON TRUE
    ORDER BY page.started_at DESC, page.id DESC
  `, params);
  const counts = rows[0]!;
  return {
    episodes: rows.filter(hasEpisode).map(mapEpisodeRow),
    total: counts.total,
    withheld: counts.matching - counts.total,
  };
}

export async function queryEpisodeThreads(
  pool: Pool,
  options: EpisodeThreadListOptions,
): Promise<EpisodeThreadOverview[]> {
  const params: unknown[] = [];
  const visible = options.subjectFilter ? episodeSubjectPredicate(options.subjectFilter, params) : 'TRUE';
  const limitIndex = params.push(normalizeLimit(options.limit));
  const rows = await queryRows<EpisodeThreadRow>(pool, `
    SELECT * FROM (
      SELECT DISTINCT ON (thread_id)
        thread_id,
        (COUNT(*) OVER thread)::int AS episode_count,
        MIN(started_at) OVER thread AS first_started_at,
        ended_at AS last_ended_at,
        title AS last_title,
        participant_contact_ids AS last_participants
      FROM l01_episodes
      WHERE ${ACTIVE_CANONICAL_EPISODE_FILTER} AND thread_id IS NOT NULL AND ${visible}
      WINDOW thread AS (PARTITION BY thread_id)
      ORDER BY thread_id, started_at DESC, id DESC
    ) latest
    ORDER BY last_ended_at DESC, thread_id
    LIMIT $${limitIndex}
  `, params);
  return rows.map(row => ({
    threadId: row.thread_id,
    episodeCount: row.episode_count,
    startedAt: row.first_started_at.toISOString(),
    endedAt: row.last_ended_at.toISOString(),
    latestEpisodeTitle: row.last_title,
    latestEpisodeParticipantContactIds: row.last_participants,
  }));
}
