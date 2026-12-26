// ── Gateway intake screening composition (htm9.2) ──
//
// Builds the gateway process's IntakeScreeningService from intake-policy.json
// (system-data owner file): the deterministic L1 scanner pipeline, plus —
// when the ONNX model has been provisioned out-of-band — the L1.5 injection
// classifier as an async scorer, plus — when a pi-ai provider backend is
// resolvable — the L2/L3 escalation port (htm9.6/htm9.7, escalation.ts) so
// the layered firewall actually escalates at runtime.
//
// L1.5 provisioning posture (htm9.2 wiring contract, tightened by cyy7l):
// - enforce mode: the ~700MiB ONNX weights are a HARD startup prerequisite.
//   When they are absent the gateway FAILS CLOSED at startup with an
//   actionable error naming `npm run provision:injection-model`. A degraded
//   L1-only firewall under an enforce posture is a fail-closed violation: the
//   posture reports "armed" while L1.5 scoring silently never runs.
// - shadow mode: weights remain optional. When absent the gateway emits ONE
//   loud structured startup warning (never per-message), screens on the
//   deterministic L1 layer alone, and marks the composition
//   `injectionClassifier.degraded` so intake health surfaces show it.
// In every mode a present-but-broken model directory fails startup (fail
// closed), and the classifier never downloads at runtime.

import { createL2DecisionSignal } from './l2-decision-signal.js';
import { createIntakeScreenerUsageLedger } from './screener-usage.js';
import type { ModelUsageRecorder } from '../../../shared/telemetry/model-usage.js';
import type { CompanionId } from '../../../shared/routing/companion-id.js';
import type { GatewayJevDecisionService } from '../jev-decision-service.js';
import { createJsonlDecisionShadowSink } from '../../../primitives/llm/decision/shadow-record.js';
import { resolveDecisionShadowLedgerPath } from '../../../persistence/layout.js';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createComponentLogger } from '../../../shared/logger.js';
import {
  createIntakeScreeningService,
  type IntakeEscalationPort,
  type IntakeScreeningReceiptOptions,
  type IntakeScreeningServiceOptions,
  type IntakeScreeningService,
} from '../../../core/cogsec/intake/screening.js';
import { createIntakeL1Scanner } from '../../../core/cogsec/intake/scanners/index.js';
import { COGSEC_ORIGIN_DETAIL_MAX_CHARS } from '../../../core/cogsec/intake/screening-envelope-policy.js';
import {
  createIntakeQuarantineStore,
  type IntakeQuarantineStoreOptions,
  type IntakeQuarantineStore,
} from '../../../core/cogsec/intake/quarantine-store.js';
import { CogSecEventStore } from '../../../core/cogsec/events.js';
import { resolveCogSecEventsPath, resolveIntakeQuarantinePath } from '../../../persistence/layout.js';
import { createInjectionClassifierWorkerPool } from './injection-classifier-worker-pool.js';
import type { SharedInjectionClassifier } from './shared-injection-classifier.js';
import { injectionClassifierMaxContentChars, loadIntakePolicyConfig } from '../../../system/config/intake-policy-config.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import type { ProviderRuntime } from '../../../primitives/llm/provider-runtime.js';
import { LLMRequestCapability } from '../../../primitives/llm/client-request-capability.js';
import { fetchRemoteImageBinary } from '../../../primitives/images/remote-fetch.js';
import {
  assertInjectionModelProvisioned,
  createInjectionClassifier,
  INJECTION_CLASSIFIER_REQUIRED_FILES,
  INJECTION_CLASSIFIER_SCANNER_ID,
  type InjectionClassifier,
  type InjectionClassifierBackendFactory,
} from './injection-classifier.js';
import {
  assertScreenerBackendReady,
  type ScreenerBackend,
  type ScreenerTestCompletion,
} from './screener-transport.js';
import {
  createGatewayIntakeEscalationPort,
  type GatewayIntakeEscalationDeps,
} from './escalation.js';
import {
  evaluateVisionIntake,
  toVisionIntakeImageScreenResult,
  type VisionIntakeImageInput,
  type VisionIntakeImageScreenResult,
} from './vision-screener.js';
import {
  createLiveIntakeScreenerModels,
  type IntakeScreenerModelSelection,
} from './screener-model-selection.js';
import type { OperatorAlertSinkConfiguration } from '../../../shared/contracts/operator-alerting.js';

