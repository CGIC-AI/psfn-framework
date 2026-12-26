import type { Pool } from 'pg';
import { queryOne, queryRows } from '../../postgres.js';
import type {
  FleetModelUsageQuery,
  FleetModelUsageSummary,
  ModelUsageAttributionCoverage,
  ModelUsageBreakdown,
  ModelUsageBudgetSpendSnapshot,
  ModelUsageBudgetPricingRate,
  ModelUsageBudgetScope,
  ModelUsageData,
  ModelUsageDimensionTimeBucket,
  ModelUsageExportData,
  ModelUsageEvent,
  ModelUsageForReconciliation,
  ModelUsageGroup,
  ModelUsagePart,
  ModelUsageParts,
  ModelUsagePeriodComparison,
  ModelUsageQuery,
  ModelUsageReconciliationQuery,
  ModelUsageResolvedRange,
  ModelUsageTimeBucket,
  ModelUsageTotals,
} from '../../../shared/telemetry/model-usage.js';
import {
  MODEL_USAGE_GROUP_DIMENSIONS,
  MODEL_USAGE_UNKNOWN_DIMENSION,
} from '../../../shared/telemetry/model-usage-attribution.js';
import { roundModelUsageUsd } from '../../../shared/telemetry/model-usage-accounting.js';
import {
  createModelUsageBucketBoundaries,
  modelUsageRangeName,
  resolveModelUsageRange,
  resolvePreviousModelUsagePeriod,
} from '../../../shared/telemetry/model-usage-range.js';
import { isRfc4122Uuid } from '../../../shared/utils/types.js';
import {
  dayKey,
  inputNonNegativeInteger,
  monthKey,
  nonNegativeCost,
  nonNegativeInteger,
} from './common.js';
import type {
  BreakdownRow,
  BudgetSpendRow,
  CoverageRow,
  DimensionTimeBucketRow,
  FleetAllTokenTotalsRow,
  FleetTokenTotalsRow,
  GroupRow,
  ModelUsageEventRow,
  PreparedModelUsageQuery,
  SqlWhere,
  TimeBucketRow,
  TotalsRow,
} from './rows.js';
import {
  DEFAULT_TOP_N,
  appendCompanionAllowlist,
  buildWhere,
  normalizeLimit,
  normalizeModelUsageBudgetPricing,
  normalizeQuery,
  normalizeQueryText,
  splitByChargeability,
} from './query-input.js';
import {
  MODEL_USAGE_AGGREGATE_SQL,
  MODEL_USAGE_DIMENSION_SQL,
  addFleetTokenTotals,
  addModelUsageTotals,
  appendEventCursor,
  decodeEventCursor,
  emptyModelUsageTotals,
  encodeEventCursor,
  groupComparator,
  mapBreakdown,
  mapEventRow,
  mapExportRow,
  mapFleetTokenTotals,
  mapTotals,
} from './query-support.js';
import { SPEND_COLUMNS, type UnwrittenModelUsage } from './unwritten.js';

const DEFAULT_BREAKDOWN_LIMIT = 20;
const MAX_EXPORT_ROWS = 50_000;
const MAX_DIMENSION_TIME_SERIES_ROWS = 5_000;
const MODEL_KEY_SQL = "provider || ':' || model";
/** Parts that show where the range starts. */
const PARTS_WITH_RANGE_START: ReadonlySet<ModelUsagePart> = new Set([
  'resolvedRange',
  'timeSeries',
  'totalsAndTimeSeries',
  'seriesByModel',
]);

export class PostgresModelUsageQueries {
  constructor(
    private readonly pool: Pool,
    private readonly companionId: string | undefined,
    private readonly waitUntilReady: () => Promise<void>,
    private readonly unwritten: UnwrittenModelUsage,
  ) {}

