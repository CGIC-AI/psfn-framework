import type {
  ChargeCostReconciliationSummary,
  ChargeCostReconciliationQuery,
} from '../../../../shared/telemetry/charge-cost-reconciliation.js';
import type {
  RunChargeLedgerData,
  RunChargeLedgerQuery,
} from '../../../../shared/telemetry/charge-ledger.js';
import type {
  FatigueLedgerData,
  FatigueLedgerQuery,
} from '../../../../shared/telemetry/fatigue-ledger.js';
import type {
  ModelUsageData,
  ModelUsagePart,
  ModelUsageQuery,
} from '../../../../shared/telemetry/model-usage.js';
import type { FatigueTuningReport } from '../../../../core/agent/fatigue/adaptive-tuning.js';
import type { FatiguePolicyConfig } from '../../../../shared/contracts/charge-policy.js';
import type { HumanAttentionPressureLedgerData } from '../../../../core/agent/fatigue/human-attention-ledger.js';
import type {
  ModelUsageExportFormat,
  SerializedModelUsageExport,
} from '../model-usage-export.js';

export interface AdminChargeLedgerService {
  getChargeLedgerData(query?: RunChargeLedgerQuery & FatigueLedgerQuery): Promise<RunChargeLedgerData & {
    fatigue?: FatigueLedgerData;
    fatigueTuning?: FatigueTuningReport;
    fatigueSocialPolicy?: FatiguePolicyConfig['socialRegulation'];
    humanAttention?: HumanAttentionPressureLedgerData;
    humanAttentionPolicy?: FatiguePolicyConfig['humanAttention'];
  }>;
}

export interface AdminModelUsageService {
  getModelUsageData<P extends ModelUsagePart>(
    query: ModelUsageQuery,
    parts: readonly P[],
  ): Promise<ModelUsageData<P>>;
  exportModelUsageData?(
    query: ModelUsageQuery,
    format: ModelUsageExportFormat,
  ): Promise<SerializedModelUsageExport>;
}

export interface AdminChargeCostReconciliationService {
  getChargeCostReconciliation(
    query?: ChargeCostReconciliationQuery,
  ): Promise<ChargeCostReconciliationSummary>;
}
