import {
  createSharedInjectionClassifier,
  type SharedInjectionClassifier,
} from './shared-injection-classifier.js';
import type { CompanionId } from '../../../shared/routing/companion-id.js';
import type { IntakeScreeningService } from '../../../core/cogsec/intake/screening.js';
import type { CogSecMode, IntakeEnforcementPosture } from '../../../shared/contracts/cogsec-mode.js';
import type { IntakeQuarantineStore } from '../../../core/cogsec/intake/quarantine-store.js';
import {
  createObservationQueue,
  OBSERVATION_SHUTDOWN_GRACE_MS,
  type ObservationQueue,
} from '../../../core/cogsec/observation-queue.js';
import type { IntakeSourceClass } from '../../../shared/contracts/intake-envelope.js';
import { loadIntakePolicyConfig } from '../../../system/config/intake-policy-config.js';
import {
  createQuarantinedArtifactAccessGuard,
  createUnionQuarantinedArtifactAccessGuard,
  type QuarantinedArtifactAccessGuard,
} from '../../../core/cogsec/intake/quarantined-artifact-guard.js';
import { GATEWAY_RPC_MAX_FRAME_BYTES } from '../transport-framing.js';
import {
  composeGatewayIntakeScreening,
  type GatewayIntakeScreeningComposition,
} from './compose-screening.js';
import { createObservingArtifactGuard } from './observing-artifact-guard.js';
import {
  createObservingIntakeScreeningService,
  createObservingVisionIntakeScreener,
} from './observing-screening.js';
import {
  createPooledIntakeScreeningService,
} from './pooled-screening-service.js';
import {
  createScreeningPool,
  type ScreeningPool,
  type ScreeningPoolTelemetryEvent,
} from './screening-pool.js';

/**
 * Texts and pictures one companion's waiting checks may keep in memory: as much
 * as the largest single request the gateway takes from it.
 */
const MAX_OBSERVED_BYTES = GATEWAY_RPC_MAX_FRAME_BYTES;

type BaseCompositionInput = Parameters<typeof composeGatewayIntakeScreening>[0];
type QuarantineExpiredEvent = Parameters<
  NonNullable<BaseCompositionInput['onQuarantineExpired']>
>[0];
type QuarantineHeldEntry = Parameters<
  NonNullable<BaseCompositionInput['onQuarantineHeld']>
>[0];
type FailClosedScreeningEvent = Parameters<
  NonNullable<BaseCompositionInput['onFailClosedScreening']>
>[0];
type ScreenerProviderRejectedEvent = Parameters<
  NonNullable<BaseCompositionInput['onScreenerProviderRejected']>
>[0];
type ScreeningTimingEvent = Parameters<
  NonNullable<BaseCompositionInput['onScreeningTiming']>
>[0];
type PostEscalationEvent = Parameters<
  NonNullable<BaseCompositionInput['onPostEscalation']>
>[0];
type InlineShadowFindingEvent = Parameters<
  NonNullable<BaseCompositionInput['onInlineShadowFinding']>
>[0];

export interface GatewayFleetScreeningCompanion {
  companionId: CompanionId;
  companionDataDir: string;
}

export type GatewayIntakeScreeningRuntimeInput = Omit<
  BaseCompositionInput,
  | 'companionDataDir'
  | 'onQuarantineHeld'
  | 'onQuarantineExpired'
  | 'onFailClosedScreening'
  | 'onScreenerProviderRejected'
  | 'onScreeningTiming'
  | 'onPostEscalation'
  | 'onInlineShadowFinding'
  | 'receipts'