  async getUsageData<P extends ModelUsagePart>(
    query: ModelUsageQuery,
    parts: readonly P[],
  ): Promise<ModelUsageData<P>> {
    await this.waitUntilReady();
    const { query: normalizedQuery, resolvedRange, where } = await this.prepareQuery(query, parts);
    const read: { [Part in ModelUsagePart]-?: () => ModelUsageParts[Part] | Promise<ModelUsageParts[Part]> } = {
      resolvedRange: () => resolvedRange,
      totals: () => this.queryTotals(where),
      timeSeries: () => this.queryTimeSeries(where, resolvedRange),
      totalsAndTimeSeries: () => this.queryTotalsAndTimeSeries(where, resolvedRange),
      previousPeriod: () => this.queryPreviousPeriod(normalizedQuery, resolvedRange),
      seriesByModel: () => this.querySeriesByModel(where, resolvedRange),
      groups: () => this.queryGroups(where, normalizedQuery),
      eventPage: () => this.queryEventPage(where, normalizedQuery),
      byModel: () => this.queryBreakdown(where, MODEL_KEY_SQL),
      byPurpose: () => this.queryBreakdown(where, 'purpose'),
      byTool: () => this.queryBreakdown(where, 'tool_name'),
      byChannel: () => this.queryBreakdown(where, 'channel_id'),
      byCallKind: () => this.queryBreakdown(where, 'call_kind'),
      attributionCoverage: () => this.queryAttributionCoverage(where),
      recentEvents: () => this.queryRecentEvents(where, normalizedQuery.limit),
    };
    const answers = await Promise.all(parts.map(async part => [part, await read[part]()] as const));
    return { query: normalizedQuery, ...Object.fromEntries(answers) } as ModelUsageData<P>;
  }

  async getUsageForReconciliation(
    query: ModelUsageReconciliationQuery,
  ): Promise<ModelUsageForReconciliation> {
    await this.waitUntilReady();
    const where = splitByChargeability(buildWhere(normalizeQuery(query, this.companionId)));
    const [chargeable, others] = await Promise.all([
      this.queryAllEvents(where.chargeable),
      this.queryTotals(where.others),
    ]);
    return { chargeable, others };
  }

  async exportUsageEvents(query: ModelUsageQuery = {}): Promise<ModelUsageExportData> {
    await this.waitUntilReady();
    const prepared = await this.prepareQuery({ ...query, cursor: undefined }, ['resolvedRange']);
    const rows = await queryRows<ModelUsageEventRow>(this.pool, `
      SELECT *
      FROM model_usage_events
      ${prepared.where.clause}
      ORDER BY recorded_at_ms ASC, id ASC
      LIMIT ${MAX_EXPORT_ROWS + 1}
    `, prepared.where.values);
    if (rows.length > MAX_EXPORT_ROWS) {
      throw new Error(`Model usage export exceeds the ${MAX_EXPORT_ROWS} row safety limit`);
    }
    return {
      query: prepared.query,
      resolvedRange: prepared.resolvedRange,
      rows: rows.map(row => mapExportRow(mapEventRow(row))),
    };
  }

  private async prepareQuery(
    query: ModelUsageQuery,
    parts: readonly ModelUsagePart[],
    nowMs = Date.now(),
  ): Promise<PreparedModelUsageQuery> {
    const normalizedQuery = normalizeQuery(query, this.companionId);
    const startIsOpen = modelUsageRangeName(normalizedQuery) === 'all';
    const startIsShown = parts.some(part => PARTS_WITH_RANGE_START.has(part));
    const allSinceMs = startIsOpen && startIsShown
      ? await this.queryEarliestEvent(buildWhere(normalizedQuery))
      : undefined;
    const resolvedRange = resolveModelUsageRange(normalizedQuery, {
      nowMs,
      ...(allSinceMs !== undefined ? { allSinceMs } : {}),
    });
    const canonicalQuery: ModelUsageQuery = {
      ...normalizedQuery,
      range: resolvedRange.range,
      timezone: resolvedRange.timezone,
    };
    const where = buildWhere({
      ...canonicalQuery,
      // An open start that was not looked up is no bound: the resolved one stands for an empty ledger.
      sinceMs: startIsOpen && !startIsShown ? undefined : resolvedRange.sinceMs,
      untilMs: resolvedRange.untilMs,
    });
    return { query: canonicalQuery, resolvedRange, where };
  }

  private async queryEarliestEvent(where: SqlWhere): Promise<number | undefined> {
    const earliest = await queryOne<{ earliest_ms: number | string | null }>(this.pool, `
      SELECT MIN(recorded_at_ms) AS earliest_ms
      FROM model_usage_events
      ${where.clause}
    `, where.values);
    return earliest?.earliest_ms === null || earliest?.earliest_ms === undefined
      ? undefined
      : nonNegativeInteger(earliest.earliest_ms);
  }

