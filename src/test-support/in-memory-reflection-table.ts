import type {
  RecentReflectionRun,
  ReflectionActivity,
  ReflectionMetacognitionJournalEntry,
  ReflectionMetacognitionMirrorStore,
} from '../persistence/journals/reflection-metacognition-journal.js';

function newestFirst(
  left: ReflectionMetacognitionJournalEntry,
  right: ReflectionMetacognitionJournalEntry,
): number {
  return right.occurredAt.localeCompare(left.occurredAt) || right.id.localeCompare(left.id);
}

/** Test double for the reflections table. */
export class InMemoryReflectionTable implements ReflectionMetacognitionMirrorStore {
  readonly rows = new Map<string, ReflectionMetacognitionJournalEntry>();
  /** Ids of every row in the order it was written. */
  readonly writes: string[] = [];
  /** Ids somebody asked for, one list per question. */
  readonly lookups: string[][] = [];
  /** The database does not answer while this is set. */
  away = false;

  async mirrorEntry(entry: ReflectionMetacognitionJournalEntry): Promise<void> {
    this.assertThere();
    this.rows.set(entry.id, entry);
    this.writes.push(entry.id);
  }

  async findMirroredIds(ids: readonly string[]): Promise<Set<string>> {
    this.assertThere();
    this.lookups.push([...ids]);
    return new Set(ids.filter(id => this.rows.has(id)));
  }

  async readActivity(): Promise<ReflectionActivity> {
    this.assertThere();
    const activity = (entries: ReflectionMetacognitionJournalEntry[]) => ({
      count: entries.length,
      latestAt: entries[0]?.occurredAt ?? null,
    });
    return {
      metacognition: activity(this.newest()),
      daily: activity(this.newest().filter(entry => entry.dailyJournalEntryId)),
      reflection: activity(this.newest().filter(entry => entry.reflectionJournalEntryId)),
    };
  }

  async listRecentRuns(
    journal: 'daily' | 'reflection',
    limit: number,
  ): Promise<RecentReflectionRun[]> {
    this.assertThere();
    return this.newest().flatMap((entry) => {
      const id = journal === 'daily' ? entry.dailyJournalEntryId : entry.reflectionJournalEntryId;
      return id
        ? [{
            id,
            templateId: entry.templateId!,
            channelId: entry.channelId!,
            mode: entry.mode!,
            executionSource: entry.executionSource!,
            createdAt: entry.occurredAt,
            reflection: entry.reflection!,
          }]
        : [];
    }).slice(0, limit);
  }

  async readLastRunTimes(): Promise<Map<string, number>> {
    this.assertThere();
    const lastRuns = new Map<string, number>();
    for (const entry of this.newest()) {
      if (entry.kind !== 'reflection_run' || lastRuns.has(entry.templateId!)) continue;
      lastRuns.set(entry.templateId!, Date.parse(entry.occurredAt));
    }
    return lastRuns;
  }

  private newest(): ReflectionMetacognitionJournalEntry[] {
    return [...this.rows.values()].sort(newestFirst);
  }

  private assertThere(): void {
    if (this.away) throw new Error('the database is away');
  }
}
