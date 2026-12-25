import type {
  ModelUsageData,
  ModelUsageExportPort,
  ModelUsagePart,
  ModelUsageQuery,
  ModelUsageQueryPort,
} from '../../../shared/telemetry/model-usage.js';
import type { AdminModelUsageService } from './types.js';
import {
  serializeModelUsageExport,
  type ModelUsageExportFormat,
  type SerializedModelUsageExport,
} from './model-usage-export.js';

/**
 * #49: headline totals and their buckets include companion-private spend. Every
 * other part is detail and shows operator-visible calls only, so the shortfall of
 * a segmented series is exactly the private share and never names a private
 * model or call.
 */
const WHOLE_LEDGER_PARTS: ReadonlySet<ModelUsagePart> = new Set([
  'totals',
  'timeSeries',
  'totalsAndTimeSeries',
  'previousPeriod',
]);

/**
 * Garden's accounting service is deliberately a transparent projection of the immutable ledger.
 * Missing historical prices remain unknown; query-time model catalogs must not silently reprice
 * old calls or make totals, buckets, groups, and exports disagree.
 */
export class AdminModelUsageDataService implements AdminModelUsageService {
  constructor(private readonly store: ModelUsageQueryPort & ModelUsageExportPort) {}

  async getModelUsageData<P extends ModelUsagePart>(
    query: ModelUsageQuery,
    parts: readonly P[],
  ): Promise<ModelUsageData<P>> {
    const wholeLedgerQuery = { ...query };
    delete wholeLedgerQuery.telemetryVisibility;
    const [wholeLedger, details] = await Promise.all([
      this.store.getUsageData(wholeLedgerQuery, parts.filter(part => WHOLE_LEDGER_PARTS.has(part))),
      this.store.getUsageData(
        { ...wholeLedgerQuery, telemetryVisibility: 'operator_visible' },
        parts.filter(part => !WHOLE_LEDGER_PARTS.has(part)),
      ),
    ]);
    const answer = { ...details, ...wholeLedger } as Partial<ModelUsageData>;
    if (answer.recentEvents) {
      answer.recentEvents = answer.recentEvents
        .filter(event => event.telemetryVisibility !== 'companion_private');
    }
    return answer as ModelUsageData<P>;
  }

  async exportModelUsageData(
    query: ModelUsageQuery,
    format: ModelUsageExportFormat,
  ): Promise<SerializedModelUsageExport> {
    return serializeModelUsageExport(await this.store.exportUsageEvents(query), format);
  }
}