  async getFleetModelUsageSummary(
    query: FleetModelUsageQuery,
    companionIds: readonly string[],
    nowMs = Date.now(),
  ): Promise<FleetModelUsageSummary> {
    await this.waitUntilReady();
    if (this.companionId !== undefined) {
      throw new Error('Fleet model-usage summary requires the fleet-scoped model usage store');
    }
    const allowedQueryFields = new Set(['range', 'timezone', 'sinceMs', 'untilMs']);
    if (Object.keys(query).some(field => !allowedQueryFields.has(field))) {
      throw new Error('Fleet model-usage summary query contains unsupported fields');
    }
    if (companionIds.length === 0 || companionIds.length > 256) {
      throw new Error('Fleet model-usage summary requires 1-256 authorized companions');
    }
    const authorizedCompanionIds = [...companionIds];
    if (authorizedCompanionIds.some(companionId => !isRfc4122Uuid(companionId))) {
      throw new Error('Fleet model-usage summary companion IDs must be RFC-4122 UUIDs');
    }
    if (new Set(authorizedCompanionIds).size !== authorizedCompanionIds.length) {
      throw new Error('Fleet model-usage summary companion IDs must be unique');
    }
    authorizedCompanionIds.sort((left, right) => left.localeCompare(right));
    const now = inputNonNegativeInteger(nowMs, 'nowMs');
    const normalizedQuery = normalizeQuery(query);
    let resolvedRange: ModelUsageResolvedRange;
    let rows: FleetTokenTotalsRow[];
    if (modelUsageRangeName(normalizedQuery) === 'all') {
      const preliminaryRange = resolveModelUsageRange(normalizedQuery, { nowMs: now });
      const allRows = await queryRows<FleetAllTokenTotalsRow>(this.pool, `
        WITH authorized_companions AS (
          SELECT UNNEST($1::text[]) AS companion_id
        ),
        fleet_events AS (
          SELECT event.*
          FROM model_usage_events AS event
          INNER JOIN authorized_companions USING (companion_id)
          WHERE event.recorded_at_ms < $2
        ),
        fleet_bounds AS (
          SELECT MIN(recorded_at_ms) AS earliest_ms
          FROM fleet_events
        )
        SELECT
          authorized.companion_id,
          COUNT(event.id) AS calls,
          COALESCE(SUM(event.input_tokens), 0) AS input_tokens,
          COALESCE(SUM(event.output_tokens), 0) AS output_tokens,
          COALESCE(SUM(event.cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(event.cache_write_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(event.total_tokens), 0) AS total_tokens,
          bounds.earliest_ms
        FROM authorized_companions AS authorized
        CROSS JOIN fleet_bounds AS bounds
        LEFT JOIN fleet_events AS event USING (companion_id)
        GROUP BY authorized.companion_id, bounds.earliest_ms
        ORDER BY authorized.companion_id ASC
      `, [authorizedCompanionIds, preliminaryRange.untilMs]);
      const earliestMs = allRows.at(0)?.earliest_ms;
      resolvedRange = resolveModelUsageRange(normalizedQuery, {
        nowMs: now,
        ...(earliestMs !== null && earliestMs !== undefined
          ? { allSinceMs: nonNegativeInteger(earliestMs) }
          : {}),
      });
      rows = allRows;
    } else {
      const prepared = await this.prepareQuery(query, ['resolvedRange'], now);
      const where = appendCompanionAllowlist(prepared.where, authorizedCompanionIds);
      resolvedRange = prepared.resolvedRange;
      rows = await queryRows<FleetTokenTotalsRow>(this.pool, `
        SELECT
          companion_id,
          COUNT(*) AS calls,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(total_tokens), 0) AS total_tokens
        FROM model_usage_events
        ${where.clause}
        GROUP BY companion_id
        ORDER BY companion_id ASC
      `, where.values);
    }
    const byCompanionId = new Map(rows.map(row => [row.companion_id, row]));
    const companions = authorizedCompanionIds.map(companionId => ({
      companionId,
      usage: mapFleetTokenTotals(byCompanionId.get(companionId)),
    }));
    const combined = companions.reduce(
      (total, companion) => addFleetTokenTotals(total, companion.usage),
      mapFleetTokenTotals(),
    );
    return {
      resolvedRange,
      combined,
      companions,
    };
  }

