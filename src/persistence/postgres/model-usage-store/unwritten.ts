import { MODEL_USAGE_UNKNOWN_DIMENSION } from '../../../shared/telemetry/model-usage-attribution.js';
import type { ModelUsageEvent } from '../../../shared/telemetry/model-usage.js';

/** The columns of `model_usage_events` a spend answer reads. */
export const SPEND_COLUMNS = `
  recorded_at_ms, call_kind, companion_id, service, process, status, slot_key, provider, model,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, provider_cost_usd, estimated_cost_usd
`;

/**
 * Those columns of a row that is not in the ledger. What the provider billed
 * counts before the estimate, so one of the two is enough.
 */
function spendRow(event: ModelUsageEvent) {
  return {
    id: event.id,
    recorded_at_ms: event.recordedAtMs,
    call_kind: event.callKind,
    companion_id: event.attribution.companionId,
    service: event.attribution.service,
    process: event.attribution.process,
    status: event.status,
    slot_key: event.slotKey ?? MODEL_USAGE_UNKNOWN_DIMENSION,
    provider: event.provider,
    model: event.model,
    input_tokens: event.inputTokens,
    output_tokens: event.outputTokens,
    cache_read_tokens: event.cacheReadTokens,
    cache_write_tokens: event.cacheWriteTokens,
    provider_cost_usd: event.providerCostUsd ?? event.estimatedCostUsd ?? null,
  };
}

type SpendRow = ReturnType<typeof spendRow>;

/**
 * What this process has spent and the ledger does not show: rows still being
 * written and rows that were given up. Spend answers count them, so nobody has
 * to wait for a row, and a limit holds while the ledger takes none.
 */
export class UnwrittenModelUsage {
  private readonly open = new Map<string, SpendRow>();
  /**
   * One sum for all given-up rows of a day that are priced alike, with the time
   * of the latest: a ledger may take nothing for a long time.
   */
  private readonly givenUp = new Map<string, SpendRow>();

  begin(event: ModelUsageEvent): void {
    this.open.set(event.id, spendRow(event));
  }

  written(event: ModelUsageEvent): void {
    this.open.delete(event.id);
  }

  giveUp(event: ModelUsageEvent): void {
    this.open.delete(event.id);
    const {
      id: _id, recorded_at_ms, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, provider_cost_usd,
      ...alike
    } = spendRow(event);
    const id = JSON.stringify([event.dayKey, provider_cost_usd !== null, alike]);
    const sum = this.givenUp.get(id);
    this.givenUp.set(id, {
      ...alike,
      id,
      recorded_at_ms: Math.max(recorded_at_ms, sum?.recorded_at_ms ?? 0),
      input_tokens: input_tokens + (sum?.input_tokens ?? 0),
      output_tokens: output_tokens + (sum?.output_tokens ?? 0),
      cache_read_tokens: cache_read_tokens + (sum?.cache_read_tokens ?? 0),
      cache_write_tokens: cache_write_tokens + (sum?.cache_write_tokens ?? 0),
      provider_cost_usd: provider_cost_usd === null ? null : provider_cost_usd + (sum?.provider_cost_usd ?? 0),
    });
  }

  /** A sum that reaches into the window counts in full: rather too much than too little. */
  rowsOf(companionId: string, fromMs: number, nowMs: number): SpendRow[] {
    const sums = [...this.givenUp.values()]
      .map(sum => ({ ...sum, recorded_at_ms: Math.min(sum.recorded_at_ms, nowMs) }));
    return [...this.open.values(), ...sums]
      .filter(row => row.companion_id === companionId && row.recorded_at_ms >= fromMs);
  }
}
