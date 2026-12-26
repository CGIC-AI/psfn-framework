import { fromPartial } from '@total-typescript/shoehorn';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  parseEpisode,
  parseEpisodeArc,
  type Episode,
  type EpisodeArc,
} from '../../../shared/contracts/episodic-memory.js';
import { FakeEpisodicPool } from '../../../test-support/fake-postgres-episodic-pool.js';
import { PostgresEpisodicStore } from '../episodic/postgres-store.js';
import { createEpisodeSearchReads, type EpisodeSearchReadStore } from './episode-search-reads.js';

const AT = '2026-08-09T09:00:00.000Z';

function episode(id: string): Episode {
  return parseEpisode({
    schemaVersion: 2,
    id,
    title: id,
    landmark: `${id} became a landmark.`,
    startedAt: AT,
    endedAt: AT,
    channelId: 'discord:primary',
    participantContactIds: [],
    salience: { score: 0.5 },
    affect: { labels: [] },
    themes: ['continuity'],
    spanRefs: [{ spanId: `${id}-span` }],
    artifactRefs: [],
    provenanceRefs: [],
    createdAt: AT,
    updatedAt: AT,
  });
}

function arc(id: string, sourceEpisodeId: string, targetEpisodeId: string): EpisodeArc {
  return parseEpisodeArc({
    schemaVersion: 1,
    id,
    sourceEpisodeId,
    targetEpisodeId,
    arcKind: 'continuation',
    salience: 0.5,
    confidence: 0.5,
    themes: [],
    spanRefs: [],
    artifactRefs: [],
    provenanceRefs: [],
    createdAt: AT,
    updatedAt: AT,
  });
}

/** Lists the first `listedCount` episodes; the arcs are given newest first. */
function store(episodes: Episode[], arcs: EpisodeArc[], listedCount: number): EpisodeSearchReadStore {
  const touches = (id: string) => (candidate: EpisodeArc): boolean => (
    candidate.sourceEpisodeId === id || candidate.targetEpisodeId === id
  );
  return {
    listEpisodes: vi.fn(async () => episodes.slice(0, listedCount)),
    getEpisodesByIds: vi.fn(async ids => episodes.filter(({ id }) => ids.includes(id))),
    listEpisodeArcsForEpisode: vi.fn(async (id, { limit = 100, offset = 0 } = {}) => (
      arcs.filter(touches(id)).slice(offset, offset + limit)
    )),
    listEpisodeArcsForEpisodes: vi.fn(async (ids, { limit = 100 } = {}) => {
      const newest = new Set(ids.flatMap(id => arcs.filter(touches(id)).slice(0, limit)));
      return arcs.filter(candidate => newest.has(candidate));
    }),
  };
}

/** Ten episodes that lead to one, in the real store: it refuses a whole read for one row it cannot parse. */
async function storedHub(): Promise<{ pool: FakeEpisodicPool; source: PostgresEpisodicStore }> {
  const pool = new FakeEpisodicPool();
  const source = new PostgresEpisodicStore(fromPartial<Pool>(pool));
  await source.createEpisode(episode('hub'));
  for (let index = 0; index < 10; index += 1) {
    await source.createEpisode(episode(`leaf-${index}`));
    await source.writeEpisodeArc(arc(`arc-${index}`, `leaf-${index}`, 'hub'));
  }
  return { pool, source };
}

const page = (offset: number) => ({ direction: 'both', limit: 8, offset }) as const;

describe('createEpisodeSearchReads', () => {
  it('reads what is missing for all known episodes at once', async () => {
    const ids = ['new-1', 'new-2', 'old-1', 'old-2', 'older-1', 'older-2'];
    const source = store(ids.map(episode), [
      arc('arc-a', 'new-1', 'old-1'),
      arc('arc-b', 'new-2', 'old-2'),
      arc('arc-c', 'old-1', 'older-1'),
      arc('arc-d', 'old-2', 'older-2'),
    ], 2);
    const reads = createEpisodeSearchReads(source);

    await reads.listEpisodes({ limit: 2 });
    for (const number of [1, 2]) {
      expect(await reads.listEpisodeArcsForEpisode(`new-${number}`, page(0))).toHaveLength(1);
      expect((await reads.getEpisode(`old-${number}`))?.id).toBe(`old-${number}`);
      expect(await reads.listEpisodeArcsForEpisode(`old-${number}`, page(0))).toHaveLength(2);
      expect((await reads.getEpisode(`older-${number}`))?.id).toBe(`older-${number}`);
    }

    expect(vi.mocked(source.listEpisodeArcsForEpisodes).mock.calls.map(([asked]) => asked))
      .toEqual([['new-1', 'new-2'], ['old-1', 'old-2']]);
    expect(vi.mocked(source.getEpisodesByIds).mock.calls.map(([asked]) => [...new Set(asked)]))
      .toEqual([['old-1', 'old-2'], ['older-1', 'older-2']]);
    expect(source.listEpisodeArcsForEpisode).not.toHaveBeenCalled();
  });

  it('asks the store for the arcs behind those one read can hold', async () => {
    const leaves = Array.from({ length: 1003 }, (_, index) => `leaf-${index}`);
    const arcs = leaves.map(leaf => arc(`arc-${leaf}`, leaf, 'hub'));
    const source = store([episode('hub')], arcs, 1);
    const reads = createEpisodeSearchReads(source);

    expect(await reads.listEpisodeArcsForEpisode('hub', page(992))).toEqual(arcs.slice(992, 1000));
    expect(source.listEpisodeArcsForEpisode).not.toHaveBeenCalled();
    expect(await reads.listEpisodeArcsForEpisode('hub', page(1000))).toEqual(arcs.slice(1000));
  });

  it('is stopped by an unreadable arc only on the page that holds it', async () => {
    const { pool, source } = await storedHub();
    pool.arcs.get('arc-9')!.arc_json = {};
    const together = vi.spyOn(source, 'listEpisodeArcsForEpisodes');
    const reads = createEpisodeSearchReads(source);

    await reads.listEpisodes({ limit: 100 });
    expect(await reads.listEpisodeArcsForEpisode('leaf-0', page(0))).toHaveLength(1);
    expect(await reads.listEpisodeArcsForEpisode('hub', page(0))).toHaveLength(8);
    await expect(reads.listEpisodeArcsForEpisode('hub', page(8)))
      .rejects.toThrow('malformed persisted episode arc "arc-9"');
    expect(together).toHaveBeenCalledTimes(1);
  });

  it('is stopped by an unreadable linked episode only when a walk comes to it', async () => {
    const { pool, source } = await storedHub();
    pool.episodes.get('leaf-9')!.episode_json = {};
    const reads = createEpisodeSearchReads(source);

    expect(await reads.listEpisodeArcsForEpisode('hub', page(0))).toHaveLength(8);
    expect((await reads.getEpisode('leaf-0'))?.id).toBe('leaf-0');
    await expect(reads.getEpisode('leaf-9')).rejects.toThrow('malformed persisted episode "leaf-9"');
  });
});