  async getModelBudgetSpend(
    nowMs = Date.now(),
    scope?: ModelUsageBudgetScope,
    pricing: readonly ModelUsageBudgetPricingRate[] = [],
  ): Promise<ModelUsageBudgetSpendSnapshot> {
    const normalizedPricing = normalizeModelUsageBudgetPricing(pricing);
    await this.waitUntilReady();
    const now = inputNonNegativeInteger(nowMs, 'nowMs');
    const accountingStart = scope?.accountingStartMs === undefined
      ? undefined
      : inputNonNegativeInteger(scope.accountingStartMs, 'accountingStartMs');
    if (accountingStart !== undefined && !Number.isSafeInteger(accountingStart)) {
      throw new Error('accountingStartMs must be a non-negative safe integer');
    }
    if (accountingStart !== undefined && accountingStart > now) {
      throw new Error('accountingStartMs cannot be later than nowMs');
    }
    const requestedCompanionId = normalizeQueryText(scope?.companionId, 'companionId');
    if (this.companionId && requestedCompanionId && requestedCompanionId !== this.companionId) {
      throw new Error(
        `Model budget companionId ${JSON.stringify(requestedCompanionId)} does not match `
        + `the store tenant ${JSON.stringify(this.companionId)}`,
      );
    }
    const budgetCompanionId = this.companionId ?? requestedCompanionId;
    if (!budgetCompanionId) {
      throw new Error('Fleet model budget queries require an explicit companionId');
    }
    const attributionService = scope?.attribution
      ? normalizeQueryText(scope.attribution.service, 'attribution.service')
      : undefined;
    const attributionProcess = scope?.attribution
      ? normalizeQueryText(scope.attribution.process, 'attribution.process')
      : undefined;
    if (scope?.attribution && (!attributionService || !attributionProcess)) {
      throw new Error('Model budget attribution scope requires a service and a process');
    }
    const nowDate = new Date(now);
    const day = dayKey(now);
    const month = monthKey(now);
    const windowDayStartMs = Date.parse(`${day}T00:00:00.000Z`);
    const windowMonthStartMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1);
    const dayStartMs = Math.max(windowDayStartMs, accountingStart ?? windowDayStartMs);
    const monthStartMs = Math.max(windowMonthStartMs, accountingStart ?? windowMonthStartMs);
    const serializedPricing = normalizedPricing.map(rate => ({
      slot_key: rate.slotKey,
      provider: rate.provider,
      model: rate.model,
      input_per_1m_usd: rate.inputPer1MUsd,
      output_per_1m_usd: rate.outputPer1MUsd,
      cache_read_per_1m_usd: rate.cacheReadPer1MUsd,
      cache_write_per_1m_usd: rate.cacheWritePer1MUsd,
    }));
    const row = await queryOne<BudgetSpendRow>(this.pool, `
      WITH pricing AS (
        SELECT *
        FROM jsonb_to_recordset($5::jsonb) AS rate(
          slot_key TEXT,
          provider TEXT,
          model TEXT,
          input_per_1m_usd NUMERIC,
          output_per_1m_usd NUMERIC,
          cache_read_per_1m_usd NUMERIC,
          cache_write_per_1m_usd NUMERIC
        )
      ), events AS (
        SELECT ${SPEND_COLUMNS} FROM model_usage_events
        UNION ALL
        -- A row can get into the ledger before this process hears of it.
        SELECT ${SPEND_COLUMNS}
        FROM jsonb_populate_recordset(NULL::model_usage_events, $8::jsonb) AS unwritten
        WHERE NOT EXISTS (
          SELECT 1 FROM model_usage_events AS written WHERE written.id = unwritten.id
        )
      ), budget_events AS (
        SELECT
          event.recorded_at_ms,
          -- lomm1: what the provider billed wins over the local estimate, as
          -- it does for the row's effective cost; a row without either is
          -- repriced at the slot's current rate on success (21c4v: a Jev
          -- decision priced only by the provider is known cost). Rows with
          -- none of these stay unknown and fail closed.
          COALESCE(
            event.provider_cost_usd,
            event.estimated_cost_usd,
            CASE WHEN event.status = 'success' AND rate.slot_key IS NOT NULL THEN
              (
                event.input_tokens * rate.input_per_1m_usd
                + event.output_tokens * rate.output_per_1m_usd
                + event.cache_read_tokens * rate.cache_read_per_1m_usd
                + event.cache_write_tokens * rate.cache_write_per_1m_usd
              ) / 1000000::NUMERIC
            END
          ) AS resolved_estimated_cost_usd
        FROM events AS event
        LEFT JOIN pricing AS rate
          ON rate.slot_key = event.slot_key
          AND rate.provider = event.provider
          AND rate.model = event.model
        WHERE event.recorded_at_ms >= $2
          AND event.recorded_at_ms <= $3
          AND event.call_kind IN ('chat', 'completion')
          AND event.companion_id = $4
          AND ($6::TEXT IS NULL OR event.service = $6::TEXT)
          AND ($7::TEXT IS NULL OR event.process = $7::TEXT)
      )
      SELECT
        COALESCE(SUM(resolved_estimated_cost_usd) FILTER (
          WHERE recorded_at_ms >= $1
        ), 0) AS daily_estimated_cost_usd,
        COALESCE(SUM(resolved_estimated_cost_usd), 0) AS monthly_estimated_cost_usd,
        COUNT(*) FILTER (
          WHERE recorded_at_ms >= $1 AND resolved_estimated_cost_usd IS NULL
        ) AS daily_unknown_cost_attempts,
        COUNT(*) FILTER (
          WHERE resolved_estimated_cost_usd IS NULL
        ) AS monthly_unknown_cost_attempts
      FROM budget_events
    `, [
      dayStartMs,
      monthStartMs,
      now,
      budgetCompanionId,
      JSON.stringify(serializedPricing),
      attributionService ?? null,
      attributionProcess ?? null,
      JSON.stringify(this.unwritten.rowsOf(budgetCompanionId, monthStartMs, now)),
    ]);
    return {
      dayKey: day,
      monthKey: month,
      dailyEstimatedCostUsd: roundModelUsageUsd(nonNegativeCost(row?.daily_estimated_cost_usd) ?? 0),
      monthlyEstimatedCostUsd: roundModelUsageUsd(nonNegativeCost(row?.monthly_estimated_cost_usd) ?? 0),
      dailyUnknownCostAttempts: nonNegativeInteger(row?.daily_unknown_cost_attempts),
      monthlyUnknownCostAttempts: nonNegativeInteger(row?.monthly_unknown_cost_attempts),
    };
  }

  private async queryTotals(where: SqlWhere): Promise<ModelUsageTotals> {
    const row = await queryOne<TotalsRow>(this.pool, `
      SELECT
        ${MODEL_USAGE_AGGREGATE_SQL}
      FROM model_usage_events
      ${where.clause}
    `, where.values);
    return mapTotals(row);
  }

  private async queryBreakdown(where: SqlWhere, expression: string): Promise<ModelUsageBreakdown[]> {
    const rows = await queryRows<BreakdownRow>(this.pool, `
      SELECT
        ${expression} AS key,
        ${MODEL_USAGE_AGGREGATE_SQL}
      FROM model_usage_events
      ${where.clause}
      GROUP BY key
      ORDER BY total_cost_usd DESC, total_tokens DESC, calls DESC, key ASC
      LIMIT ${DEFAULT_BREAKDOWN_LIMIT}
    `, where.values);
    return rows.map(mapBreakdown);
  }

  private async queryPreviousPeriod(
    query: ModelUsageQuery,
    range: ModelUsageResolvedRange,
  ): Promise<ModelUsagePeriodComparison | undefined> {
    const period = resolvePreviousModelUsagePeriod(range);
    return period && { ...period, totals: await this.queryTotals(buildWhere({ ...query, ...period })) };
  }

  private async queryTimeSeries(
    where: SqlWhere,
    range: ModelUsageResolvedRange,
  ): Promise<ModelUsageTimeBucket[]> {
    return fillTimeBuckets(range, await this.queryBuckets(where, range, 'bucket_start_ms'));
  }

  private async queryTotalsAndTimeSeries(
    where: SqlWhere,
    range: ModelUsageResolvedRange,
  ): Promise<ModelUsageParts['totalsAndTimeSeries']> {
    const rows = await this.queryBuckets(where, range, 'GROUPING SETS ((), (bucket_start_ms))');
    return {
      totals: mapTotals(rows.find(row => row.bucket_start_ms === null)),
      timeSeries: fillTimeBuckets(range, rows.filter(row => row.bucket_start_ms !== null)),
    };
  }

  private async queryBuckets(
    where: SqlWhere,
    range: ModelUsageResolvedRange,
    grouping: string,
  ): Promise<TimeBucketRow[]> {
    const { bucketStart, values } = bucketStartSql(where, range);
    return await queryRows<TimeBucketRow>(this.pool, `
      SELECT
        ${bucketStart} AS bucket_start_ms,
        ${MODEL_USAGE_AGGREGATE_SQL}
      FROM model_usage_events
      ${where.clause}
      GROUP BY ${grouping}
    `, values);
  }

  private async querySeriesByModel(
    where: SqlWhere,
    range: ModelUsageResolvedRange,
  ): Promise<ModelUsageDimensionTimeBucket[]> {
    const { bucketStart, values } = bucketStartSql(where, range);
    const rows = await queryRows<DimensionTimeBucketRow>(this.pool, `
      SELECT
        ${bucketStart} AS bucket_start_ms,
        ${MODEL_KEY_SQL} AS series_key,
        ${MODEL_USAGE_AGGREGATE_SQL}
      FROM model_usage_events
      ${where.clause}
      GROUP BY bucket_start_ms, series_key
      ORDER BY bucket_start_ms ASC, series_key
      LIMIT ${MAX_DIMENSION_TIME_SERIES_ROWS + 1}
    `, values);
    if (rows.length > MAX_DIMENSION_TIME_SERIES_ROWS) {
      throw new Error(`Model usage series by model exceeds the ${MAX_DIMENSION_TIME_SERIES_ROWS}-row safety limit`);
    }
    const boundaries = new Map(createModelUsageBucketBoundaries(range).map(boundary => (
      [boundary.startMs, boundary] as const
    )));
    return rows.map(row => ({
      key: row.series_key?.trim() || MODEL_USAGE_UNKNOWN_DIMENSION,
      ...bucketOf(boundaries, row),
      ...mapTotals(row),
    }));
  }

  private async queryGroups(where: SqlWhere, query: ModelUsageQuery): Promise<ModelUsageGroup[]> {
    const dimensions = query.groupBy ?? [];
    if (dimensions.length === 0) return [];
    const expressions = dimensions.map(dimension => MODEL_USAGE_DIMENSION_SQL[dimension]);
    const rows = await queryRows<GroupRow>(this.pool, `
      SELECT
        ${expressions[0]} AS dimension_0,
        ${expressions[1] ?? 'NULL::text'} AS dimension_1,
        FALSE AS is_other,
        0 AS sort_rank,
        ${MODEL_USAGE_AGGREGATE_SQL}
      FROM model_usage_events
      ${where.clause}
      GROUP BY ${expressions.join(', ')}
      LIMIT 5001
    `, where.values);
    if (rows.length > 5_000) {
      throw new Error('Model usage grouping exceeds the 5000-group safety limit');
    }
    const groups = rows.map((row): ModelUsageGroup => ({
      dimensions: Object.fromEntries(dimensions.map((dimension, index) => [
        dimension,
        (index === 0 ? row.dimension_0 : row.dimension_1)?.trim() || MODEL_USAGE_UNKNOWN_DIMENSION,
      ])),
      isOther: false,
      metrics: mapTotals(row),
    }));
    groups.sort(groupComparator(query));
    const topN = query.topN ?? DEFAULT_TOP_N;
    if (groups.length <= topN) return groups;
    const visible = groups.slice(0, topN);
    const otherMetrics = groups.slice(topN).reduce(
      (total, group) => addModelUsageTotals(total, group.metrics),
      emptyModelUsageTotals(),
    );
    return [...visible, {
      dimensions: Object.fromEntries(dimensions.map(dimension => [dimension, 'Other'])),
      isOther: true,
      metrics: otherMetrics,
    }];
  }

  private async queryEventPage(where: SqlWhere, query: ModelUsageQuery): Promise<ModelUsageParts['eventPage']> {
    const order = query.eventOrder ?? 'recent';
    const limit = normalizeLimit(query.limit);
    const cursor = query.cursor ? decodeEventCursor(query.cursor, query) : undefined;
    const cursorWhere = appendEventCursor(where, order, cursor);
    const orderBy = order === 'recent'
      ? 'recorded_at_ms DESC, id DESC'
      : 'COALESCE(effective_cost_usd, 0) DESC, recorded_at_ms DESC, id DESC';
    const rows = await queryRows<ModelUsageEventRow>(this.pool, `
      SELECT *
      FROM model_usage_events
      ${cursorWhere.clause}
      ORDER BY ${orderBy}
      LIMIT ${limit + 1}
    `, cursorWhere.values);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(mapEventRow);
    const last = items.at(-1);
    return {
      order,
      items,
      hasMore,
      nextCursor: hasMore && last ? encodeEventCursor(last, order, query) : null,
    };
  }

  private async queryAttributionCoverage(where: SqlWhere): Promise<ModelUsageAttributionCoverage> {
    const coverageColumns = MODEL_USAGE_GROUP_DIMENSIONS.flatMap((dimension, index) => {
      const expression = MODEL_USAGE_DIMENSION_SQL[dimension];
      return [
        `COUNT(*) FILTER (WHERE ${expression} <> '${MODEL_USAGE_UNKNOWN_DIMENSION}') AS known_${index}`,
        `COUNT(*) FILTER (WHERE ${expression} = '${MODEL_USAGE_UNKNOWN_DIMENSION}') AS unknown_${index}`,
      ];
    });
    const row = await queryOne<CoverageRow>(this.pool, `
      SELECT
        COUNT(*) AS total_calls,
        ${coverageColumns.join(',\n        ')}
      FROM model_usage_events
      ${where.clause}
    `, where.values);
    const totalCalls = nonNegativeInteger(row?.total_calls);
    return {
      totalCalls,
      byDimension: Object.fromEntries(MODEL_USAGE_GROUP_DIMENSIONS.map((dimension, index) => {
        const knownCalls = nonNegativeInteger(row?.[`known_${index}`]);
        const unknownCalls = nonNegativeInteger(row?.[`unknown_${index}`]);
        return [dimension, {
          knownCalls,
          unknownCalls,
          coveragePercent: totalCalls === 0 ? 0 : Math.round((knownCalls / totalCalls) * 10_000) / 100,
        }];
      })) as ModelUsageAttributionCoverage['byDimension'],
    };
  }

  private async queryRecentEvents(where: SqlWhere, limit: number | undefined): Promise<ModelUsageEvent[]> {
    const rows = await queryRows<ModelUsageEventRow>(this.pool, `
      SELECT *
      FROM model_usage_events
      ${where.clause}
      ORDER BY recorded_at_ms DESC, id DESC
      LIMIT ${normalizeLimit(limit)}
    `, where.values);
    return rows.map(mapEventRow);
  }

  private async queryAllEvents(where: SqlWhere): Promise<ModelUsageEvent[]> {
    const rows = await queryRows<ModelUsageEventRow>(this.pool, `
      SELECT *
      FROM model_usage_events
      ${where.clause}
      ORDER BY recorded_at_ms ASC, logical_call_id ASC, attempt ASC, id ASC
    `, where.values);
    return rows.map(mapEventRow);
  }
}

