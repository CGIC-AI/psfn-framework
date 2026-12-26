import type { Model } from '@earendil-works/pi-ai';
import type {
  MessageModelOverride,
  ModelPurpose,
  SubstrateMessage,
  TurnModelLane,
} from '../../../shared/contracts/runtime.js';
import type { CoreSubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';
import {
  resolveExplicitModel,
  resolveModel,
  resolveModelSelection,
} from '../stream-adapter.js';
import { hasVisionTurnInputs } from './vision-attachments.js';
import type { ProviderRuntime } from '../../../primitives/llm/provider-runtime.js';

export interface ModelRuntimeState {
  modelResolved: boolean;
  modelSignature: string | null;
}

export interface ModelRefreshResult extends ModelRuntimeState {
  /** What the mounted model was resolved for; absent when that failed and the model of before stays. */
  lane?: TurnModelLane;
}

export type ModelRefreshReason = 'startup' | 'turn-start' | 'settings-update';

export interface ModelRuntimeLogger {
  info(message: string, payload: Record<string, unknown>): void;
  warn(message: string, payload: Record<string, unknown>): void;
}

interface WorkerExecutionPolicy {
  lane: string;
  profileClass: string;
  modelPurpose: ModelPurpose;
  failClosed: boolean;
}

function normalizeWorkerExecutionPolicy(
  policy: WorkerExecutionPolicy | undefined,
): WorkerExecutionPolicy | null {
  if (!policy) return null;
  return {
    lane: policy.lane,
    profileClass: policy.profileClass,
    modelPurpose: policy.modelPurpose,
    failClosed: policy.failClosed === true,
  };
}

export function resolveTurnWorkerExecutionPolicy(
  message?: SubstrateMessage,
): WorkerExecutionPolicy | null {
  const routing = message?.routing as (SubstrateMessage['routing'] & {
    workerExecution?: WorkerExecutionPolicy;
  }) | undefined;
  return normalizeWorkerExecutionPolicy(routing?.workerExecution);
}

export function getModelSignatureForPurpose(
  config: CoreSubstrateConfig,
  runtime: ProviderRuntime,
  purpose: ModelPurpose,
): string {
  try {
    const selection = resolveModelSelection(config, runtime, purpose);
    const contextWindow = selection.contextWindow ?? config.defaultContextWindow;
    return `${purpose}::${selection.provider}::${selection.model}::${selection.maxTokens}::${contextWindow}`;
  } catch (error) {
    return `${purpose}::unresolved::${toErrorMessage(error)}`;
  }
}

export function resolveTurnModelPurpose(
  message?: SubstrateMessage,
): ModelPurpose {
  const workerExecution = resolveTurnWorkerExecutionPolicy(message);
  if (workerExecution) {
    return workerExecution.modelPurpose;
  }
  const channelId = message?.channelId ?? '';
  if (
    channelId === 'internal:heartbeat'
    || channelId.startsWith('internal:heartbeat:')
    || channelId.startsWith('internal:reflection:')
  ) {
    return 'memory';
  }
  return hasVisionTurnInputs(message) ? 'vision' : 'chat';
}

export function normalizeTurnModelOverride(
  message?: SubstrateMessage,
): MessageModelOverride | null {
  const raw = message?.routing?.modelOverride;
  if (!raw) return null;
  const provider = raw.provider.trim().toLowerCase();
  const model = raw.model.trim();
  if (!provider || !model) return null;

  return {
    provider,
    model,
    ...(raw.maxTokens !== undefined ? { maxTokens: raw.maxTokens } : {}),
    ...(raw.contextWindow !== undefined ? { contextWindow: raw.contextWindow } : {}),
    ...(raw.slotKey ? { slotKey: raw.slotKey } : {}),
    ...(raw.purpose ? { purpose: raw.purpose } : {}),
  };
}

export function requiresFailClosedWorkerModelResolution(
  message?: SubstrateMessage,
): boolean {
  return resolveTurnWorkerExecutionPolicy(message)?.failClosed === true;
}

export function getTurnModelSignature(
  config: CoreSubstrateConfig,
  runtime: ProviderRuntime,
  message?: SubstrateMessage,
): string {
  const override = normalizeTurnModelOverride(message);
  if (!override) {
    const purpose = resolveTurnModelPurpose(message);
    return getModelSignatureForPurpose(config, runtime, purpose);
  }
  return `override::${override.provider}::${override.model}::${override.maxTokens ?? ''}::${override.contextWindow ?? ''}`;
}

interface RefreshModelFromConfigParams {
  reason: ModelRefreshReason;
  config: CoreSubstrateConfig;
  runtime: ProviderRuntime;
  state: ModelRuntimeState;
  message?: SubstrateMessage;
  resolutionFailurePolicy?: 'retain-current' | 'propagate';
  setAgentModel: (model: Model<any>) => void;
  getCurrentModelId: () => string;
  logger: ModelRuntimeLogger;
}

export function refreshModelFromConfig(
  params: RefreshModelFromConfigParams,
): ModelRefreshResult {
  const override = normalizeTurnModelOverride(params.message);
  const workerExecution = resolveTurnWorkerExecutionPolicy(params.message);
  const purpose = override ? null : resolveTurnModelPurpose(params.message);
  const lane = purpose ?? 'named';
  const nextSignature = getTurnModelSignature(params.config, params.runtime, params.message);

  if (params.state.modelResolved && params.state.modelSignature === nextSignature) {
    return { ...params.state, lane };
  }

  try {
    const resolved = override
      ? resolveExplicitModel(params.config, params.runtime, override)
      : resolveModel(params.config, params.runtime, purpose ?? 'chat');
    params.setAgentModel(resolved);
    if (purpose === 'vision' && !resolved.input.includes('image')) {
      params.logger.warn('Vision purpose resolved to model without image input capability', {
        reason: params.reason,
        model: resolved.id,
        provider: resolved.provider,
        channelId: params.message?.channelId,
      });
    }
    params.logger.info('Resolved runtime model', {
      reason: params.reason,
      model: resolved.id,
      override: Boolean(override),
      ...(workerExecution
        ? { workerLane: workerExecution.lane, workerProfileClass: workerExecution.profileClass }
        : {}),
      ...(purpose ? { purpose } : {}),
    });
    return {
      modelResolved: true,
      modelSignature: nextSignature,
      lane,
    };
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    if (params.resolutionFailurePolicy === 'propagate') {
      throw err;
    }
    if (requiresFailClosedWorkerModelResolution(params.message)) {
      params.logger.warn('Worker model refresh failed; aborting turn', {
        reason: params.reason,
        error: err.message,
        workerLane: workerExecution?.lane,
        workerProfileClass: workerExecution?.profileClass,
        ...(purpose ? { purpose } : {}),
      });
      throw err;
    }
    params.logger.warn('Model refresh failed; keeping previous chat model', {
      reason: params.reason,
      error: err.message,
      currentModel: params.getCurrentModelId(),
    });
    return {
      modelResolved: true,
      modelSignature: params.state.modelSignature,
    };
  }
}
