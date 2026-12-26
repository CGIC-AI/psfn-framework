import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import {
  captureWire,
  makeZaiReasoningWireConfig,
  ZAI_WIRE_KEY_ENV,
} from '../../test-support/reasoning-wire.js';
import { createEnvCredentialVault } from '../../boundary/custody/credential-vault.js';
import { LLMClient } from '../../primitives/llm/client.js';
import { PiProviderRuntime } from '../../primitives/llm/provider-runtime.js';
import { createPostgresPool } from '../postgres.js';
import { PostgresModelUsageStore } from './model-usage-store.js';

const TEST_IMAGE = 'postgres:16.8-alpine';
const INTEGRATION_TIMEOUT_MS = 120_000;

let harness: PostgresTestHarness | null = null;
const tempDirs: string[] = [];

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: TEST_IMAGE });
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  if (harness) await harness.stop();
}, INTEGRATION_TIMEOUT_MS);

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface LedgerRow {
  output_tokens: string | number;
  estimated_output_cost_usd: string | number;
  estimated_cost_usd: string | number;
  metadata_json: Record<string, unknown>;
}

// psfn-framework-rb7v1: a reasoning call on the z.ai glm-5.3 card, through the
// real LLMClient, pi-ai and the Postgres ledger; only the network is stubbed.
// z.ai documents `usage.completion_tokens` as the output count and no
// reasoning breakdown, yet its coding endpoint does send
// completion_tokens_details.reasoning_tokens, always within completion_tokens
// (soak ledger, 146 glm-5.3 rows, 2026-11-28). Both shapes are covered.
describe('reasoning tokens in the usage ledger', () => {
  it('books the reasoning inside output at the output rate and records the breakdown and effort', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-reasoning',
      allowExitOnIdle: true,
      max: 1,
    });
    const config = makeZaiReasoningWireConfig({
      credentialVault: createEnvCredentialVault({ [ZAI_WIRE_KEY_ENV]: 'test-zai-key' }),
    });
    tempDirs.push(config.dataDir);
    const bodies = captureWire({
      reply: index => ({
        reasoningContent: 'Weighing the question before answering.',
        content: 'ok',
        promptTokens: 2_000,
        completionTokens: 600,
        ...(index === 0 ? { reasoningTokens: 450 } : {}),
      }),
    });
    try {
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      const client = new LLMClient(config, { runtime: new PiProviderRuntime(undefined, config), usageRecorder: store });
      const context = { systemPrompt: 'System', messages: [{ role: 'user' as const, content: 'think, then answer' }] };
      const reported = await client.complete(context, 'background', {
        disableRetry: true,
        modelHint: { thinkingEffort: 'high' },
      });
      await client.complete(context, 'background', { disableRetry: true, modelHint: { thinkingEffort: 'low' } });

      expect(reported.usageDetails).toMatchObject({ output: 600, reasoning: 450 });
      expect(bodies.map(body => body.reasoning_effort)).toEqual(['high', 'low']);

      await store.finishOpenBookings();
      const rows = (await pool.query<LedgerRow>(
        `SELECT output_tokens, estimated_output_cost_usd, estimated_cost_usd, metadata_json
           FROM model_usage_events ORDER BY recorded_at_ms, attempt`,
      )).rows;
      expect(rows).toHaveLength(2);
      // 2000 x 1.40 + 600 x 4.40 per 1M: the 450 reasoning tokens are priced once, inside output.
      for (const row of rows) {
        expect(Number(row.output_tokens)).toBe(600);
        expect(Number(row.estimated_output_cost_usd)).toBeCloseTo(0.00264, 9);
        expect(Number(row.estimated_cost_usd)).toBeCloseTo(0.00544, 9);
      }
      expect(rows[0]!.metadata_json).toMatchObject({ reasoningEffort: 'high', reasoningTokens: 450 });
      // No breakdown reported (z.ai's documented usage shape): the output is still billed in full.
      expect(rows[1]!.metadata_json).toMatchObject({ reasoningEffort: 'low' });
      expect(rows[1]!.metadata_json).not.toHaveProperty('reasoningTokens');
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);
});
