import type { Pool } from 'pg';
import { isRecord } from '../../shared/utils/types.js';
import { queryRows } from '../postgres.js';
import type { UserLineSpeakers } from './transcript-projection-port.js';

/** The part of a projected line that tells who said it, and to whom. */
interface SpokenLine {
  role: string;
  authorId?: string;
  metadataJson: Record<string, unknown>;
}

interface UserLineSpeakerRow {
  channel_id: string;
  author_id: string | null;
  said_in_group: boolean;
}

interface KnownSpeakers {
  authorIds: Set<string | null>;
  saidInGroup: boolean;
  /** Covers every stored line, not only the ones added since the start. */
  complete: boolean;
  /** The journal could not be projected, so nobody knows whose lines are missing. */
  unreadable: boolean;
}

function wasSaidInGroup({ metadataJson }: SpokenLine): boolean {
  return isRecord(metadataJson.conversationOrigin)
    && metadataJson.conversationOrigin.kind === 'group_conversation';
}

/**
 * Remembers who wrote the user lines of each projected conversation. The
 * projection sees every line this process stores and nobody else writes them,
 * so the table is read once per conversation and never scanned per message.
 */
export class PostgresUserLineSpeakers {
  private readonly known = new Map<string, KnownSpeakers>();

  constructor(private readonly pool: Pool) {}

  private speakersOf(channelId: string): KnownSpeakers {
    let speakers = this.known.get(channelId);
    if (!speakers) {
      speakers = { authorIds: new Set(), saidInGroup: false, complete: false, unreadable: false };
      this.known.set(channelId, speakers);
    }
    return speakers;
  }

  addLine(channelId: string, line: SpokenLine): void {
    if (line.role !== 'user') return;
    const speakers = this.speakersOf(channelId);
    speakers.authorIds.add(line.authorId ?? null);
    speakers.saidInGroup ||= wasSaidInGroup(line);
  }

  replaceLines(channelId: string, lines: readonly SpokenLine[]): void {
    this.known.set(channelId, {
      authorIds: new Set(),
      saidInGroup: false,
      complete: true,
      unreadable: false,
    });
    for (const line of lines) this.addLine(channelId, line);
  }

  markUnreadable(channelId: string): void {
    this.speakersOf(channelId).unreadable = true;
  }

  /** The table was repaired by hand: read it again, and keep what is known already. */
  markRepaired(channelId: string): void {
    const speakers = this.speakersOf(channelId);
    speakers.complete = false;
    speakers.unreadable = false;
  }

  forget(channelId: string): void {
    this.known.delete(channelId);
  }

  async read(channelIds: readonly string[]): Promise<UserLineSpeakers | undefined> {
    const unread = new Map(channelIds.flatMap((channelId) => {
      const speakers = this.speakersOf(channelId);
      return speakers.complete || speakers.unreadable ? [] : [[channelId, speakers] as const];
    }));
    if (unread.size > 0) {
      for (const row of await this.readStored([...unread.keys()])) {
        const speakers = unread.get(row.channel_id);
        if (!speakers) continue;
        speakers.authorIds.add(row.author_id);
        speakers.saidInGroup ||= row.said_in_group;
      }
      for (const speakers of unread.values()) speakers.complete = true;
    }

    const authorIds = new Set<string | null>();
    let saidInGroup = false;
    for (const channelId of channelIds) {
      // Asked again, because it may have been replaced or purged in between.
      const speakers = this.known.get(channelId);
      if (!speakers?.complete || speakers.unreadable) return undefined;
      for (const authorId of speakers.authorIds) authorIds.add(authorId);
      saidInGroup ||= speakers.saidInGroup;
    }
    return { authorIds, saidInGroup };
  }

  private async readStored(channelIds: readonly string[]): Promise<UserLineSpeakerRow[]> {
    return queryRows<UserLineSpeakerRow>(
      this.pool,
      `
        SELECT
          channel_id,
          author_id,
          COALESCE(
            BOOL_OR(metadata_json #>> '{conversationOrigin,kind}' = 'group_conversation'),
            FALSE
          ) AS said_in_group
        FROM session_messages_projection
        WHERE channel_id = ANY($1::text[]) AND role = 'user'
        GROUP BY channel_id, author_id
      `,
      [channelIds],
    );
  }
}