function bucketStartSql(
  where: SqlWhere,
  range: ModelUsageResolvedRange,
): { bucketStart: string; values: unknown[] } {
  if (range.bucket === 'hour') {
    return { bucketStart: 'FLOOR(recorded_at_ms / 3600000.0) * 3600000', values: where.values };
  }
  const timezone = `$${where.values.length + 1}`;
  return {
    bucketStart: `EXTRACT(EPOCH FROM (date_trunc('${range.bucket}', to_timestamp(recorded_at_ms / 1000.0) AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone})) * 1000`,
    values: [...where.values, range.timezone],
  };
}

/**
 * The bucket of the range a row belongs to. The database cuts local days by its own time zone rules, which can differ
 * from those of this process. A bucket only the database knows is refused: its calls would count in the totals and
 * show in no bar.
 */
function bucketOf<T>(buckets: ReadonlyMap<number, T>, row: TimeBucketRow): T {
  const bucket = buckets.get(nonNegativeInteger(row.bucket_start_ms));
  if (bucket === undefined) throw new Error('Model usage series returned an out-of-range model bucket');
  return bucket;
}

/** Every bucket of the range, also those without a call. */
function fillTimeBuckets(
  range: ModelUsageResolvedRange,
  rows: readonly TimeBucketRow[],
): ModelUsageTimeBucket[] {
  const buckets = new Map(createModelUsageBucketBoundaries(range).map(boundary => (
    [boundary.startMs, { ...boundary, ...emptyModelUsageTotals() }] as const
  )));
  for (const row of rows) Object.assign(bucketOf(buckets, row), mapTotals(row));
  return [...buckets.values()];
}
