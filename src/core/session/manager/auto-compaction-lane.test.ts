import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LLMRequest } from '../../agent/contracts.js';
import { SessionStore } from '../../../persistence/sessions/store.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import { SessionManager } from '../manager.js';

const CHANNEL = 'api:partner';
const HOUR_MS = 3_600_000;
const NOW = Date.now();

const numbersIn = (text: string): number[] => [...text.matchAll(/#(\d+) /gu)].map(match => Number(match[1]));
const say = (number: number, words: number): string => `#${number} ${'garden '.repeat(words)}`;

/** A cut hides every message before it, so by then each of them has to be in a summary. */
describe('what a compaction is given', () => {
  let dir: string;
  let store: SessionStore;
  let manager: SessionManager;
  let summarized: number[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'compaction-capture-'));
    store = new SessionStore(dir);
    manager = new SessionManager(store, {
      dataDir: dir,
      defaultContextWindow: 128_000,
      compactionThresholdPct: 70,
      sessionHistoryBudgetPct: 6,
      modelRoster: { chat: { provider: 'test', model: 'test', contextWindow: 128_000, maxTokens: 4_096 } },
    } as SubstrateConfig);
    summarized = [];
  });

  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const append = (role: 'user' | 'assistant' | 'tool', content: string, at = NOW): void => {
    store.append({ channelId: CHANNEL, role, content, timestamp: at });
  };

  /** Runs the compaction that follows a turn and returns the last message it hid, or 0. */
  async function compactAfterTurn(messageText = 'Hello'): Promise<number> {
    const turnBudgetCharacteristics = { messageText };
    await manager.scheduleAutoCompactionBetweenTurns({
      channelId: CHANNEL,
      turnBudgetCharacteristics,
      capturedRecentEntries: manager.captureAutoCompactionRecentEntries({
        channelId: CHANNEL,
        turnBudgetCharacteristics,
        maxSessionEntryId: store.getRecent(CHANNEL, 1)[0]!.id,
      }),
      systemPrompt: '',
      llmProvider: {
        complete: (request: LLMRequest) => {
          summarized.push(...numbersIn(request.messages.map(message => String(message.content)).join('\n')));
          return Promise.resolve({ content: 'Summary' });
        },
      } as never,
      throwOnFailure: true,
    });
    return store.getCompactionSummaries(CHANNEL).at(-1)?.coveredUpTo ?? 0;
  }

  const hiddenBy = (cut: number, first = 1): number[] => store
    .getEntriesInRange(CHANNEL, first, cut)
    .flatMap(entry => numbersIn(entry.content));

  it('reaches back to the last cut when one long turn fills the window', async () => {
    let cut = 0;
    for (let message = 1; cut === 0; message += 2) {
      const words = message <= 30 ? 230 : 800;
      append('user', say(message, words));
      append('assistant', say(message + 1, words));
      cut = await compactAfterTurn();
    }
    expect(cut).toBeGreaterThan(2);
    expect(summarized).toEqual(hiddenBy(cut));
  });

  it('is not narrowed to the time the last turn asked about', async () => {
    for (let message = 1; message <= 10; message += 1) append('user', say(message, 100), NOW - 30 * HOUR_MS);
    for (let message = 11; message <= 26; message += 1) append('user', say(message, 700));
    const cut = await compactAfterTurn('What did we talk about today?');
    expect(cut).toBeGreaterThan(10);
    expect(summarized).toEqual(hiddenBy(cut));
  });

  it('has room for the many tool calls of an earlier turn', async () => {
    let cut = 0;
    for (let message = 1; cut === 0; message += 2) {
      append('user', say(message, 100));
      if (message === 5) for (let call = 0; call < 80; call += 1) append('tool', 'result '.repeat(900));
      append('assistant', say(message + 1, message <= 21 ? 100 : 3_000));
      cut = await compactAfterTurn();
    }
    expect(cut).toBeGreaterThan(40);
    expect(summarized).toEqual(hiddenBy(cut));
  });

  it('stays bounded when no compaction ran for a long time', async () => {
    for (let message = 1; message <= 400; message += 1) append('user', say(message, 230));
    const cut = await compactAfterTurn();
    expect(summarized).toEqual(hiddenBy(cut, summarized[0]));
    expect(summarized.length).toBeLessThan(60);
  });
});