> & {
  /**
   * Per-companion admission-receipt sink (psfn-framework-ccgdz.2). Resolved per
   * composition rather than shared, because a receipt is owned by exactly one
   * companion and must land in that companion's durable store.
   */
  resolveReceipts?: (
    companionId?: CompanionId,
  ) => BaseCompositionInput['receipts'] | undefined;
  /**
   * Caller-owned resources released with the screening runtime — the receipt
   * stores the caller opened for `resolveReceipts`. Run after the compositions
   * dispose so a close failure cannot strand them.
   */
  disposeReceipts?: () => Promise<void>;
  /** Existing single-companion root; used byte-for-byte when fleet mode is disabled. */
  companionDataDir: string;
  multiCompanion: boolean;
  /** Required, exact fleet topology when multiCompanion is true. */
  companions?: readonly GatewayFleetScreeningCompanion[];
  onQuarantineHeld?: (
    companionId: CompanionId | undefined,
    entry: QuarantineHeldEntry,
  ) => void;
  onQuarantineExpired?: (
    companionId: CompanionId | undefined,
    event: QuarantineExpiredEvent,
  ) => void;
  onFailClosedScreening?: (
    companionId: CompanionId | undefined,
    event: FailClosedScreeningEvent,
  ) => void;
  /**
   * A screener provider refused the request parameters (psfn-framework-mlhn3).
   * Content-free: screener tier, model label, HTTP status. Keyed by the owning
   * companion like every other observer here, so a fleet incident never mixes
   * tenancy.
   */
  onScreenerProviderRejected?: (
    companionId: CompanionId | undefined,
    event: ScreenerProviderRejectedEvent,
  ) => void;
  onScreeningTiming?: (
    companionId: CompanionId | undefined,
    event: ScreeningTimingEvent,
  ) => void;
  onPostEscalation?: (
    companionId: CompanionId | undefined,
    event: PostEscalationEvent,
  ) => void | Promise<void>;
  onInlineShadowFinding?: (
    companionId: CompanionId | undefined,
    event: InlineShadowFindingEvent,
  ) => void | Promise<void>;
  /**
   * Content-free bounded-pool telemetry (psfn-framework-yxz0z.4): queue depth,
   * wait/service time, and worker saturation per pooled screen() call. Never
   * carries screened content; `streamKey` is the owning companion id.
   */
  onScreeningPoolTelemetry?: (
    companionId: CompanionId | undefined,
    event: ScreeningPoolTelemetryEvent,
  ) => void;
  /**
   * Source-stream key for the single-companion composition (fleet mode keys by
   * companion id). Defaults to a stable single-stream key when not provided.
   */
  singleStreamKey?: string;
};

export interface GatewayIntakeScreeningRuntime {
  /** Per-instance enforcement posture (observe/enforce) of the wired screening. */
  readonly mode: IntakeEnforcementPosture;
  /** Canonical global CogSec mode (shadow/boundary/strict). */
  readonly globalMode: CogSecMode;
  /** Populated only in fleet mode; one exact composition per manifest entry. */
  readonly byCompanionId: ReadonlyMap<CompanionId, GatewayIntakeScreeningComposition>;
  /** All durable stores consulted by the fleet-wide physical read gate. */
  readonly quarantineStores: readonly IntakeQuarantineStore[];
  readonly quarantinedArtifactGuard: QuarantinedArtifactAccessGuard | null;
  /**
   * Single mode ignores the optional id and returns the historical composition.
   * Fleet mode requires an exact registered id and never falls back.
   */
  resolve(companionId?: string): GatewayIntakeScreeningComposition;
  /**
   * Screening service for `companionId` (or the single composition). Every
   * check flows through the fleet-wide bounded pool keyed by companion id; in
   * global shadow it runs there beside the caller instead of in front of it.
   * screenSync() is the unpooled synchronous L1-only path.
   */
  screeningFor(companionId?: string): IntakeScreeningService | null;
  /** Fleet-wide bounded async screening pool. */
  readonly screeningPool: ScreeningPool;
  /**
   * Re-resolve every composition's screener models after a models.json reload.
   * Returns how many compositions switched; throws on the first composition
   * whose new selection would not start (that one keeps its running models).
   */
  refreshScreenerModels(): { applied: number };
  dispose(): Promise<void>;
}