const log = createComponentLogger('GatewayIntakeScreening');

export const DEFAULT_INJECTION_MODEL_DIR = './models/prompt-injection-v2';

export function resolveInjectionModelDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PSFN_INJECTION_MODEL_DIR?.trim();
  return resolve(configured || DEFAULT_INJECTION_MODEL_DIR);
}

function isInjectionModelProvisioned(modelDir: string): boolean {
  return INJECTION_CLASSIFIER_REQUIRED_FILES.every((file) => existsSync(join(modelDir, file)));
}

/**
 * Gateway-facing vision intake screener (htm9.8): one call per inbound image,
 * exposed to the agent process through the `intake.screen_image` RPC method.
 */
export interface GatewayVisionIntakeScreener {
  screenImage(input: {
    image: VisionIntakeImageInput;
    originRef: string;
    originDetail?: string;
    /** Attachment index on the carrying message (envelope subject). */
    subjectIndex?: number;
    canonicalContactId?: string;
    /** Envelope id the caller already works with; default a new one. */
    envelopeId?: string;
  }): Promise<VisionIntakeImageScreenResult>;
}

/**
 * Builds the gateway-owned pi-ai backend for intake screeners. Model purpose
 * selection remains canonical; this index retains the provider identity needed
 * to resolve each selected wire model through pi-ai without a direct provider
 * fetch or OpenRouter-only special case.
 */
export function resolveIntakeScreenerBackend(
  config: SubstrateConfig,
  runtime: ProviderRuntime,
): ScreenerBackend | null {
  if ((config.modelRegistry?.models ?? []).every(entry => entry.enabled === false)) return null;
  return {
    runtime,
    requestCapability: new LLMRequestCapability(config, runtime),
  };
}

export interface GatewayIntakeScreeningComposition {
  screening: IntakeScreeningService | null;
  /** Durable quarantine store (htm9.11); null when the firewall is off. */
  quarantine: IntakeQuarantineStore | null;
  /**
   * Vision intake screener (htm9.8); null when the firewall is off, the
   * visionScreener policy is disabled, or (shadow mode only) no pi-ai provider
   * backend is resolvable. Enforce mode with visionScreener enabled and no
   * backend FAILS STARTUP — images must never be delivered unscreened.
   */
  visionIntake: GatewayVisionIntakeScreener | null;
  /**
   * L1.5 injection-classifier capability, surfaced for intake health (cyy7l).
   * `enabled` reflects whether the ONNX classifier actually loaded. `degraded`
   * is true only in shadow mode with the weights absent — enforce mode fails
   * startup instead of degrading — and means the firewall is screening on the
   * deterministic L1 layer alone. `modelDir` is the resolved provisioning path.
   */
  injectionClassifier: {
    enabled: boolean;
    degraded: boolean;
    modelDir: string;
  };
  /**
   * Re-resolve the L2/L3/vision screener models after models.json changed
   * (psfn-framework-hye2n). A changed selection is backend-verified before it
   * serves; if it would not start, this throws and the running one stays.
   */
  refreshScreenerModels(): 'unchanged' | 'applied';
  /** For shutdown: disposes the ONNX session when one was loaded. */
  dispose(): Promise<void>;
}

