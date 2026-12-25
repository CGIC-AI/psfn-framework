import type {
  RunChargeLedger,
  RunChargeReconciliationQuery,
} from '../../../shared/telemetry/charge-ledger.js';
import {
  reconcileChargeCosts,
  type ChargeCostReconciliationQuery,
  type ChargeCostReconciliationSummary,
} from '../../../shared/telemetry/charge-cost-reconciliation.js';
import type {
  ModelUsageReconciliationQuery,
  ModelUsageReconciliationQueryPort,
} from '../../../shared/telemetry/model-usage.js';
import type { AdminChargeCostReconciliationService } from './types.js';

type ChargeLedgerReconciliationPort = Pick<RunChargeLedger, 'listReconciliationEntries'>;

export class AdminChargeCostReconciliationDataService implements AdminChargeCostReconciliationService {
  private readonly tenantCompanionId: string;

  constructor(
    private readonly chargeLedger: ChargeLedgerReconciliationPort,
    private readonly modelUsage: ModelUsageReconciliationQueryPort,
    tenantCompanionId: string,
  ) {
    this.tenantCompanionId = tenantCompanionId.trim();
    if (!this.tenantCompanionId) {
      throw new Error('Charge-cost reconciliation requires a companion tenant');
    }
  }

  async getChargeCostReconciliation(
    query: ChargeCostReconciliationQuery = {},
  ): Promise<ChargeCostReconciliationSummary> {
    if (query.companionId && query.companionId !== this.tenantCompanionId) {
      throw new Error(`Charge-cost query companion ${JSON.stringify(query.companionId)} is outside the reconciliation tenant`);
    }
    const chargeQuery: RunChargeReconciliationQuery = {
      ...(query.sinceMs !== undefined ? { sinceMs: query.sinceMs } : {}),
      ...(query.untilMs !== undefined ? { untilMs: query.untilMs } : {}),
    };
    const usageQuery: ModelUsageReconciliationQuery = {
      ...(query.sinceMs !== undefined ? { sinceMs: query.sinceMs } : {}),
      ...(query.untilMs !== undefined ? { untilMs: query.untilMs } : {}),
      companionId: this.tenantCompanionId,
      ...(query.channelId ? { channelId: query.channelId } : {}),
      ...(query.lane ? { chargeLane: query.lane } : {}),
      ...(query.surface ? { chargeSurface: query.surface } : {}),
      ...(query.runId ? { chargeRunId: query.runId } : {}),
      ...(query.rootRunId ? { chargeRootRunId: query.rootRunId } : {}),
    };
    const chargeEntries = await this.chargeLedger.listReconciliationEntries(chargeQuery);
    const usage = await this.modelUsage.getUsageForReconciliation(usageQuery);
    const { groups: _groups, ...summary } = reconcileChargeCosts({
      tenantCompanionId: this.tenantCompanionId,
      chargeEntries,
      usageEvents: usage.chargeable,
      otherUsage: usage.others,
      query: { ...query, companionId: this.tenantCompanionId },
    });
    return summary;
  }
}