function compositionMode(
  composition: GatewayIntakeScreeningComposition,
): IntakeEnforcementPosture {
  const screening = composition.screening;
  if (!screening) {
    throw new Error('Gateway intake screening composition resolved no service');
  }
  return screening.mode;
}

function compositionGlobalMode(
  composition: GatewayIntakeScreeningComposition,
): CogSecMode {
  const screening = composition.screening;
  if (!screening) {
    throw new Error('Gateway intake screening composition resolved no service');
  }
  return screening.globalMode;
}

async function disposeCompositions(
  compositions: readonly GatewayIntakeScreeningComposition[],
  sharedInjectionClassifier: SharedInjectionClassifier,
  primaryError?: unknown,
): Promise<void> {
  const cleanupErrors: unknown[] = [];
  for (const composition of [...compositions].reverse()) {
    try {
      await composition.dispose();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  // The shared classifier outlives every composition that used it.
  try {
    await sharedInjectionClassifier.dispose();
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (cleanupErrors.length === 0) {
    if (primaryError !== undefined) throw primaryError;
    return;
  }
  if (primaryError !== undefined) {
    throw new AggregateError(
      [primaryError, ...cleanupErrors],
      'Gateway intake screening composition failed and cleanup also failed',
    );
  }
  throw new AggregateError(
    cleanupErrors,
    'One or more gateway intake screening compositions failed to dispose',
  );
}

export async function composeGatewayIntakeScreeningRuntime(
  input: GatewayIntakeScreeningRuntimeInput,
): Promise<GatewayIntakeScreeningRuntime> {
  const {
    multiCompanion,
    companions,
    companionDataDir,
    onQuarantineHeld,
    onQuarantineExpired,
    onFailClosedScreening,
    onScreenerProviderRejected,
    onScreeningTiming,
    onPostEscalation,
    onInlineShadowFinding,
    onScreeningPoolTelemetry,
    singleStreamKey,
    resolveReceipts,
    disposeReceipts,
    ...baseInput
  } = input;
  const compositions: GatewayIntakeScreeningComposition[] = [];
  const byCompanionId = new Map<CompanionId, GatewayIntakeScreeningComposition>();
  // 3mbpi: one L1.5 classifier (one worker pool) for the whole process.
  const sharedInjectionClassifier = createSharedInjectionClassifier();

  const composeOne = async (
    ownedCompanionDataDir: string,
    companionId?: CompanionId,
  ): Promise<GatewayIntakeScreeningComposition> => {
    const receipts = resolveReceipts?.(companionId);
    const composition = await composeGatewayIntakeScreening({
      ...baseInput,
      sharedInjectionClassifier,
      companionDataDir: ownedCompanionDataDir,
      ...(companionId ? { companionId } : {}),
      ...(receipts ? { receipts } : {}),
      ...(onQuarantineHeld
        ? { onQuarantineHeld: entry => onQuarantineHeld(companionId, entry) }
        : {}),
      ...(onQuarantineExpired
        ? { onQuarantineExpired: event => onQuarantineExpired(companionId, event) }
        : {}),
      ...(onFailClosedScreening
        ? { onFailClosedScreening: event => onFailClosedScreening(companionId, event) }
        : {}),
      ...(onScreenerProviderRejected
        ? {
          onScreenerProviderRejected: event => onScreenerProviderRejected(companionId, event),
        }
        : {}),
      ...(onScreeningTiming
        ? { onScreeningTiming: event => onScreeningTiming(companionId, event) }
        : {}),
      ...(onPostEscalation
        ? { onPostEscalation: event => onPostEscalation(companionId, event) }
        : {}),
      ...(onInlineShadowFinding
        ? { onInlineShadowFinding: event => onInlineShadowFinding(companionId, event) }
        : {}),
    });
    compositions.push(composition);
    return composition;
  };

  let singleComposition: GatewayIntakeScreeningComposition | null = null;
  try {
    if (!multiCompanion) {
      // Preserve the historical composition exactly: one service, one store,
      // rooted at startupHydration.companionDataDir.
      singleComposition = await composeOne(companionDataDir);
    } else {
      if (!companions || companions.length === 0) {
        throw new Error(
          'Multi-companion intake screening requires a non-empty resolved companion fleet',
        );
      }
      for (const companion of companions) {
        if (byCompanionId.has(companion.companionId)) {
          throw new Error(
            `Multi-companion intake screening has duplicate companionId ${companion.companionId}`,
          );
        }
        const composition = await composeOne(
          companion.companionDataDir,
          companion.companionId,
        );
        byCompanionId.set(companion.companionId, composition);
      }
    }
  } catch (error) {
    await disposeCompositions(compositions, sharedInjectionClassifier, error);
    throw error;
  }

  const firstComposition = singleComposition ?? byCompanionId.values().next().value;
  if (!firstComposition) {
    throw new Error('Gateway intake screening composition produced no runtime');
  }
  const mode = compositionMode(firstComposition);
  const globalMode = compositionGlobalMode(firstComposition);
  for (const composition of compositions) {
    if (compositionMode(composition) !== mode) {
      await disposeCompositions(
        compositions,
        sharedInjectionClassifier,
        new Error('Fleet intake screening compositions resolved inconsistent firewall modes'),
      );
    }
  }
  const quarantineStores = compositions
    .map(composition => composition.quarantine)
    .filter((store): store is IntakeQuarantineStore => store !== null);

  // ── Fleet-wide bounded screening pool (psfn-framework-yxz0z.4) ──
  // ONE pool spans every companion so the operator-owned worker bound limits
  // fleet-wide concurrency. Each companion's service is wrapped so its screen()
  // is keyed by that companion's id: independent companions overlap up to the
  // bound, a single companion's inbound stream stays serial (deterministic
  // decision/delivery order), and each companion's quarantine is reached by at
  // most one in-flight item at a time (no shared-mutable races). The L1.5
  // classifier is shared and stateless; its worker pool bounds concurrency.
  const SINGLE_STREAM_KEY = singleStreamKey ?? '__single__';
  const screeningPolicy = loadIntakePolicyConfig(baseInput.systemDataDir);
  const pool = createScreeningPool({
    concurrency: screeningPolicy.screeningPool.concurrency,
    maxQueueDepth: screeningPolicy.screeningPool.maxQueueDepth,
    ...(onScreeningPoolTelemetry
      ? {
          onTelemetry: (event) => {
            const companionId = event.streamKey === SINGLE_STREAM_KEY
              ? undefined
              : (event.streamKey as CompanionId);
            onScreeningPoolTelemetry(companionId, event);
          },
        }
      : {}),
  });
  const observationQueues: Array<Pick<ObservationQueue, 'close'>> = [];
  const composeArtifactGuard = (): QuarantinedArtifactAccessGuard => {
    if (globalMode === 'shadow') {
      const observations = createObservationQueue<'file_access'>({
        maxItems: screeningPolicy.screeningPool.maxQueueDepth,
        maxBytes: MAX_OBSERVED_BYTES,
      });
      observationQueues.push(observations);
      return createObservingArtifactGuard({ stores: quarantineStores, observations });
    }
    return multiCompanion
      ? createUnionQuarantinedArtifactAccessGuard({
          stores: quarantineStores,
          mode,
        })
      : createQuarantinedArtifactAccessGuard({
          store: singleComposition!.quarantine!,
          mode,
        });
  };
  const quarantinedArtifactGuard = composeArtifactGuard();
  const serve = (
    composition: GatewayIntakeScreeningComposition,
    streamKey: string,
    companionId?: CompanionId,
  ): IntakeScreeningService | null => {
    const underlying = composition.screening;
    if (!underlying) return null;
    const onFailClosed = (event: FailClosedScreeningEvent): void => {
      onFailClosedScreening?.(companionId, event);
    };
    if (globalMode !== 'shadow') {
      return createPooledIntakeScreeningService({
        underlying,
        pool,
        streamKey,
        policy: screeningPolicy,
        onFailClosed,
      });
    }
    const observations = createObservationQueue<IntakeSourceClass>({
      maxItems: screeningPolicy.screeningPool.maxQueueDepth,
      maxBytes: MAX_OBSERVED_BYTES,
      // A check that hangs counts as lost at the deadline, but it keeps its
      // worker until it really ends.
      execute: observe => pool.run(streamKey, observe, {
        deadlineMs: screeningPolicy.screeningPool.itemDeadlineMs,
      }),
      ...(companionId ? { companionId } : {}),
      onLost: (sourceClass, how, error) => {
        // Logged, as before: a picture that could not be checked never alerted.
        if (sourceClass === 'image_ocr') return;
        onFailClosed({ stage: `observation_${how}`, sourceClass, error, timestamp: Date.now() });
      },
    });
    observationQueues.push(observations);
    if (composition.visionIntake) {
      composition.visionIntake = createObservingVisionIntakeScreener(
        composition.visionIntake,
        observations,
      );
    }
    return createObservingIntakeScreeningService({
      underlying,
      observations,
      policy: screeningPolicy,
    });
  };
  const servedByCompanionId = new Map<CompanionId, IntakeScreeningService>();
  for (const [companionId, composition] of byCompanionId) {
    const served = serve(composition, companionId, companionId);
    if (served) servedByCompanionId.set(companionId, served);
  }
  const servedSingle = singleComposition ? serve(singleComposition, SINGLE_STREAM_KEY) : null;

  const resolve = (companionId?: string): GatewayIntakeScreeningComposition => {
    if (!multiCompanion) return singleComposition!;
    if (!companionId) {
      throw new Error('Fleet intake screening requires an owning companionId');
    }
    const composition = byCompanionId.get(companionId as CompanionId);
    if (!composition) {
      throw new Error(
        `Fleet intake screening has no composition for companionId ${JSON.stringify(companionId)}`,
      );
    }
    return composition;
  };

  const screeningFor = (companionId?: string): IntakeScreeningService | null => {
    if (!multiCompanion) return servedSingle;
    if (!companionId) {
      throw new Error('Fleet intake screening requires an owning companionId');
    }
    return servedByCompanionId.get(companionId as CompanionId) ?? null;
  };

  const disposeCompositionsAndPool = async (): Promise<void> => {
    await Promise.all(
      observationQueues.map(queue => queue.close(OBSERVATION_SHUTDOWN_GRACE_MS)),
    );
    // Drain the pool first so in-flight screening settles (no orphaned
    // quarantine holds) before the underlying services/stores are torn down.
    // In global shadow it carries only observations, which hold nothing.
    const drained = pool.dispose();
    try {
      if (globalMode !== 'shadow') await drained;
    } catch {
      // dispose() never throws, but never let pool cleanup block composition
      // teardown if an observer misbehaved.
    }
    try {
      await disposeCompositions(compositions, sharedInjectionClassifier);
    } finally {
      // Caller-owned receipt stores close last: a composition teardown failure
      // must not strand their pools.
      await disposeReceipts?.();
    }
  };

  return {
    mode,
    globalMode,
    byCompanionId,
    quarantineStores,
    quarantinedArtifactGuard,
    screeningPool: pool,
    resolve,
    screeningFor,
    refreshScreenerModels: () => ({
      applied: compositions
        .map(composition => composition.refreshScreenerModels())
        .filter(outcome => outcome === 'applied').length,
    }),
    dispose: disposeCompositionsAndPool,
  };
}