export async function composeGatewayIntakeScreening(input: {
  /** Hydrated canonical models/settings config used for purpose selection. */
  config: SubstrateConfig;
  systemDataDir: string;
  /** Companion data root; hosts the durable quarantine store (htm9.11). */
  companionDataDir: string;
  /**
   * Owning companion of this composition in a fleet gateway; attributes the
   * composition's paid screening calls. Absent in single-companion mode.
   */
  companionId?: CompanionId;
  /**
   * Pi-ai provider backend for the L2/L3 escalation screeners (htm9.6/htm9.7)
   * and the vision intake screener (htm9.8), resolved by the caller via
   * `resolveIntakeScreenerBackend`. Null/absent means no backend is
   * available.
   */
  screenerBackend?: ScreenerBackend | null;
  /** Test seam for the L2/L3/vision screener transports; production uses global fetch. */
  screenerTestCompletion?: ScreenerTestCompletion;
  /**
   * Called after a quarantine hold has been atomically persisted, with the
   * entry it persisted (bead psfn-framework-wtw7l — the entry is what lets a
   * caller raise the hold onto the human escalation control plane; before this
   * it was a bare "something changed" ping for the Garden queue).
   */
  onQuarantineHeld?: IntakeQuarantineStoreOptions['onHeld'];
  /** Called for lazy held-item TTL expiry; content is never included. */
  onQuarantineExpired?: IntakeQuarantineStoreOptions['onExpired'];
  /** Called for structural fail-closed screening telemetry. */
  onFailClosedScreening?: IntakeScreeningServiceOptions['onFailClosed'];
  /**
   * Called when a screener provider REFUSED the request parameters
   * (psfn-framework-mlhn3) — a standing operator misconfiguration rather than a
   * transient failure. Content-free: screener tier, model label, HTTP status.
   */
  onScreenerProviderRejected?: GatewayIntakeEscalationDeps['onScreenerProviderRejected'];
  /**
   * Process-wide L1.5 classifier shared by every companion composition (one
   * model copy, one worker pool). Absent: this composition owns its own.
   */
  sharedInjectionClassifier?: SharedInjectionClassifier;
  /** Gateway-owned remote decision service for the intake.l2 decision site (epic 4lf3r, vc7vh). */
  jevDecisions?: GatewayJevDecisionService;
  /** Gateway usage ledger; screener dispatches are recorded here (1fyyi). */
  modelUsageRecorder?: ModelUsageRecorder;
  /** Content-free per-stage latency observer; never receives screened text. */
  onScreeningTiming?: IntakeScreeningServiceOptions['onTiming'];
  /** Content-free completion path for asynchronous post-pass deep screening. */
  onPostEscalation?: IntakeScreeningServiceOptions['onPostEscalation'];
  /** Content-free alert path for confirmed inline shadow-full findings. */
  onInlineShadowFinding?: IntakeScreeningServiceOptions['onInlineShadowFinding'];
  /** Startup proof that at least one canonical operator sink is configured. */
  operatorAlerting?: OperatorAlertSinkConfiguration;
  env?: NodeJS.ProcessEnv;
  /**
   * Test seam for the L1.5 injection classifier backend. When provided the
   * classifier is treated as provisioned and constructed with this factory
   * (bypassing the on-disk weight check); production always loads the ONNX
   * weights from `modelDir`.
   */
  injectionBackendFactory?: InjectionClassifierBackendFactory;
  /**
   * Durable content-addressed admission receipts (psfn-framework-ccgdz.2).
   * Wired, the highest-volume channel ingress produces a persisted receipt for
   * the exact admitted bytes and stamps its id on the envelope snapshot.
   * Absent, every screening result names `no_receipt_writer` explicitly — the
   * chain reads as unanchored rather than silently unproved.
   */
  receipts?: IntakeScreeningReceiptOptions;
}): Promise<GatewayIntakeScreeningComposition> {
  const modelDir = resolveInjectionModelDir(input.env ?? process.env);
  const policy = loadIntakePolicyConfig(input.systemDataDir);
  const surfaceProfiles = [
    ...Object.values(policy.surfacePostures.channelClasses),
    ...Object.values(policy.surfacePostures.workflows),
  ];
  const postEscalationConfigured = surfaceProfiles.includes('fast_pass_post_escalate');
  const inlineShadowConfigured = surfaceProfiles.includes('shadow_full');
  if (postEscalationConfigured && !input.onPostEscalation) {
    throw new Error(
      'CogSec fast-pass post-escalation posture requires a durable completion/alert observer',
    );
  }
  if (inlineShadowConfigured && !input.onInlineShadowFinding) {
    throw new Error(
      'CogSec shadow-full posture requires a durable finding/alert observer',
    );
  }
  if (input.operatorAlerting?.status !== 'configured') {
    throw new Error(
      'CogSec surface posture requires at least one configured operator alert sink',
    );
  }
  const liveScreenerModels = createLiveIntakeScreenerModels(input.config, {
    l3DualModel: policy.l3Screener.dualModel,
    visionEnabled: policy.visionScreener.enabled,
  });

  // Held items land in companion-data/state/intake-quarantine.json; the
  // Garden approval queue reads the same file through its own instance.
  const durableQuarantine = createIntakeQuarantineStore(
    resolveIntakeQuarantinePath(input.companionDataDir),
    {
      itemTtlHours: policy.quarantine.itemTtlHours,
      maxHeldItems: policy.quarantine.maxHeldItems,
      ...(input.onQuarantineExpired ? { onExpired: input.onQuarantineExpired } : {}),
      // Taken on the store's own lifecycle hook rather than a wrapper around
      // `hold` (bead psfn-framework-wtw7l): the store fires it after the write
      // lock has persisted the entry, so an observer can never see a hold the
      // disk does not have, and can never fail one either.
      ...(input.onQuarantineHeld ? { onHeld: input.onQuarantineHeld } : {}),
    },
  );
  const quarantine: IntakeQuarantineStore = durableQuarantine;

  let classifier: InjectionClassifier | null = null;
  let ownsClassifier = false;
  const injectionClassifierDegraded = false;
  const injectionModelProvisioned = input.injectionBackendFactory != null
    || isInjectionModelProvisioned(modelDir);
  if (injectionModelProvisioned) {
    // Present model directories must load correctly — a broken provision
    // throws here and stops gateway startup (fail closed, no silent skip).
    const createClassifier = (): Promise<InjectionClassifier> => createInjectionClassifier({
      modelDir,
      labelThreshold: policy.injectionClassifier.labelThreshold,
      maxContentChars: injectionClassifierMaxContentChars(policy),
      // 3mbpi: production inference runs on a bounded worker-thread pool so a
      // large untrusted page never blocks the gateway event loop.
      backendFactory: input.injectionBackendFactory
        ?? (async (dir: string) => await createInjectionClassifierWorkerPool({
          modelDir: dir,
          ...policy.injectionClassifier.worker,
        })),
    });
    // A fleet gateway shares one classifier (one worker pool) across every
    // companion composition; the runtime that owns it disposes it.
    classifier = input.sharedInjectionClassifier
      ? await input.sharedInjectionClassifier.acquire({ modelDir, create: createClassifier })
      : await createClassifier();
    ownsClassifier = input.sharedInjectionClassifier === undefined;
    log.info('Intake L1.5 injection classifier loaded', { modelDir });
  } else if (existsSync(modelDir)) {
    // A partial footprint means provisioning began but did not complete.
    // Treat it as broken state, not as the clean "not installed" case: an
    // interrupted download must never silently downgrade live screening.
    assertInjectionModelProvisioned(modelDir);
  } else {
    // FAIL CLOSED (cyy7l): an enforce-mode intake firewall that silently runs
    // on the deterministic L1 layer alone reports "armed" while the L1.5
    // injection classifier never scores anything. The ~700MiB weights are
    // gitignored and provisioned out of band, so a kube target that skipped
    // provisioning would otherwise pass this point degraded under an enforce
    // posture. Refuse to start until the weights are on disk.
    throw new Error(
      `Configured CogSec surface posture requires L1.5, but the injection classifier weights `
      + `are not provisioned at ${modelDir}. Provision them onto every deploy `
      + "target's model-cache before startup — "
      + `\`npm run provision:injection-model -- --dest ${modelDir}\` — then `
      + 'restart the gateway. Refusing to run a declared full-stack posture '
      + 'on L1 scanners alone.',
    );
  }

  // ── L2/L3 escalation port (htm9.6/htm9.7) ──
  // backend present  → composed; screen() escalates per the policy's
  //                    thresholds, mandatory tiers, and fail-closed actions.
  // backend absent   → enforce mode with mandatory escalation tiers FAILS
  //                    STARTUP: the policy unconditionally demands deep
  //                    screening that cannot run, and an enforce surface must
  //                    never silently deliver what policy says to deep-screen
  //                    (same posture as the vision screener below). Otherwise
  //                    the escalation layers are skipped LOUDLY (same posture
  //                    as unprovisioned L1.5 weights).
  const backend = input.screenerBackend ?? null;
  if (!backend) {
    throw new Error(
      'Configured CogSec surface posture requires a resolvable pi-ai deep-screening backend',
    );
  }
  const verifyScreenerModels = (selection: IntakeScreenerModelSelection): void => {
    if (input.screenerTestCompletion) return;
    assertScreenerBackendReady(backend, [
      selection.l2,
      ...selection.l3,
      ...(selection.vision ? [selection.vision] : []),
    ]);
  };
  verifyScreenerModels(liveScreenerModels.current());
  // Multi-writer store (same files the gateway core, contact-block gate, and
  // Garden use); every call sees what the others wrote.
  const cogSecEvents = new CogSecEventStore(resolveCogSecEventsPath(input.companionDataDir));
  const usageLedger = input.modelUsageRecorder
    ? createIntakeScreenerUsageLedger({
      recorder: input.modelUsageRecorder,
      config: input.config,
      ...(input.companionId ? { companionId: input.companionId } : {}),
    })
    : undefined;
  const escalation: IntakeEscalationPort = createGatewayIntakeEscalationPort({
    ...(usageLedger ? { usageLedger } : {}),
    policy,
    models: () => {
      const selection = liveScreenerModels.current();
      return { l2: selection.l2, l3: selection.l3 };
    },
    backend,
    quarantine,
    cogSecEvents,
    ...(input.screenerTestCompletion ? { testCompletion: input.screenerTestCompletion } : {}),
    ...(input.onFailClosedScreening ? { onFailClosed: input.onFailClosedScreening } : {}),
    ...(input.onScreenerProviderRejected
      ? { onScreenerProviderRejected: input.onScreenerProviderRejected }
      : {}),
    ...(input.jevDecisions
      ? {
        decisionSignal: createL2DecisionSignal({
          config: input.config,
          jev: input.jevDecisions,
          ...(input.companionId ? { companionId: input.companionId } : {}),
          shadowSink: createJsonlDecisionShadowSink(resolveDecisionShadowLedgerPath(input.companionDataDir)),
        }),
      }
      : {}),
  });

  const screening = createIntakeScreeningService({
    policy,
    l1: createIntakeL1Scanner({ schemeActions: policy.urlScanner.schemeActions }),
    ...(classifier
      ? {
        injectionScorer: {
          scannerId: INJECTION_CLASSIFIER_SCANNER_ID,
          classify: async (text: string) => {
            let classified: Awaited<ReturnType<InjectionClassifier['classify']>>;
            try {
              classified = await classifier.classify(text);
            } catch (error) {
              // 3mbpi: a worker crash, timeout or full queue means the content
              // was not scored; escalate it fail closed, never pass it.
              log.error('Intake L1.5 classifier could not score content; escalating fail closed', {
                error: error instanceof Error ? error.message : String(error),
                contentChars: text.length,
              });
              return { score: 1, labels: [] };
            }
            if (!classified.truncated) return classified;
            // jerq6: content beyond the scored span is unscored; treat it fail
            // closed (maximal score) so the item always reaches deep screening.
            log.warn('Intake L1.5 scored only the leading span of oversized content; escalating fail closed', {
              scoredChars: injectionClassifierMaxContentChars(policy),
              contentChars: text.length,
            });
            return { ...classified, score: 1 };
          },
        },
      }
      : {}),
    escalation,
    quarantine,
    ...(input.receipts ? { receipts: input.receipts } : {}),
    actor: 'gateway:intake-screening',
    ...(input.onFailClosedScreening ? { onFailClosed: input.onFailClosedScreening } : {}),
    ...(input.onScreeningTiming ? { onTiming: input.onScreeningTiming } : {}),
    ...(input.onPostEscalation ? { onPostEscalation: input.onPostEscalation } : {}),
    ...(input.onInlineShadowFinding
      ? { onInlineShadowFinding: input.onInlineShadowFinding }
      : {}),
  });
  // ── Vision intake screener (htm9.8) ──
  // enabled + backend        → wired.
  // enabled + no backend     → enforce: FAIL STARTUP (an enforce-mode image
  //                            surface with no screener would either deliver
  //                            unscreened or withhold every image — both are
  //                            misconfigurations to surface, not runtime
  //                            states); shadow: loud skip, observe-only.
  // disabled                 → not wired (pre-htm9.8 behavior, explicit knob).
  let visionIntake: GatewayVisionIntakeScreener | null = null;
  if (policy.visionScreener.enabled) {
    visionIntake = {
      screenImage: async (request) => toVisionIntakeImageScreenResult(
        await evaluateVisionIntake({
          image: request.image,
          origin: {
            ref: request.originRef.slice(0, 2048),
            ...(request.originDetail !== undefined
              ? { detail: request.originDetail.slice(0, COGSEC_ORIGIN_DETAIL_MAX_CHARS) }
              : {}),
          },
          ...(request.subjectIndex !== undefined
            ? { subject: { kind: 'attachment', index: request.subjectIndex } }
            : {}),
          ...(request.canonicalContactId !== undefined
            ? { canonicalContactId: request.canonicalContactId }
            : {}),
          ...(request.envelopeId !== undefined ? { envelopeId: request.envelopeId } : {}),
          policy,
          model: liveScreenerModels.current().vision!,
          screening,
          backend,
          ...(input.onScreenerProviderRejected
            ? { onProviderRejected: input.onScreenerProviderRejected }
            : {}),
          ...(usageLedger ? { usageLedger } : {}),
          quarantine,
          ...(input.screenerTestCompletion
            ? { testCompletion: input.screenerTestCompletion }
            : {
                materializeImage: async (image: VisionIntakeImageInput) => {
                  if (!image.url) return image;
                  const remote = await fetchRemoteImageBinary(
                    image.url,
                    input.config,
                    globalThis.fetch,
                  );
                  return {
                    dataBase64: Buffer.from(remote.bytes).toString('base64'),
                    mimeType: remote.contentType,
                  };
                },
              }),
        }),
      ),
    };
  }

  log.info('Gateway intake screening composed', {
    mode: policy.mode,
    receiptsWired: input.receipts !== undefined,
    l15Enabled: classifier !== null,
    l15Degraded: injectionClassifierDegraded,
    escalationWired: true,
    visionScreenerEnabled: policy.visionScreener.enabled,
    visionIntakeWired: visionIntake !== null,
  });

  return {
    screening,
    quarantine,
    visionIntake,
    injectionClassifier: {
      enabled: classifier !== null,
      degraded: injectionClassifierDegraded,
      modelDir,
    },
    refreshScreenerModels: () => liveScreenerModels.refresh(verifyScreenerModels),
    dispose: async () => {
      if (ownsClassifier) await classifier?.dispose();
    },
  };
}
