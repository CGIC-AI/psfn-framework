import {
  captureViewerCeilingFromRequest,
  hasAdmittedViewerContext,
  type ViewerCeiling,
} from '../../core/session/viewer-ceiling.js';
import { randomUUID } from 'node:crypto';
import type { AgentTool } from '../../boundary/pi-agent/index.js';
import type {
  CapabilityTier,
  SubstrateConfig,
} from '../../system/config/runtime-config-contracts.js';
import { sanitizeCoreSubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { EventBus } from '../../shared/event-bus.js';
import type {
  LLMProviderPort as LLMProvider,
  MemoryProvider,
} from '../../core/agent/contracts.js';
import type { EmbeddingProviderPort as EmbeddingService } from '../../shared/contracts/embedding-provider.js';
import { SubstrateAgent } from '../../core/agent/substrate-agent.js';
import {
  SUBAGENT_WORKER_LANE,
  createWorkerExecutionPolicy,
} from '../../core/agent/worker-lanes.js';
import type { ToolWiringValidationMode } from '../../core/agent/tool-wiring-validator.js';
import {
  normalizeCapabilityTier,
  resolveTierCapabilityTokens,
} from '../../system/capabilities/tiers.js';
import type {
  CapabilityAccess,
  CapabilityGrantSnapshot,
} from '../../system/capabilities/access.js';
import { resolveCoreCompanionIdFromConfig } from '../../core/identity/companion-runtime.js';
import {
  createGatewayRoutingEnvelope,
  type GatewayRoutingEnvelope,
  type ShardLineage,
} from '../../shared/routing/envelope.js';
import type { ChannelType, SubstrateMessage, WyomingRoutingMetadata } from '../../shared/contracts/runtime.js';
import type { IntakeEnvelopeSnapshot } from '../../shared/contracts/intake-envelope.js';
import type { SessionStore } from '../../persistence/sessions/store.js';
import { SessionManager } from '../../core/session/manager.js';
import { inferSessionChannelType } from '../../core/session/session-id.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import { createComponentLogger } from '../../shared/logger.js';
import { requestSubagentRunNotes } from './automata-run-notes.js';
import { AGENT_LOOP_MAX_ASSISTANT_STEPS_PER_RUN } from '../../core/agent/turn-limits.js';
import {
  buildCompletionHandoffDedupeKey,
  buildFailedCompletionHandoffDelivery,
  emitCompletionHandoff,
  safeEmitCompletionHandoffError,
  summarizeCompletionText,
  type CompletionHandoffEmission,
  type CompletionHandoffInput,
} from '../../core/agent/completion-handoff.js';
import type {
  CompletionNoticeBuffer,
  CompletionNoticeDeliveryPort,
} from '../../core/agent/completion-notices.js';
import { assertWorkSpecLaneParity } from '../../primitives/llm/work-spec.js';
import { buildShardLineageEnvelope } from '../shards/result-lineage.js';
import type { ShardResultLineageEnvelope } from '../shards/result-lineage.js';
import { cloneIntakeSnapshots } from '../../core/cogsec/intake/derived-content.js';
import {
  createGovernedSubagentMemoryTool,
  createSubagentMemoryProviderFacade,
  resolveSubagentMemoryWritePolicy,
  type SubagentFoldReviewPort,
  type SubagentMemoryWritePolicy,
} from './memory-governance.js';
import {
  GOVERNED_SUBAGENT_TOOL_POLICIES,
  createGovernedSubagentTool,
} from './tool-governance.js';
import type { SubagentControlPort } from './port.js';
import { SubagentTaskRegistry } from './task-registry.js';
import type { HostedAutomatonOutcome, SubagentHostExecutionPort } from './host-execution.js';
import type { AutomataRunRegistry } from '../automata/run-registry.js';
import type { AutomataArtifactRef } from '../automata/registry-contract.js';
import type { AutomataSessionClassificationService } from '../automata/session-classification.js';
import {
  isAutomataBusWorkerEligible,
  openAutomataBusWorkerRun,
  type AutomataBusWorkerAccess,
  type AutomataBusWorkerRun,
  type AutomataWorkerOutcome,
  type AutomataWorkerRunPort,
  type AutomataWorkerTerminalRequest,
} from '../automata/bus/worker-access.js';
import { resolveSubagentAutomatonClass } from './automaton-class.js';
import { buildSubagentWorkSpec, createSubagentWorkSpecProvider } from './work-spec.js';
import {
  type AutomataTerminalLifecyclePort,
  type AutomataTerminalLifecycleDelivery,
  type AutomataWorkerLineage,
} from '../automata/terminal-lifecycle.js';
import {
  deriveSubagentCapabilityGrant,
  type DerivedSubagentCapabilityGrant,
} from './capability-access.js';
import { SubagentExecutionError } from './types.js';
import {
  layerRoleSystemPrompt,
  resolveSubagentRole,
  type ResolvedSubagentRole,
} from './role-registry.js';
import type {
  SubagentExecutionRequest,
  SubagentExecutionSourceContext,
  SubagentDurableTaskInspection,
  SubagentPartialResult,
  SubagentRemainingBudget,
  SubagentRuntimeArtifactView,
  SubagentRuntimeTaskDetail,
  SubagentRuntimeResumeView,
  SubagentRuntimeSnapshot,
  SubagentRuntimeSnapshotOptions,
  SubagentRuntimeTaskView,
  SubagentResult,
  SubagentTaskRecord,
  WyomingSubagentDelegationRequest,
} from './types.js';

const log = createComponentLogger('SubagentFaculty');

/** mmo9.7.7: which declared work-spec budget ceiling curtailed a bounded run. */
interface SubagentBudgetExhaustion {
  reason: 'deadline' | 'output_tokens';
}

const DEFAULT_MAX_CONCURRENT = 8;
const DEFAULT_MAX_TURNS = 1;
const DEFAULT_RECENT_RESULT_LIMIT = 25;
const DEFAULT_SUBAGENT_CAPABILITIES = ['general'] as const;

const BLOCKED_SUBAGENT_TOOL_NAMES = new Set([
  'subagent',
  'spawn_subagent',
  'spawn_shard',
  'shard',
  'load_tools',
  'toolset',
  // p0le: identity/purpose truth (prompt layers, persona, north-star intents)
  // has no task-scoped use in a bounded child; the trust surface joins its
  // already-blocked split aliases (contact_*) — the canonical `contact` tool
  // multiplexes set_trust/set_relationship/link_identity/block, and the
  // pre-existing list blocked even the split reads.
  'identity',
  'north_star',
  // notify is the operator emergency button, not a companion outbound surface.
  // delegateWyomingSession plumbs caller-supplied message identity through, so a
  // future human-authored ingress would open the provenance gate in ntfy.ts and
  // let a bounded child dispatch external notify sends. Exclude it at the source
  // now (root-cause fix, ahead of any human-authored caller) rather than relying
  // on the today-empty Wyoming capability grant.
  'notify',
  'contact',
  'contact_list',
  'contact_lookup',
  'contact_note',
  'contact_set_trust',
  'contact_link_identity',
  'contact_set_channel_privacy',
  'contact_set_machine_intelligence',
  // c7d: legacy split memory mutation surfaces and the delete class never
  // reach a subagent loop; the canonical `memory` surface is injected only
  // through the memory-governance wrapper (see resolveInjectedTools).
  'memory_write',
  'memory_import_batch',
  'memory_patch',
  'memory_redact',
  'memory_delete',
  'undo_memory_delete',
  // The ordinary catalog must never supply an unbound Bus surface. Eligible
  // workers receive a fresh tool bound to their authoritative run scope below.
  'automata_bus',
  // She has one body, and only she moves it.
  'embody',
]);
const SUBAGENT_TASK_AUTHOR_ID = 'system:subagent-task';
const SUBAGENT_TASK_AUTHOR_NAME = 'SubagentTask';
const SUBAGENT_CONTROL_AUTHOR_ID = 'system:subagent-control';
const SUBAGENT_CONTROL_AUTHOR_NAME = 'SubagentControl';

function resolveMessageChannelType(channelId: string): ChannelType {
  const inferred = inferSessionChannelType(channelId);
  return inferred && inferred !== 'subagent' ? inferred : 'api';
}

function normalizeSubagentMaxTurns(value: unknown): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_TURNS;
  return Math.max(1, Math.min(AGENT_LOOP_MAX_ASSISTANT_STEPS_PER_RUN, Math.trunc(value as number)));
}

export interface SubagentToolCatalog {
  core: readonly AgentTool<any>[];
  extended: readonly AgentTool<any>[];
}

export interface SubagentAuditTrail {
  append(event: string, details?: Record<string, unknown>): unknown;
}

export interface SubagentFacultyDeps {
  eventBus: EventBus;
  llmProvider: LLMProvider;
  sessionStore: SessionStore;
  /** Buffer for compact companion-facing completion notices (never session-persisted). */
  completionNotices?: CompletionNoticeBuffer | null;
  /** Canonical parent-orchestration result delivery; production uses this instead of direct buffering. */
  completionNoticeDelivery?: CompletionNoticeDeliveryPort | null;
  embeddingService: EmbeddingService | null;
  memoryProvider: MemoryProvider | null;
  config: SubstrateConfig;
  parentSystemPrompt: string;
  maxConcurrent?: number;
  toolCatalogProvider?: () => SubagentToolCatalog;
  auditTrail?: SubagentAuditTrail;
  runtimeMode?: ToolWiringValidationMode;
  /**
   * c7d: shared shard fold-review queue used to stage restricted-class
   * (emotional/relational/boundary) subagent memory candidates. Absent →
   * restricted writes are denied outright (fail closed), never written.
   */
  foldReviewController?: SubagentFoldReviewPort | null;
  /**
   * One atomic read of the parent's authoritative capability owner. Production
   * composition supplies the same snapshot seam used for shard derivation.
   */
  snapshotParentCapabilityGrant?: () => CapabilityGrantSnapshot;
  /**
   * hrmrq.54: the parent's intake screening service, resolved lazily at spawn
   * time (composition assigns it onto the parent SessionManager after
   * construction). Without it a subagent's SessionManager screens NOTHING —
   * its tool results enter the bounded worker's turn and session unscreened
   * while the parent's identical tool output is gated. Absent ⇒ firewall off
   * for this runtime (matches the parent's own null contract).
   */
  intakeScreeningProvider?: () => SessionManager['intakeScreening'];
  /** Parent prompt-foldback firewall services, resolved together and late. */
  completionIntakeProvider?: () => {
    screening: SessionManager['intakeScreening'];
    sinkGate: SessionManager['intakeSinkGate'];
  };
  /** Exact async-local parent turn envelopes captured before detached work. */
  activeTurnIntakeEnvelopesProvider?: () => readonly IntakeEnvelopeSnapshot[];
  /** Hydrated companion-scoped durable automata registry. */
  automataRunRegistry?: AutomataRunRegistry;
  /** Creation-time durable classification; must complete before the worker can write its journal. */
  automataSessionClassification?: Pick<AutomataSessionClassificationService, 'classifyAtCreation'>;
  /** Companion-bound Bus prompt/tool adapter. Absent means no Bus prompt or tool. */
  automataBusWorkerAccess?: AutomataBusWorkerAccess | null;
  /** Durable terminal handoff/inspection adapter; receives references, never raw worker text. */
  automataLifecyclePort?: AutomataTerminalLifecyclePort | null;
  /**
   * Optional host-executed automata port: when present, spawned automata run
   * their attempts on the host (e.g. Hermes subagents) rather than inside the
   * in-process agent loop. Absent, every spawn runs in core as usual.
   */
  hostExecution?: SubagentHostExecutionPort | null;
}

export interface WyomingSubagentDelegationResult {
  subagentId: string;
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  lineage?: ShardLineage;
  gatewayRouting: GatewayRoutingEnvelope;
}

interface ActiveSubagentHandle {
  subagentId: string;
  request: SubagentExecutionRequest;
  baseMessage: SubstrateMessage;
  ingestedIntakeEnvelopes: IntakeEnvelopeSnapshot[];
  /** The spawning conversation's viewer ceiling (psfn-framework-mzytp). */
  viewerCeiling: ViewerCeiling | null;
  channelId: string;
  startTime: number;
  maxTurns: number;
  /** bead 7ym.2.1 — resolved role profile (null when no role was requested). */
  resolvedRole: ResolvedSubagentRole | null;
  /** bead 7ym.2.1 — effective system prompt: role instructions layered over inherited identity. */
  systemPrompt: string;
  /** Governed Bus lifecycle owning this run's briefing, tool, and terminal. */
  automataRun: AutomataBusWorkerRun;
  /** True when attempts execute on an external host via `deps.hostExecution`. */
  hosted: boolean;
  /** bead 7ym.2.2 — role wall-clock deadline (ms), enforced as a turn-boundary budget ceiling. */
  roleTimeoutMs?: number;
  capabilities: string[];
  requiredCapabilities: string[];
  capabilityAccess: CapabilityAccess;
  parentCapabilityTier: CapabilityTier;
  memoryWritePolicy: SubagentMemoryWritePolicy;
  agentLoop: SubstrateAgent | null;
  pendingMessages: SubstrateMessage[];
  cancelReason?: string;
  /** Exact raw-session entry reference for the latest bounded-turn output. */
  latestOutputRef?: string;
  completion: Promise<SubagentResult>;
  resolveCompletion: (result: SubagentResult) => void;
  settled: boolean;
  /**
   * Follow-up/steer turns dispatched onto this subagent's SubstrateAgent
   * (via `message`) run as fresh ordinary turns that are not part of the
   * bounded `runHandle` loop. They still write to the subagent session, so
   * the faculty must await them before reporting the subagent terminal —
   * otherwise a "completed" subagent can keep writing to a session whose
   * backing store the caller has already disposed (psfn-framework-k510).
   */
  outstandingTurns: Promise<void>[];
}

type SubagentExecutionResult = Omit<SubagentResult, 'completionHandoff'>;

export class SubagentFaculty implements SubagentControlPort {
  readonly portFamily = 'subagent' as const;

  private readonly maxConcurrent: number;
  private readonly taskRegistry: SubagentTaskRegistry;
  private readonly auditTrail: SubagentAuditTrail | null;
  private readonly activeHandles = new Map<string, ActiveSubagentHandle>();
  private readonly recentResults = new Map<string, SubagentResult>();
  private readonly recentResultIds: string[] = [];
  /** bead 7ym.2.2 — live count of active tasks per role, for role concurrency caps. */
  private readonly roleActiveCounts = new Map<string, number>();

  constructor(private readonly deps: SubagentFacultyDeps) {
    // Owner-file setting (zet.7): explicit deps override wins (tests/embedding),
    // then the operator's settings.json value, then the compiled default.
    this.maxConcurrent = Math.max(
      1,
      Math.trunc(deps.maxConcurrent ?? deps.config.subagentMaxConcurrent ?? DEFAULT_MAX_CONCURRENT),
    );
    this.auditTrail = deps.auditTrail ?? null;
    this.taskRegistry = new SubagentTaskRegistry({ runRegistry: deps.automataRunRegistry });
  }

  /** Resolved concurrency cap on active subagent tasks (owner-file backed, zet.7). */
  get maxConcurrentTasks(): number {
    return this.maxConcurrent;
  }

  async execute(request: SubagentExecutionRequest): Promise<SubagentResult> {
    const task = await this.spawn(request);
    const result = await this.wait(task.subagentId);
    if (result.outcome === 'completed') {
      return result;
    }
    throw new SubagentExecutionError(result);
  }

  async spawn(request: SubagentExecutionRequest): Promise<SubagentTaskRecord> {
    // Fail closed on a work spec whose declared lane does not reconcile with the
    // single runtime lane resolver (Law 12.4) before any worker is registered.
    assertWorkSpecLaneParity(request.workSpec);
    // psfn-framework-mzytp: the worker reads as no more than the conversation
    // that spawned it. A programmatic delegation of an inbound message outside
    // any turn runs that message's own conversation, which resolves its own
    // viewer; every other spawn without an admitted viewer is refused.
    const viewerCeiling: ViewerCeiling | null = request.message && !hasAdmittedViewerContext()
      ? null
      : captureViewerCeilingFromRequest('Automata spawn');
    const subagentId = `subagent-${randomUUID()}`;
    const executionChannelId = normalizeExecutionChannelId(request.executionChannelId)
      ?? `subagent:${subagentId}`;
    const startTime = Date.now();
    if (this.taskRegistry.getActiveCount() >= this.maxConcurrent) {
      await this.emitBlockedSpawnHandoff(
        request,
        subagentId,
        'concurrency_limit',
        `Automata limit reached (${this.maxConcurrent} concurrent). Wait for active automata tasks to finish.`,
      );
      throw new Error(
        `Automata limit reached (${this.maxConcurrent} concurrent). Wait for active automata tasks to finish.`,
      );
    }

    // bead 7ym.2.1: resolve the named role before the capability grant so an
    // unknown role, malformed registry, or blank role name fails the spawn
    // closed with a structured error rather than silently running role-less.
    let resolvedRole: ResolvedSubagentRole | null = null;
    if (request.role !== undefined) {
      try {
        resolvedRole = resolveSubagentRole(this.deps.config.subagentRoles, request.role);
      } catch (error) {
        const message = toErrorMessage(error);
        await this.emitBlockedSpawnHandoff(request, subagentId, 'unknown_role', message);
        throw error instanceof Error ? error : new Error(message);
      }
    }
    const durableLineage = this.resolveAutomataLineage(request, subagentId, executionChannelId);
    const roleAllowsAutomataBus = resolvedRole?.definition.allowedTools === undefined
      || resolvedRole.definition.allowedTools.includes('automata_bus');
    const automataBusAccess = roleAllowsAutomataBus
      ? this.deps.automataBusWorkerAccess ?? null
      : null;
    const automataBusEligible = isAutomataBusWorkerEligible(
      automataBusAccess,
      durableLineage.automatonClass,
    );

    // bead 7ym.2.2: a role can only NARROW the parent tier. Enforce the per-role
    // concurrency ceiling before registration, then clamp turns and intersect
    // the advertised capabilities so the role never widens the deployment tier.
    if (resolvedRole?.definition.maxConcurrent !== undefined) {
      const activeForRole = this.roleActiveCounts.get(resolvedRole.name) ?? 0;
      if (activeForRole >= resolvedRole.definition.maxConcurrent) {
        const error = `Subagent role "${resolvedRole.name}" concurrency limit reached `
          + `(${resolvedRole.definition.maxConcurrent} concurrent). `
          + `Wait for active "${resolvedRole.name}" tasks to finish.`;
        await this.emitBlockedSpawnHandoff(request, subagentId, 'role_concurrency_limit', error);
        throw new Error(error);
      }
    }

    const maxTurns = this.resolveEffectiveMaxTurns(request.maxTurns, resolvedRole);
    const capabilities = this.narrowCapabilitiesByRole(
      this.resolveAdvertisedCapabilities(request.capabilities),
      resolvedRole,
    );
    const requiredCapabilities = this.resolveRequiredCapabilities(request.requiredCapabilities);
    const missingCapabilities = requiredCapabilities.filter(capability => !capabilities.includes(capability));
    if (missingCapabilities.length > 0) {
      await this.emitBlockedSpawnHandoff(
        request,
        subagentId,
        'missing_capabilities',
        `Automata routing denied: "${request.name}" is missing required capability tokens `
        + `(${missingCapabilities.join(', ')}).`,
      );
      throw new Error(
        `Automata routing denied: "${request.name}" is missing required capability tokens `
        + `(${missingCapabilities.join(', ')}).`,
      );
    }
    const capabilityGrant = this.resolveCapabilityGrant(
      [
        ...capabilities,
        ...(request.memoryWriteElevation ? ['memory.write'] : []),
        ...(automataBusEligible ? ['automata.bus.read', 'automata.bus.write'] : []),
      ],
    );
    if (capabilityGrant.deniedExplicitTokens.length > 0) {
      const deniedTokens = capabilityGrant.deniedExplicitTokens.join(', ');
      const error = `Automata capability request denied: "${request.name}" requested `
        + `${deniedTokens}, which the parent tier "${capabilityGrant.parentTier}" does not grant.`;
      await this.emitBlockedSpawnHandoff(
        request,
        subagentId,
        'capability_escalation',
        error,
      );
      throw new Error(error);
    }

    // c7d: resolve the memory write-tier ceiling before any registration so a
    // malformed elevation (blank reason) fails the spawn closed.
    const memoryWritePolicy = resolveSubagentMemoryWritePolicy({
      capabilities,
      ...(request.memoryWriteElevation ? { memoryWriteElevation: request.memoryWriteElevation } : {}),
    });

    const workerExecution = createWorkerExecutionPolicy(SUBAGENT_WORKER_LANE);
    const baseMessage = this.buildBaseMessage(subagentId, executionChannelId, request);
    const ingestedIntakeEnvelopes = cloneIntakeSnapshots(
      request.message?.routing?.intakeEnvelopes
        ?? this.deps.activeTurnIntakeEnvelopesProvider?.(),
    );
    if (memoryWritePolicy.mode === 'elevated') {
      if (!this.auditTrail) {
        throw new Error(
          'Automata memory-write elevation requires an audit trail before the worker can be registered.',
        );
      }
      // Record the trusted programmatic grant before registration. A missing or
      // throwing audit sink leaves no queued task and no runnable worker.
      this.auditTrail.append('subagent.memory.elevation.granted', {
        subagentId,
        name: request.name,
        channelId: executionChannelId,
        reason: memoryWritePolicy.reason,
      });
    }
    const taskRegistration = this.taskRegistry.register({
      subagentId,
      name: request.name,
      task: request.task,
      channelId: executionChannelId,
      capabilities,
      requiredCapabilities,
      ...(request.sourceContext ? { sourceContext: request.sourceContext } : {}),
      taskId: durableLineage.taskId,
      ...(durableLineage.parentRunId ? { parentRunId: durableLineage.parentRunId } : {}),
      ...(durableLineage.sourceRunId ? { sourceRunId: durableLineage.sourceRunId } : {}),
      sessionIds: durableLineage.sessionIds,
      createdAt: startTime,
    });
    const task = taskRegistration instanceof Promise ? await taskRegistration : taskRegistration;
    if (this.deps.automataRunRegistry) {
      const classifier = this.deps.automataSessionClassification;
      if (!classifier) {
        throw new Error('Automata subagent session creation requires durable classification');
      }
      const run = this.deps.automataRunRegistry.getRun(durableLineage.runId);
      if (!run) throw new Error('Automata subagent run disappeared before session classification');
      await classifier.classifyAtCreation({
        companionId: run.companionId,
        sessionId: executionChannelId,
        createdAtMs: startTime,
        owner: {
          kind: 'automata',
          runId: run.runId,
          automatonClass: run.automatonClass,
          workerGeneration: run.workerGeneration,
        },
      });
    }
    // One governed Bus-aware lifecycle owns identity binding, the durable run
    // start, the bounded briefing, tool formation, the deterministic terminal
    // handoff, and exactly-once terminalization for this run.
    let automataRun: AutomataBusWorkerRun;
    try {
      automataRun = await openAutomataBusWorkerRun({
        access: automataBusAccess,
        run: this.createSubagentRunPort(subagentId, durableLineage),
        terminal: this.deps.automataLifecyclePort ?? null,
        briefingQuery: request.name,
        telemetry: event => this.auditTrail?.append('subagent.automata_lifecycle.stage', {
          subagentId,
          ...event,
        }),
      });
    } catch (error) {
      const message = toErrorMessage(error);
      await this.taskRegistry.markFailed(
        subagentId,
        'automata_bus_formation_failed',
        message,
        Date.now(),
      );
      await this.emitBlockedSpawnHandoff(request, subagentId, 'automata_bus_formation', message);
      throw error instanceof Error ? error : new Error(message);
    }
    const automataBusPrompt = automataRun.promptBlock ?? undefined;
    // Stable public prompt order: inherited identity, bounded Bus layer, then
    // the owner-resolved role posture. The task remains the first user message.
    const systemPrompt = layerRoleSystemPrompt(
      this.deps.parentSystemPrompt,
      request.systemPrompt,
      resolvedRole,
      automataBusPrompt,
    );
    this.auditTrail?.append('subagent.lifecycle.transition', {
      subagentId,
      from: 'none',
      to: 'queued',
      reason: task.stateReason,
      workerLane: SUBAGENT_WORKER_LANE,
      workerProfileClass: workerExecution.profileClass,
      modelPurpose: workerExecution.modelPurpose,
      channelId: executionChannelId,
    });
    this.auditTrail?.append('subagent.execute.start', {
      subagentId,
      name: request.name,
      channelId: executionChannelId,
      maxTurns,
      capabilities,
      requiredCapabilities,
      memoryWritePolicy: memoryWritePolicy.mode,
      workerLane: SUBAGENT_WORKER_LANE,
      workerProfileClass: workerExecution.profileClass,
      modelPurpose: workerExecution.modelPurpose,
    });
    const completion = createDeferred<SubagentResult>();
    const handle: ActiveSubagentHandle = {
      subagentId,
      request,
      baseMessage,
      ingestedIntakeEnvelopes,
      viewerCeiling,
      channelId: executionChannelId,
      startTime,
      maxTurns,
      resolvedRole,
      systemPrompt,
      automataRun,
      hosted: this.deps.hostExecution != null,
      ...(resolvedRole?.definition.timeoutMs !== undefined
        ? { roleTimeoutMs: resolvedRole.definition.timeoutMs }
        : {}),
      capabilities,
      requiredCapabilities,
      capabilityAccess: capabilityGrant.access,
      parentCapabilityTier: capabilityGrant.parentTier,
      memoryWritePolicy,
      agentLoop: null,
      pendingMessages: [],
      completion: completion.promise,
      resolveCompletion: completion.resolve,
      settled: false,
      outstandingTurns: [],
    };
    this.activeHandles.set(subagentId, handle);
    if (resolvedRole) {
      this.roleActiveCounts.set(
        resolvedRole.name,
        (this.roleActiveCounts.get(resolvedRole.name) ?? 0) + 1,
      );
    }
    const hostExecution = this.deps.hostExecution;
    queueMicrotask(() => {
      void (hostExecution ? this.runHostedHandle(handle, hostExecution) : this.runHandle(handle));
    });
    return task;
  }

  async message(subagentId: string, message: string): Promise<SubagentRuntimeTaskView> {
    const handle = this.requireActiveHandle(subagentId);
    if (this.isCancellationRequested(handle)) {
      throw new Error(`Automaton "${subagentId}" is cancelling and cannot accept new messages.`);
    }
    if (handle.hosted) {
      throw new Error(`Automaton "${subagentId}" runs on the host and cannot accept follow-up messages.`);
    }
    const content = normalizeRequiredText(message, 'message');
    const followUp = this.buildControlMessage(handle.channelId, content);
    if (handle.agentLoop) {
      this.trackOutstandingTurn(handle, handle.agentLoop.followUp(followUp), followUp.id);
    } else {
      handle.pendingMessages.push(followUp);
    }
    this.auditTrail?.append('subagent.message.queued', {
      subagentId,
      channelId: handle.channelId,
      deliveryState: handle.agentLoop ? 'running' : 'queued',
    });
    const taskView = this.getRuntimeTaskView(subagentId, { transcriptLimit: 8 });
    if (!taskView) {
      throw new Error(`Unknown automaton task "${subagentId}".`);
    }
    return taskView;
  }

  async wait(subagentId: string): Promise<SubagentResult> {
    const activeHandle = this.activeHandles.get(subagentId);
    if (activeHandle) {
      return cloneSubagentResult(await activeHandle.completion);
    }

    const recentResult = this.recentResults.get(subagentId);
    if (recentResult) {
      return cloneSubagentResult(recentResult);
    }

    throw new Error(`Unknown automaton task "${subagentId}".`);
  }

  async cancel(subagentId: string, reason?: string): Promise<SubagentResult> {
    const handle = this.activeHandles.get(subagentId);
    if (!handle) {
      const recentResult = this.recentResults.get(subagentId);
      if (recentResult) {
        return cloneSubagentResult(recentResult);
      }
      throw new Error(`Unknown automaton task "${subagentId}".`);
    }

    if (!this.isCancellationRequested(handle)) {
      handle.cancelReason = normalizeOptionalText(reason) ?? 'cancel_requested';
      this.auditTrail?.append('subagent.cancel.requested', {
        subagentId,
        channelId: handle.channelId,
        reason: handle.cancelReason,
      });
      if (handle.agentLoop) {
        handle.agentLoop.abort();
      } else if (handle.hosted && this.deps.hostExecution) {
        this.deps.hostExecution.cancel(subagentId, handle.cancelReason);
      } else {
        await this.finishHandle(handle, this.finalizeCancelled(handle, 0, 0, '', '', 0));
      }
    }

    return cloneSubagentResult(await handle.completion);
  }

  async discover(taskQuery: string, limit?: number): Promise<SubagentTaskRecord[]> {
    return this.taskRegistry.findByTaskDescription(
      normalizeRequiredText(taskQuery, 'task query'),
      normalizePositiveInteger(limit, 10),
    );
  }

  async inspect(subagentId: string): Promise<SubagentDurableTaskInspection | null> {
    const task = this.taskRegistry.getActiveTask(subagentId)
      ?? this.taskRegistry.getRecentTasks(Number.MAX_SAFE_INTEGER)
        .find(candidate => candidate.subagentId === subagentId);
    if (!task) return null;
    const lineage = task.lineage ?? {
      automatonClass: resolveSubagentAutomatonClass(task.sourceContext),
      runId: task.subagentId,
      taskId: task.sourceContext?.originatingTaskId ?? task.subagentId,
      workerId: task.subagentId,
      sessionIds: [task.channelId],
    };
    const bus = this.deps.automataLifecyclePort
      ? await this.deps.automataLifecyclePort.inspectRun(lineage)
      : undefined;
    if (bus && (bus.runId !== lineage.runId || bus.taskId !== lineage.taskId)) {
      throw new Error(`Automata lifecycle inspection returned mismatched lineage for "${subagentId}".`);
    }
    return {
      task,
      lineage: {
        ...lineage,
        sessionIds: [...lineage.sessionIds],
      },
      ...(bus
        ? {
            bus: {
              ...bus,
              sessionIds: [...bus.sessionIds],
              findingRefs: [...bus.findingRefs],
              evidenceRefs: [...bus.evidenceRefs],
              artifactRefs: bus.artifactRefs.map(reference => ({ ...reference })),
              handoffRefs: [...bus.handoffRefs],
            },
          }
        : {}),
      rawSession: {
        separatelyGoverned: true,
        sessionIds: [...lineage.sessionIds],
        accessSurface: 'subagent.status',
      },
    };
  }

  private async runHandle(handle: ActiveSubagentHandle): Promise<void> {
    if (handle.settled) return;

    // mmo9.7.7: hoisted above the try so a mid-turn cancel that aborts the
    // in-flight handleMessage (surfacing as a throw) preserves the accumulated
    // partial in the catch path — otherwise the cancelled result would discard
    // every completed turn's tokens/checkpoint (mmo9.7.7 P1).
    let totalInput = 0;
    let totalOutput = 0;
    let lastModel = '';
    let lastContent = '';
    let turns = 0;

    try {
      const sessionManager = new SessionManager(
        this.deps.sessionStore,
        this.deps.config,
        this.deps.eventBus,
      );
      // hrmrq.54: subagent tool results are screened exactly like the
      // parent's — both the scheduler seam (SubstrateAgent's
      // toolResultScreener reads sessionManager.intakeScreening lazily) and
      // the persistence seam key off this assignment.
      sessionManager.intakeScreening = this.deps.intakeScreeningProvider?.() ?? null;
      // mmo9.7.7: thread the request's typed work spec onto the bounded worker's
      // model calls through the mmo9.7.1 client seam (no new admission logic).
      const workSpecProvider = createSubagentWorkSpecProvider(
        this.deps.llmProvider,
        handle.request.workSpec,
      );
      const agentLoop = new SubstrateAgent(
        this.deps.eventBus,
        workSpecProvider,
        sessionManager,
        handle.systemPrompt,
        sanitizeCoreSubstrateConfig(this.deps.config),
        {
          runtimeMode: this.deps.runtimeMode === 'gateway' ? 'gateway' : undefined,
          // Subagents are ephemeral and intentionally own no durable post-turn lane.
          backgroundWorkDisabled: true,
        },
      );
      agentLoop.setCapabilityAccess(handle.capabilityAccess);
      if (handle.viewerCeiling) agentLoop.setViewerCeiling(handle.viewerCeiling);
      handle.agentLoop = agentLoop;

      if (this.deps.memoryProvider) {
        // c7d: never hand the raw provider instance to a subagent loop — the
        // facade forwards only the read methods of the MemoryProvider contract.
        agentLoop.memoryProvider = createSubagentMemoryProviderFacade(this.deps.memoryProvider);
        this.auditTrail?.append('subagent.memory.provider.facade', {
          subagentId: handle.subagentId,
        });
      }

      const injectedTools = this.resolveInjectedTools(handle);
      for (const tool of injectedTools) {
        agentLoop.registerTool(tool);
      }
      this.auditTrail?.append('subagent.tools.injected', {
        subagentId: handle.subagentId,
        tier: handle.capabilityAccess.getTier(),
        parentTier: handle.parentCapabilityTier,
        grantedCapabilities: [...handle.capabilityAccess.getGrantedTokens()],
        tools: injectedTools.map(tool => tool.name),
        ...(handle.resolvedRole ? { role: handle.resolvedRole.name } : {}),
      });

      if (this.isCancellationRequested(handle)) {
        await this.finishHandle(handle, this.finalizeCancelled(handle, 0, 0, '', '', 0));
        return;
      }

      await this.transitionTask(handle.subagentId, 'running', 'agent_initialized', handle.startTime);
      await this.emitLifecycleProgressHandoff(handle, 'started', 0);
      this.flushPendingMessages(handle);

      for (let turn = 0; turn < handle.maxTurns; turn++) {
        const turnMessage = turn === 0
          ? handle.baseMessage
          : {
            ...handle.baseMessage,
            id: `${handle.subagentId}-turn-${turn}`,
            content: lastContent,
          };
        const response = await agentLoop.handleMessage(turnMessage);
        totalInput += response.metadata.inputTokens;
        totalOutput += response.metadata.outputTokens;
        lastModel = response.metadata.model;
        lastContent = response.content;
        handle.latestOutputRef = this.resolveLatestOutputRef(handle.channelId, response.content)
          ?? handle.latestOutputRef;
        turns += 1;
        await this.emitLifecycleProgressHandoff(handle, 'progress', turns);

        if (this.isCancellationRequested(handle)) {
          await this.finishHandle(handle, this.finalizeCancelled(
            handle,
            totalInput,
            totalOutput,
            lastModel,
            lastContent,
            turns,
          ));
          return;
        }

        // mmo9.7.7: honestly report budget_limited when a declared work-spec
        // budget (deadline / output-token ceiling) is crossed with bounded-loop
        // turns still unused. A single-turn run (its bounded deliverable) or the
        // final turn is never budget_limited — there is nothing left to curtail.
        if (turn < handle.maxTurns - 1) {
          const budget = this.evaluateBudgetExhaustion(handle, totalOutput, turns);
          if (budget) {
            await this.finishHandle(handle, this.finalizeBudgetLimited(
              handle,
              totalInput,
              totalOutput,
              lastModel,
              lastContent,
              turns,
              budget,
            ));
            return;
          }
        }

        if (turn === 0 && handle.maxTurns === 1) break;
      }

      const notes = await requestSubagentRunNotes({
        run: handle.automataRun,
        baseMessage: handle.baseMessage,
        subagentId: handle.subagentId,
        handleMessage: async message => await agentLoop.handleMessage(message),
        onFailure: error => {
          log.warn('Subagent run-notes turn failed; settling with the completed result', {
            subagentId: handle.subagentId,
            error,
          });
          this.auditTrail?.append('subagent.automata_notes.failed', {
            subagentId: handle.subagentId,
            error,
          });
        },
      });
      if (notes.requested) {
        totalInput += notes.inputTokens;
        totalOutput += notes.outputTokens;
        this.auditTrail?.append('subagent.automata_notes.requested', {
          subagentId: handle.subagentId,
          notesWritten: notes.notesWritten,
        });
      }

      await this.finishHandle(handle, this.finalizeCompleted(
        handle,
        totalInput,
        totalOutput,
        lastModel,
        lastContent,
        turns,
      ));
    } catch (error) {
      if (this.isCancellationRequested(handle)) {
        // Preserve the accumulated partial: a cancel that aborted an in-flight
        // turn still discarded no completed work.
        await this.finishHandle(handle, this.finalizeCancelled(
          handle,
          totalInput,
          totalOutput,
          lastModel,
          lastContent,
          turns,
        ));
        return;
      }
      await this.finishHandle(handle, this.finalizeFailed(handle, toErrorMessage(error)));
    }
  }

  private async runHostedHandle(
    handle: ActiveSubagentHandle,
    host: SubagentHostExecutionPort,
  ): Promise<void> {
    if (handle.settled) return;
    try {
      if (this.isCancellationRequested(handle)) {
        await this.finishHandle(handle, this.finalizeCancelled(handle, 0, 0, '', '', 0));
        return;
      }
      await this.transitionTask(handle.subagentId, 'running', 'agent_initialized', handle.startTime);
      await this.emitLifecycleProgressHandoff(handle, 'started', 0);
      const lineage = handle.automataRun.binding.lineage;
      const context = layerRoleSystemPrompt(
        '',
        handle.request.systemPrompt,
        handle.resolvedRole,
        handle.automataRun.promptBlock ?? undefined,
      ).trim();
      const outcome: HostedAutomatonOutcome = await host.execute({
        subagentId: handle.subagentId,
        runId: lineage.runId,
        taskId: lineage.taskId,
        automatonClass: lineage.automatonClass,
        name: handle.request.name,
        goal: handle.request.task,
        context: context.length > 0 ? context : null,
        busTool: handle.automataRun.tool,
      });
      this.auditTrail?.append('subagent.host_execution.end', {
        subagentId: handle.subagentId,
        outcome: outcome.kind,
        attempts: outcome.attempts,
      });
      if (outcome.kind === 'completed') {
        await this.finishHandle(handle, this.finalizeCompleted(handle, 0, 0, outcome.model, outcome.summary, 1));
      } else if (outcome.kind === 'cancelled') {
        await this.finishHandle(handle, this.finalizeCancelled(handle, 0, 0, '', '', 0));
      } else {
        await this.finishHandle(handle, this.finalizeFailed(
          handle,
          `${outcome.reason} after ${outcome.attempts} host attempts: ${outcome.lastFailure}`,
        ));
      }
    } catch (error) {
      if (this.isCancellationRequested(handle)) {
        await this.finishHandle(handle, this.finalizeCancelled(handle, 0, 0, '', '', 0));
        return;
      }
      await this.finishHandle(handle, this.finalizeFailed(handle, toErrorMessage(error)));
    }
  }

  getRuntimeTaskDetail(
    subagentId: string,
    options: SubagentRuntimeSnapshotOptions = {},
  ): SubagentRuntimeTaskDetail | null {
    const view = this.getRuntimeTaskView(subagentId, options);
    if (!view) return null;
    const result = this.recentResults.get(subagentId);
    return result
      ? { view, result: cloneSubagentResult(result) }
      : { view };
  }

  async delegateWyomingSession(
    request: WyomingSubagentDelegationRequest,
  ): Promise<WyomingSubagentDelegationResult> {
    const content = request.message.content.trim();
    if (!content) {
      throw new Error('Wyoming subagent delegation requires non-empty message content.');
    }

    const routing = request.routing ?? request.message.routing?.wyoming;
    this.auditTrail?.append('wyoming.subagent.delegate.start', {
      channelId: request.message.channelId,
      messageId: request.message.id,
      connectionId: routing?.connectionId,
      sessionId: routing?.sessionId,
      turnId: routing?.turnId,
      siteId: routing?.siteId,
      satelliteId: routing?.satelliteId,
    });

    try {
      const result = await this.execute({
        name: request.subagentName?.trim() || this.resolveWyomingSubagentName(routing),
        task: request.message.content,
        workSpec: buildSubagentWorkSpec({
          correlation: {
            channelId: request.message.channelId,
            ...(request.message.id ? { requestId: request.message.id } : {}),
            ...(routing?.turnId ? { turnId: routing.turnId } : {}),
          },
        }),
        message: request.message,
        executionChannelId: request.message.channelId,
        sourceContext: {
          channelId: request.message.channelId,
          ...(routing?.sessionId ? { logicalSessionId: routing.sessionId } : {}),
          requestId: request.message.id,
          ...(routing?.turnId ? { turnId: routing.turnId } : {}),
        },
        maxTurns: 1,
        capabilities: this.resolveWyomingRouteCapabilities(routing),
        requiredCapabilities: this.resolveWyomingRouteCapabilities(routing),
      });
      const gatewayRouting = createGatewayRoutingEnvelope({
        companionId: request.gatewayRouting?.companionId
          ?? request.message.routing?.gateway?.companionId
          ?? resolveCoreCompanionIdFromConfig(this.deps.config),
        ...(request.gatewayRouting?.shard || request.message.routing?.gateway?.shard
          ? { shard: request.gatewayRouting?.shard ?? request.message.routing?.gateway?.shard }
          : {}),
        subagentAddress: {
          executionPort: 'subagent',
          workerId: result.subagentId,
          lane: SUBAGENT_WORKER_LANE,
        },
      });
      this.auditTrail?.append('wyoming.subagent.delegate.end', {
        subagentId: result.subagentId,
        status: 'completed',
        durationMs: result.durationMs,
        channelId: request.message.channelId,
        messageId: request.message.id,
        companionId: gatewayRouting.companionId,
        shardCompanionId: gatewayRouting.shard?.shardCompanionId,
        parentShardId: gatewayRouting.shard?.parentShardId,
        connectionId: routing?.connectionId,
        sessionId: routing?.sessionId,
        turnId: routing?.turnId,
      });
      return {
        subagentId: result.subagentId,
        content: result.content,
        model: result.model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs: result.durationMs,
        lineage: gatewayRouting.shard,
        gatewayRouting,
      };
    } catch (error) {
      const message = toErrorMessage(error);
      this.auditTrail?.append('wyoming.subagent.delegate.end', {
        status: 'failed',
        error: message,
        channelId: request.message.channelId,
        messageId: request.message.id,
        connectionId: routing?.connectionId,
        sessionId: routing?.sessionId,
        turnId: routing?.turnId,
      });
      throw error;
    }
  }

  getActiveCount(): number {
    return this.taskRegistry.getActiveCount();
  }

  getActiveTasks(): SubagentTaskRecord[] {
    return this.taskRegistry.getActiveTasks();
  }

  getRecentTasks(limit?: number): SubagentTaskRecord[] {
    return this.taskRegistry.getRecentTasks(limit);
  }

  getResult(subagentId: string): SubagentResult | null {
    const result = this.recentResults.get(subagentId);
    return result ? cloneSubagentResult(result) : null;
  }

  getRuntimeSnapshot(options: SubagentRuntimeSnapshotOptions = {}): SubagentRuntimeSnapshot {
    const taskLimit = normalizePositiveInteger(options.taskLimit, 10);
    const transcriptLimit = normalizePositiveInteger(options.transcriptLimit, 8);
    const activeTasks = this.taskRegistry.getActiveTasks().map(task => this.buildRuntimeTaskView(task, transcriptLimit));
    const recentTasks = this.taskRegistry.getRecentTasks(taskLimit).map(task => this.buildRuntimeTaskView(task, transcriptLimit));

    return {
      generatedAt: Date.now(),
      activeCount: this.taskRegistry.getActiveCount(),
      activeTasks,
      recentTasks,
    };
  }

  getRuntimeTaskView(subagentId: string, options: SubagentRuntimeSnapshotOptions = {}): SubagentRuntimeTaskView | null {
    const transcriptLimit = normalizePositiveInteger(options.transcriptLimit, 8);
    const active = this.taskRegistry.getActiveTask(subagentId);
    if (active) {
      return this.buildRuntimeTaskView(active, transcriptLimit);
    }

    const recent = this.taskRegistry.getRecentTasks(Number.MAX_SAFE_INTEGER).find(task => task.subagentId === subagentId);
    if (!recent) {
      return null;
    }

    return this.buildRuntimeTaskView(recent, transcriptLimit);
  }

  private requireActiveHandle(subagentId: string): ActiveSubagentHandle {
    const handle = this.activeHandles.get(subagentId);
    if (!handle) {
      throw new Error(`Unknown automaton task "${subagentId}".`);
    }
    return handle;
  }

  private isCancellationRequested(handle: ActiveSubagentHandle): boolean {
    return handle.cancelReason !== undefined;
  }

  private flushPendingMessages(handle: ActiveSubagentHandle): void {
    if (!handle.agentLoop || handle.pendingMessages.length === 0) return;
    const pendingMessages = handle.pendingMessages.splice(0, handle.pendingMessages.length);
    for (const message of pendingMessages) {
      this.trackOutstandingTurn(handle, handle.agentLoop.followUp(message), message.id);
    }
  }

  /**
   * Records a fresh-ordinary turn dispatched onto the subagent's SubstrateAgent
   * so `finishHandle` can await it before the subagent is reported terminal.
   * Failures are recorded (never swallowed) but must not surface as an unhandled
   * rejection, so the tracked promise is settled here and the raw error is
   * routed to the audit trail.
   */
  private trackOutstandingTurn(
    handle: ActiveSubagentHandle,
    turn: Promise<unknown>,
    followUpMessageId: string,
  ): void {
    const settled = turn.then(
      () => undefined,
      (error: unknown) => {
        this.auditTrail?.append('subagent.followup_turn.failed', {
          subagentId: handle.subagentId,
          channelId: handle.channelId,
          followUpMessageId,
          error: toErrorMessage(error),
        });
      },
    );
    handle.outstandingTurns.push(settled);
  }

  private async drainOutstandingTurns(handle: ActiveSubagentHandle): Promise<void> {
    // Follow-up turns can themselves dispatch further follow-ups, so drain
    // until the set is stable rather than snapshotting once.
    while (handle.outstandingTurns.length > 0) {
      const inFlight = handle.outstandingTurns.splice(0, handle.outstandingTurns.length);
      await Promise.all(inFlight);
    }
  }

  private async finishHandle(
    handle: ActiveSubagentHandle,
    pendingResult: SubagentExecutionResult | Promise<SubagentExecutionResult>,
  ): Promise<void> {
    if (handle.settled) return;
    // 7ym.2: claim the handle synchronously — before the first await and before
    // any slot release — so this method is idempotent against the cancel-race.
    // A `cancel()` while `agentLoop` is null runs `finishHandle` here; the
    // still-queued `runHandle` microtask would otherwise pass its own
    // `if (handle.settled) return` guard (settled was set only after two awaits)
    // and re-enter `finishHandle`, double-releasing the role slot and letting a
    // role exceed its own maxConcurrent. Setting it now makes that microtask
    // short-circuit. No other path reads `settled` between here and completion.
    handle.settled = true;
    // Remove from the active set first so no further follow-up turns can be
    // enqueued via `message` once we begin draining.
    this.activeHandles.delete(handle.subagentId);
    // bead 7ym.2.2: release this task's slot in its role's concurrency ceiling.
    if (handle.resolvedRole) {
      const remaining = (this.roleActiveCounts.get(handle.resolvedRole.name) ?? 1) - 1;
      if (remaining > 0) {
        this.roleActiveCounts.set(handle.resolvedRole.name, remaining);
      } else {
        this.roleActiveCounts.delete(handle.resolvedRole.name);
      }
    }
    // Durable lifecycle persistence may be asynchronous. Claiming the handle
    // above must still happen before awaiting it, preserving the cancel-before-
    // start idempotency contract.
    const result = await pendingResult;
    // Drain any follow-up/steer turns still writing to the subagent session
    // before reporting terminality. Without this, `wait`/`execute`/`cancel`
    // resolve while a detached turn is mid-write, and a caller that disposes
    // the session store races an in-flight journal write (psfn-framework-k510).
    await this.drainOutstandingTurns(handle);
    let completionHandoff: SubagentResult['completionHandoff'] = { status: 'delivered' };
    let completionEmission: CompletionHandoffEmission | undefined;
    try {
      completionEmission = await this.emitCompletionHandoff(handle, result);
    } catch (handoffError) {
      completionHandoff = buildFailedCompletionHandoffDelivery(handoffError);
      log.error('Terminal subagent lifecycle handoff failed without changing the task result', {
        subagentId: handle.subagentId,
        lifecycleState: result.lifecycleState,
        error: completionHandoff.error,
      });
    }
    // Governed order: the deterministic Bus terminal handoff is recorded first,
    // then the durable run is terminalized exactly once. Registry-first would
    // let a Bus failure leave a completed run with no event at all.
    const automataLifecycle = await this.settleAutomataRun(
      handle,
      result,
      completionEmission?.handoff.handoffId,
    );
    const terminalResult: SubagentResult = {
      ...result,
      completionHandoff,
      automataLifecycle,
    };
    this.storeRecentResult(terminalResult);
    handle.resolveCompletion(cloneSubagentResult(terminalResult));
  }

  private async emitBlockedSpawnHandoff(
    request: SubagentExecutionRequest,
    subagentId: string,
    reason: string,
    error: string,
  ): Promise<void> {
    const sourceContext = this.resolveSourceContext(request);
    await this.emitHandoff({
      source: 'subagent',
      taskId: subagentId,
      taskLabel: request.name,
      subagentId,
      status: 'blocked',
      resultSummary: `Automata "${request.name}" did not start.`,
      outputRefs: [],
      validationPerformed: ['subagent_spawn_policy', reason],
      blocker: { reason, error },
      partialResult: false,
      recommendedNextAction: 'Revise the worker request, wait for active workers to clear, or choose a narrower task before notifying any partner.',
      origin: {
        ...(sourceContext ? this.originFromSourceContext(sourceContext) : {}),
        ...(sourceContext ? { sourceChannelId: sourceContext.channelId } : {}),
      },
      dedupeKey: buildCompletionHandoffDedupeKey([
        'subagent',
        subagentId,
        'blocked',
        reason,
        sourceContext?.requestId,
        sourceContext?.turnId,
      ]),
    }, sourceContext?.channelId);
  }

  private async emitCompletionHandoff(
    handle: ActiveSubagentHandle,
    result: SubagentExecutionResult,
  ): Promise<CompletionHandoffEmission> {
    const sourceContext = this.resolveSourceContext(handle.request);

    // mmo9.7.7: key the handoff off the honest terminal outcome + checkpoint. A
    // A cancelled or budget_limited run can still carry a partial deliverable,
    // but cancellation remains the honest lifecycle status instead of being
    // collapsed into the generic partial state.
    const checkpointContent = result.partial?.latestCheckpoint.content.trim() ?? '';
    const hasUsableCheckpoint = checkpointContent.length > 0;
    const isPartial = (result.outcome === 'cancelled' || result.outcome === 'budget_limited')
      && hasUsableCheckpoint;
    const status = result.outcome === 'completed'
      ? 'completed'
      : result.outcome === 'blocked'
        ? 'blocked'
        : result.outcome === 'cancelled'
          ? 'cancelled'
          : (isPartial ? 'partial' : 'failed');
    return await this.emitHandoff({
      source: 'subagent',
      taskId: handle.subagentId,
      taskLabel: result.name,
      subagentId: handle.subagentId,
      status,
      resultSummary: result.outcome === 'completed' || isPartial
        ? summarizeCompletionText(result.content)
        : `Automata "${result.name}" ended without a usable final output.`,
      outputRefs: [
        { kind: 'session', ref: handle.channelId, label: 'automata transcript' },
        { kind: 'automata_result', ref: result.subagentId, label: result.lifecycleState },
      ],
      validationPerformed: [
        'subagent_lifecycle_terminal',
        `state_reason:${result.stateReason}`,
        ...(result.turns > 0 ? [`turns:${result.turns}`] : []),
      ],
      ...(result.failureReason
        ? {
            blocker: {
              reason: result.stateReason,
              error: result.failureReason,
            },
          }
        : {}),
      partialResult: isPartial || status === 'partial',
      recommendedNextAction: result.lifecycleState === 'completed'
        ? 'Review the internal handoff and decide whether to continue, ask a follow-up, or write a companion-authored partner response.'
        : 'Decide whether to retry, narrow the worker task, or surface a companion-authored status after policy review.',
      origin: {
        ...(sourceContext ? this.originFromSourceContext(sourceContext) : {}),
        ...(sourceContext ? { sourceChannelId: sourceContext.channelId } : {}),
      },
      ingestedIntakeEnvelopes: handle.ingestedIntakeEnvelopes,
      dedupeKey: buildCompletionHandoffDedupeKey([
        'subagent',
        handle.subagentId,
        result.lifecycleState,
        result.stateReason,
        sourceContext?.requestId,
        sourceContext?.turnId,
      ]),
    }, sourceContext?.channelId);
  }

  private async emitLifecycleProgressHandoff(
    handle: ActiveSubagentHandle,
    status: 'started' | 'progress',
    completedTurns: number,
  ): Promise<void> {
    const sourceContext = this.resolveSourceContext(handle.request);
    await this.emitHandoff({
      source: 'subagent',
      taskId: handle.subagentId,
      taskLabel: handle.request.name,
      subagentId: handle.subagentId,
      status,
      resultSummary: status === 'started'
        ? `Automata "${handle.request.name}" started.`
        : `Automata "${handle.request.name}" completed ${completedTurns} of ${handle.maxTurns} bounded turns.`,
      outputRefs: [],
      validationPerformed: [
        'subagent_lifecycle_nonterminal',
        ...(status === 'progress' ? [`completed_turns:${completedTurns}`] : []),
      ],
      partialResult: status === 'progress',
      recommendedNextAction: 'Keep the task visible without interrupting the foreground conversation.',
      origin: {
        ...(sourceContext ? this.originFromSourceContext(sourceContext) : {}),
        ...(sourceContext ? { sourceChannelId: sourceContext.channelId } : {}),
      },
      dedupeKey: buildCompletionHandoffDedupeKey([
        'subagent',
        handle.subagentId,
        status,
        String(completedTurns),
        sourceContext?.requestId,
        sourceContext?.turnId,
      ]),
    }, sourceContext?.channelId, false);
  }

  private async emitHandoff(
    handoff: CompletionHandoffInput,
    targetChannelId?: string,
    bufferNotice = true,
  ): Promise<CompletionHandoffEmission> {
    const completionIntake = this.deps.completionIntakeProvider?.();
    try {
      return await emitCompletionHandoff({
        eventBus: this.deps.eventBus,
        handoff,
        ...(targetChannelId ? { targetChannelId } : {}),
        ...(bufferNotice && this.deps.completionNotices
          ? { notices: this.deps.completionNotices }
          : {}),
        ...(bufferNotice && this.deps.completionNoticeDelivery
          ? { noticeDelivery: this.deps.completionNoticeDelivery }
          : {}),
        ...(completionIntake
          ? {
              intakeScreening: completionIntake.screening,
              intakeSinkGate: completionIntake.sinkGate,
            }
          : {}),
      });
    } catch (error) {
      this.auditTrail?.append('subagent.completion_handoff.failed', {
        subagentId: handoff.subagentId,
        targetChannelId,
        error: safeEmitCompletionHandoffError(error),
      });
      throw error;
    }
  }

  /**
   * Durable run adapter for one bounded subagent run. The task registry already
   * owns registration and the queued -> running transition, so `begin` binds the
   * authoritative record and `terminalize` is the only registry terminal write.
   */
  private createSubagentRunPort(
    subagentId: string,
    lineage: AutomataWorkerLineage,
  ): AutomataWorkerRunPort {
    return {
      begin: async () => {
        const registry = this.deps.automataRunRegistry;
        const run = registry?.getRun(subagentId) ?? null;
        if (registry && !run) {
          throw new Error(`Automata subagent run "${subagentId}" is not registered.`);
        }
        if (run && (run.automatonClass !== lineage.automatonClass || run.taskId !== lineage.taskId)) {
          throw new Error(`Automata subagent run "${subagentId}" conflicts with its worker lineage.`);
        }
        return {
          companionId: this.deps.automataBusWorkerAccess?.identity.companionId
            ?? registry?.getCompanionId()
            ?? '',
          lineage,
          attempt: run?.workerGeneration ?? 1,
          execute: run === null || run.status === 'queued' || run.status === 'running',
        };
      },
      terminalize: async request => {
        const previous = this.taskRegistry.getActiveTask(subagentId);
        const record = await this.terminalizeTask(subagentId, request);
        this.auditTrail?.append('subagent.lifecycle.transition', {
          subagentId,
          from: previous?.lifecycleState ?? 'running',
          to: record.lifecycleState,
          reason: record.stateReason,
          outcome: request.outcome,
          ...(request.failureReason ? { failureReason: request.failureReason } : {}),
          workerLane: record.workerLane,
          channelId: record.channelId,
        });
      },
    };
  }

  private async terminalizeTask(
    subagentId: string,
    request: AutomataWorkerTerminalRequest,
  ): Promise<SubagentTaskRecord> {
    if (request.lifecycleState === 'completed') {
      return await this.taskRegistry.markCompleted(subagentId, request.stateReason, request.atMs);
    }
    if (request.lifecycleState === 'cancelled') {
      return await this.taskRegistry.markCancelled(
        subagentId,
        request.stateReason,
        request.atMs,
        request.failureReason,
      );
    }
    return await this.taskRegistry.markFailed(
      subagentId,
      request.stateReason,
      request.failureReason ?? request.stateReason,
      request.atMs,
      request.outcome === 'budget_limited' ? 'budget_limited' : 'blocked',
    );
  }

  private buildAutomataOutcome(
    handle: ActiveSubagentHandle,
    result: SubagentExecutionResult,
    parentHandoffRef?: string,
  ): AutomataWorkerOutcome {
    const hasPartialOutput = result.partial?.latestCheckpoint.content.trim().length ? true : false;
    const resultKind = result.outcome === 'completed'
      ? 'final'
      : hasPartialOutput
        ? 'partial'
        : 'none';
    const outputRefs: AutomataArtifactRef[] = resultKind === 'none' || !handle.latestOutputRef
      ? []
      : [{ kind: 'session_output', ref: handle.latestOutputRef, custody: 'pending' }];
    return {
      lifecycleState: result.lifecycleState,
      outcome: result.outcome,
      stateReason: result.stateReason,
      ...(result.failureReason ? { failureReason: result.failureReason } : {}),
      resultKind,
      usage: {
        model: result.model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs: result.durationMs,
        turns: result.turns,
      },
      outputRefs,
      ...(parentHandoffRef ? { parentHandoffRef } : {}),
      atMs: handle.startTime + result.durationMs,
    };
  }

  /**
   * Terminalize one bounded subagent run through the governed Bus lifecycle and
   * link the resulting durable references onto the task record.
   */
  private async settleAutomataRun(
    handle: ActiveSubagentHandle,
    result: SubagentExecutionResult,
    parentHandoffRef?: string,
  ): Promise<AutomataTerminalLifecycleDelivery> {
    const outcome = this.buildAutomataOutcome(handle, result, parentHandoffRef);
    const settlement = await handle.automataRun.settle(outcome);
    const delivery = settlement.handoff;
    if (delivery.status !== 'recorded') {
      if (delivery.status === 'failed') {
        this.auditTrail?.append('subagent.automata_lifecycle.failed', {
          subagentId: handle.subagentId,
          outcome: result.outcome,
          idempotencyKey: delivery.idempotencyKey,
          error: delivery.error,
        });
        log.error('Durable Automata terminal handoff failed without changing the task result', {
          subagentId: handle.subagentId,
          lifecycleState: result.lifecycleState,
          error: delivery.error,
        });
      }
      return delivery;
    }
    const artifactRefs = dedupeArtifactRefs([
      ...(outcome.outputRefs ?? []),
      ...delivery.artifactRefs,
      { kind: 'automata_bus_handoff', ref: delivery.handoffRef, custody: 'durable' },
      ...delivery.findingRefs.map(ref => ({
        kind: 'automata_bus_finding',
        ref,
        custody: 'durable' as const,
      })),
      ...delivery.evidenceRefs.map(ref => ({
        kind: 'automata_bus_evidence',
        ref,
        custody: 'durable' as const,
      })),
      ...(parentHandoffRef
        ? [{ kind: 'parent_completion_handoff', ref: parentHandoffRef, custody: 'durable' as const }]
        : []),
    ]);
    await this.taskRegistry.linkReferences(handle.subagentId, artifactRefs);
    return { ...delivery, artifactRefs: artifactRefs.map(reference => ({ ...reference })) };
  }

  private resolveSourceContext(request: SubagentExecutionRequest): SubagentExecutionSourceContext | null {
    if (request.sourceContext?.channelId.trim()) {
      return request.sourceContext;
    }
    if (request.message?.channelId.trim()) {
      return {
        channelId: request.message.channelId,
        ...(request.message.routing?.wyoming?.sessionId
          ? { logicalSessionId: request.message.routing.wyoming.sessionId }
          : {}),
        requestId: request.message.id,
        ...(request.message.routing?.wyoming?.turnId ? { turnId: request.message.routing.wyoming.turnId } : {}),
      };
    }
    return null;
  }

  private resolveAutomataLineage(
    request: SubagentExecutionRequest,
    subagentId: string,
    executionChannelId: string,
  ): AutomataWorkerLineage {
    const correlation = request.workSpec.correlation;
    const taskId = normalizeOptionalText(request.sourceContext?.originatingTaskId)
      ?? normalizeOptionalText(correlation?.workloadId)
      ?? subagentId;
    const parentRunId = normalizeOptionalText(request.sourceContext?.parentRunId)
      ?? normalizeOptionalText(correlation?.chargeRunId);
    const sourceRunId = normalizeOptionalText(request.sourceContext?.sourceRunId)
      ?? normalizeOptionalText(correlation?.chargeRootRunId);
    const sessionIds = [...new Set([
      executionChannelId,
      ...(request.sourceContext?.logicalSessionId
        ? [request.sourceContext.logicalSessionId]
        : []),
    ])];
    return {
      automatonClass: resolveSubagentAutomatonClass(request.sourceContext),
      runId: subagentId,
      taskId,
      workerId: subagentId,
      ...(parentRunId ? { parentRunId } : {}),
      ...(sourceRunId ? { sourceRunId } : {}),
      sessionIds,
    };
  }

  private resolveLatestOutputRef(channelId: string, content: string): string | undefined {
    const entry = this.deps.sessionStore.getRecent(channelId, 1).at(-1);
    if (!entry || entry.role !== 'assistant' || entry.content !== content) return undefined;
    return `${channelId}#message:${entry.id}`;
  }

  private originFromSourceContext(sourceContext: SubagentExecutionSourceContext): CompletionHandoffInput['origin'] {
    return {
      ...(sourceContext.originatingTaskId ? { originatingTaskId: sourceContext.originatingTaskId } : {}),
      ...(sourceContext.originatingBeadId ? { originatingBeadId: sourceContext.originatingBeadId } : {}),
      ...(sourceContext.logicalSessionId ? { logicalSessionId: sourceContext.logicalSessionId } : {}),
      ...(sourceContext.requestId ? { requestId: sourceContext.requestId, sourceMessageId: sourceContext.requestId } : {}),
      ...(sourceContext.turnId ? { turnId: sourceContext.turnId } : {}),
    };
  }

  private storeRecentResult(result: SubagentResult): void {
    this.recentResults.set(result.subagentId, cloneSubagentResult(result));
    const existingIndex = this.recentResultIds.indexOf(result.subagentId);
    if (existingIndex >= 0) {
      this.recentResultIds.splice(existingIndex, 1);
    }
    this.recentResultIds.unshift(result.subagentId);
    while (this.recentResultIds.length > DEFAULT_RECENT_RESULT_LIMIT) {
      const evicted = this.recentResultIds.pop();
      if (evicted) {
        this.recentResults.delete(evicted);
      }
    }
  }

  private async finalizeCompleted(
    handle: ActiveSubagentHandle,
    totalInput: number,
    totalOutput: number,
    lastModel: string,
    lastContent: string,
    turns: number,
  ): Promise<SubagentExecutionResult> {
    const result: SubagentExecutionResult = {
      subagentId: handle.subagentId,
      name: handle.request.name,
      content: lastContent,
      model: lastModel,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      durationMs: Date.now() - handle.startTime,
      turns,
      workerLane: SUBAGENT_WORKER_LANE,
      lifecycleState: 'completed',
      outcome: 'completed',
      stateReason: 'completed',
      capabilities: [...handle.capabilities],
      requiredCapabilities: [...handle.requiredCapabilities],
    };
    this.auditTrail?.append('subagent.execute.end', {
      subagentId: handle.subagentId,
      status: 'completed',
      durationMs: result.durationMs,
      turns: result.turns,
      channelId: handle.channelId,
    });
    return result;
  }

  private async finalizeCancelled(
    handle: ActiveSubagentHandle,
    totalInput: number,
    totalOutput: number,
    lastModel: string,
    lastContent: string,
    turns: number,
  ): Promise<SubagentExecutionResult> {
    const result: SubagentExecutionResult = {
      subagentId: handle.subagentId,
      name: handle.request.name,
      content: lastContent,
      model: lastModel,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      durationMs: Date.now() - handle.startTime,
      turns,
      workerLane: SUBAGENT_WORKER_LANE,
      lifecycleState: 'cancelled',
      outcome: 'cancelled',
      stateReason: 'cancel_requested',
      ...(handle.cancelReason ? { failureReason: handle.cancelReason } : {}),
      partial: this.buildPartialResult(handle, totalOutput, lastModel, lastContent, turns),
      capabilities: [...handle.capabilities],
      requiredCapabilities: [...handle.requiredCapabilities],
    };
    this.auditTrail?.append('subagent.execute.end', {
      subagentId: handle.subagentId,
      status: 'cancelled',
      durationMs: result.durationMs,
      turns: result.turns,
      ...(handle.cancelReason ? { error: handle.cancelReason } : {}),
      channelId: handle.channelId,
    });
    return result;
  }

  private async finalizeFailed(
    handle: ActiveSubagentHandle,
    failureReason: string,
  ): Promise<SubagentExecutionResult> {
    const result: SubagentExecutionResult = {
      subagentId: handle.subagentId,
      name: handle.request.name,
      content: '',
      model: '',
      inputTokens: 0,
      outputTokens: 0,
      durationMs: Date.now() - handle.startTime,
      turns: 0,
      workerLane: SUBAGENT_WORKER_LANE,
      lifecycleState: 'failed',
      outcome: 'blocked',
      stateReason: 'execution_failed',
      failureReason,
      partial: this.buildPartialResult(handle, 0, '', '', 0),
      capabilities: [...handle.capabilities],
      requiredCapabilities: [...handle.requiredCapabilities],
    };
    this.auditTrail?.append('subagent.execute.end', {
      subagentId: handle.subagentId,
      status: 'failed',
      durationMs: result.durationMs,
      error: failureReason,
      channelId: handle.channelId,
    });
    return result;
  }

  private async finalizeBudgetLimited(
    handle: ActiveSubagentHandle,
    totalInput: number,
    totalOutput: number,
    lastModel: string,
    lastContent: string,
    turns: number,
    budget: SubagentBudgetExhaustion,
  ): Promise<SubagentExecutionResult> {
    const failureReason = budget.reason === 'deadline'
      ? 'work spec deadline budget exhausted before completion'
      : 'work spec output-token budget exhausted before completion';
    // The registry lifecycle machine has no budget terminal; the governed
    // terminalization records the coarse non-completed terminal (failed) while
    // the result reports the honest `budget_limited` outcome so it never
    // masquerades as completed.
    const result: SubagentExecutionResult = {
      subagentId: handle.subagentId,
      name: handle.request.name,
      content: lastContent,
      model: lastModel,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      durationMs: Date.now() - handle.startTime,
      turns,
      workerLane: SUBAGENT_WORKER_LANE,
      lifecycleState: 'failed',
      outcome: 'budget_limited',
      stateReason: 'budget_exhausted',
      failureReason,
      partial: this.buildPartialResult(handle, totalOutput, lastModel, lastContent, turns),
      capabilities: [...handle.capabilities],
      requiredCapabilities: [...handle.requiredCapabilities],
    };
    this.auditTrail?.append('subagent.execute.end', {
      subagentId: handle.subagentId,
      status: 'budget_limited',
      durationMs: result.durationMs,
      turns: result.turns,
      budgetReason: budget.reason,
      channelId: handle.channelId,
    });
    return result;
  }

  /**
   * mmo9.7.7: has this run crossed a declared work-spec budget ceiling? Only
   * consults ceilings the spec actually declared; returns null when no budget is
   * exhausted (the run may still complete or be cancelled). No admission logic —
   * this reads the spec's advisory ceilings, it does not gate model calls.
   */
  private evaluateBudgetExhaustion(
    handle: ActiveSubagentHandle,
    totalOutput: number,
    _turns: number,
  ): SubagentBudgetExhaustion | null {
    const { workSpec } = handle.request;
    // bead 7ym.2.2: the effective deadline is the tighter of the work-spec
    // deadline and the resolved role's timeout (a role only narrows).
    const effectiveDeadlineMs = resolveEffectiveDeadlineMs(workSpec.deadlineMs, handle.roleTimeoutMs);
    if (effectiveDeadlineMs !== undefined && Date.now() - handle.startTime >= effectiveDeadlineMs) {
      return { reason: 'deadline' };
    }
    if (workSpec.maxOutputTokens !== undefined && totalOutput >= workSpec.maxOutputTokens) {
      return { reason: 'output_tokens' };
    }
    return null;
  }

  private buildPartialResult(
    handle: ActiveSubagentHandle,
    totalOutput: number,
    lastModel: string,
    lastContent: string,
    turns: number,
  ): SubagentPartialResult {
    return {
      remainingBudget: this.buildRemainingBudget(handle, totalOutput, turns),
      latestCheckpoint: {
        content: lastContent,
        turnsCompleted: turns,
        model: lastModel,
        capturedAt: Date.now(),
      },
    };
  }

  private buildRemainingBudget(
    handle: ActiveSubagentHandle,
    totalOutput: number,
    turns: number,
  ): SubagentRemainingBudget {
    const { workSpec } = handle.request;
    const remaining: SubagentRemainingBudget = {
      remainingTurns: Math.max(0, handle.maxTurns - turns),
    };
    if (workSpec.maxOutputTokens !== undefined) {
      remaining.remainingOutputTokens = Math.max(0, workSpec.maxOutputTokens - totalOutput);
    }
    const effectiveDeadlineMs = resolveEffectiveDeadlineMs(workSpec.deadlineMs, handle.roleTimeoutMs);
    if (effectiveDeadlineMs !== undefined) {
      remaining.remainingDeadlineMs = effectiveDeadlineMs - (Date.now() - handle.startTime);
    }
    return remaining;
  }

  private buildControlMessage(channelId: string, content: string): SubstrateMessage {
    return {
      id: `subagent-control-${randomUUID()}`,
      channelId,
      channelType: resolveMessageChannelType(channelId),
      authorId: SUBAGENT_CONTROL_AUTHOR_ID,
      authorName: SUBAGENT_CONTROL_AUTHOR_NAME,
      content,
      timestamp: new Date(),
      routing: {
        workerExecution: createWorkerExecutionPolicy(SUBAGENT_WORKER_LANE),
      },
    };
  }

  private buildBaseMessage(
    subagentId: string,
    executionChannelId: string,
    request: SubagentExecutionRequest,
  ): SubstrateMessage {
    const workerExecution = createWorkerExecutionPolicy(SUBAGENT_WORKER_LANE);
    if (request.message) {
      return {
        ...request.message,
        content: request.task,
        routing: {
          ...(request.message.routing ?? {}),
          workerExecution,
        },
      };
    }
    return {
      id: subagentId,
      channelId: executionChannelId,
      channelType: resolveMessageChannelType(executionChannelId),
      authorId: SUBAGENT_TASK_AUTHOR_ID,
      authorName: SUBAGENT_TASK_AUTHOR_NAME,
      content: request.task,
      timestamp: new Date(),
      routing: {
        workerExecution,
      },
    };
  }

  private resolveInjectedTools(handle: ActiveSubagentHandle): AgentTool<any>[] {
    const catalog = this.deps.toolCatalogProvider?.();

    // bead 7ym.2.2: a role's allow-list can only NARROW the tier's toolset —
    // it never adds a tool the tier does not already grant (the intersection is
    // taken against the already tier/blocklist-filtered catalog below).
    const roleAllowedTools = handle.resolvedRole?.definition.allowedTools;
    const roleAllowSet = roleAllowedTools ? new Set(roleAllowedTools) : null;

    const availableByName = new Map<string, AgentTool<any>>();
    for (const tool of catalog ? [...catalog.core, ...catalog.extended] : []) {
      if (BLOCKED_SUBAGENT_TOOL_NAMES.has(tool.name)) continue;
      if (roleAllowSet && !roleAllowSet.has(tool.name)) continue;
      if (!availableByName.has(tool.name)) {
        availableByName.set(
          tool.name,
          // c7d: the canonical memory surface only reaches a subagent loop
          // behind the write-governance wrapper. p0le: the remaining
          // core-authoritative multiplexed surfaces only reach it behind the
          // read-only governance wrapper.
          tool.name === 'memory'
            ? this.governMemoryTool(tool, handle)
            : this.governCoreAuthoritativeTool(tool, handle),
        );
      }
    }

    const automataBusTool = handle.automataRun.tool;
    if (automataBusTool) availableByName.set('automata_bus', automataBusTool);

    return [...availableByName.values()];
  }

  private governCoreAuthoritativeTool(
    tool: AgentTool<any>,
    handle: ActiveSubagentHandle,
  ): AgentTool<any> {
    const policy = GOVERNED_SUBAGENT_TOOL_POLICIES.get(tool.name);
    if (!policy) return tool;
    return createGovernedSubagentTool(tool, policy, {
      subagentId: handle.subagentId,
      subagentName: handle.request.name,
      auditTrail: this.auditTrail,
    });
  }

  private governMemoryTool(tool: AgentTool<any>, handle: ActiveSubagentHandle): AgentTool<any> {
    return createGovernedSubagentMemoryTool(tool, {
      subagentId: handle.subagentId,
      subagentName: handle.request.name,
      channelId: handle.channelId,
      task: handle.request.task,
      policy: handle.memoryWritePolicy,
      resolveLineage: () => this.buildSubagentLineage(handle),
      foldReview: this.deps.foldReviewController ?? null,
      auditTrail: this.auditTrail,
    });
  }

  /**
   * c7d: staged subagent candidates ride the shard fold-review queue, so they
   * carry a full lineage envelope keyed by the subagent id (charter 6.13
   * provenance rules apply to the derived claim regardless of worker kind).
   */
  private buildSubagentLineage(handle: ActiveSubagentHandle): ShardResultLineageEnvelope {
    const sourceContext = handle.request.sourceContext;
    return buildShardLineageEnvelope({
      kind: 'spawn',
      coreCompanionId: resolveCoreCompanionIdFromConfig(this.deps.config),
      shardId: handle.subagentId,
      shardChannelId: handle.channelId,
      sourceMessage: handle.baseMessage,
      ingestedIntakeEnvelopes: handle.ingestedIntakeEnvelopes,
      ...(sourceContext
        ? {
            sourceContext: {
              channelId: sourceContext.channelId,
              ...(sourceContext.logicalSessionId ? { logicalSessionId: sourceContext.logicalSessionId } : {}),
              ...(sourceContext.requestId ? { requestId: sourceContext.requestId } : {}),
              ...(sourceContext.turnId ? { turnId: sourceContext.turnId } : {}),
            },
          }
        : {}),
    });
  }

  private resolveCapabilityTier(): CapabilityTier {
    return normalizeCapabilityTier(this.deps.config.capabilityTier);
  }

  private resolveCapabilityGrant(capabilities: readonly string[]): DerivedSubagentCapabilityGrant {
    return deriveSubagentCapabilityGrant(
      this.snapshotParentCapabilityGrant(),
      capabilities,
    );
  }

  private snapshotParentCapabilityGrant(): CapabilityGrantSnapshot {
    if (this.deps.snapshotParentCapabilityGrant) {
      return this.deps.snapshotParentCapabilityGrant();
    }
    const tier = this.resolveCapabilityTier();
    if (tier === 'custom') {
      throw new Error(
        'Automata capability derivation for a custom parent requires an authoritative '
        + 'snapshotParentCapabilityGrant provider.',
      );
    }
    const grantedTokens = Object.freeze(resolveTierCapabilityTokens(tier));
    return Object.freeze({
      tier,
      customTokens: Object.freeze([]),
      grantedTokens,
    });
  }

  private resolveAdvertisedCapabilities(tokens: readonly string[] | undefined): string[] {
    return normalizeCapabilityTokens(tokens, DEFAULT_SUBAGENT_CAPABILITIES);
  }

  /**
   * bead 7ym.2.2: clamp the requested bounded-loop turns down to the role's
   * ceiling. A role can only narrow — never raise the requested/tier turn cap.
   */
  private resolveEffectiveMaxTurns(
    requested: number | undefined,
    role: ResolvedSubagentRole | null,
  ): number {
    const base = normalizeSubagentMaxTurns(requested);
    const roleMax = role?.definition.maxTurns;
    return roleMax !== undefined ? Math.min(base, roleMax) : base;
  }

  /**
   * bead 7ym.2.2: intersect the advertised capability tokens with the role's
   * capability allow-list. A role can only drop tokens, so the effective set is
   * a subset of what was advertised (which the grant derivation then clamps to
   * the parent tier). Absent role allow-list ⇒ no role-level narrowing.
   */
  private narrowCapabilitiesByRole(
    advertised: string[],
    role: ResolvedSubagentRole | null,
  ): string[] {
    const roleCapabilities = role?.definition.capabilities;
    if (!roleCapabilities) return advertised;
    const allowed = new Set(roleCapabilities);
    return advertised.filter(token => allowed.has(token));
  }

  private resolveRequiredCapabilities(tokens: readonly string[] | undefined): string[] {
    return normalizeCapabilityTokens(tokens);
  }

  private resolveWyomingSubagentName(routing?: WyomingRoutingMetadata): string {
    const satelliteId = routing?.satelliteId?.trim();
    if (satelliteId) return `wyoming:${satelliteId}`;
    const siteId = routing?.siteId?.trim();
    if (siteId) return `wyoming:${siteId}`;
    return 'wyoming';
  }

  private resolveWyomingRouteCapabilities(routing?: WyomingRoutingMetadata): string[] {
    const capabilityTokens = ['wyoming'];
    const siteId = routing?.siteId?.trim();
    if (siteId) {
      capabilityTokens.push(`wyoming:${siteId}`);
    }
    const satelliteId = routing?.satelliteId?.trim();
    if (siteId && satelliteId) {
      capabilityTokens.push(`wyoming:${siteId}:${satelliteId}`);
    }
    return capabilityTokens;
  }

  private async transitionTask(
    subagentId: string,
    nextState: 'running',
    reason: string,
    startedAt: number,
  ): Promise<void> {
    const task = await this.taskRegistry.markRunning(subagentId, reason, startedAt);
    this.auditTrail?.append('subagent.lifecycle.transition', {
      subagentId,
      from: 'queued',
      to: nextState,
      reason,
      workerLane: task.workerLane,
      channelId: task.channelId,
    });
  }

  private buildRuntimeTaskView(
    task: SubagentTaskRecord,
    transcriptLimit: number,
  ): SubagentRuntimeTaskView {
    const transcript = this.deps.sessionStore.getRecent(task.channelId, transcriptLimit);
    const transcriptMessageCount = this.deps.sessionStore.count(task.channelId);
    const transcriptTruncated = transcriptMessageCount > transcriptLimit;
    const latestAssistantEntry = [...transcript].reverse().find(entry => entry.role === 'assistant' && entry.content.trim().length > 0);
    const artifacts: SubagentRuntimeArtifactView[] = latestAssistantEntry
      ? [{
        kind: 'final_output',
        content: latestAssistantEntry.content,
        timestamp: latestAssistantEntry.timestamp,
        ...(typeof latestAssistantEntry.id === 'number' ? { sourceMessageId: latestAssistantEntry.id } : {}),
      }]
      : [];

    const lastEntry = transcript.at(-1);
    const lastActivityAt = lastEntry?.timestamp
      ?? task.finishedAt
      ?? task.startedAt
      ?? task.createdAt;
    const resume: SubagentRuntimeResumeView = {
      channelId: task.channelId,
      lifecycleState: task.lifecycleState,
      resumable: task.lifecycleState === 'queued' || task.lifecycleState === 'running',
      transcriptAvailable: transcriptMessageCount > 0,
      transcriptMessageCount,
      transcriptTruncated,
    };
    if (Number.isFinite(lastActivityAt)) {
      resume.lastActivityAt = lastActivityAt;
    }
    if (lastEntry) {
      resume.lastMessageId = lastEntry.id;
    }

    return {
      task,
      transcript,
      transcriptMessageCount,
      transcriptTruncated,
      artifacts,
      resume,
    };
  }
}

/**
 * bead 7ym.2.2: the effective wall-clock deadline is the tighter of the
 * work-spec deadline and the role timeout. Either may be absent; when both are
 * present the role can only narrow (min wins).
 */
function resolveEffectiveDeadlineMs(
  workSpecDeadlineMs: number | undefined,
  roleTimeoutMs: number | undefined,
): number | undefined {
  if (workSpecDeadlineMs === undefined) return roleTimeoutMs;
  if (roleTimeoutMs === undefined) return workSpecDeadlineMs;
  return Math.min(workSpecDeadlineMs, roleTimeoutMs);
}

function normalizeExecutionChannelId(channelId: string | undefined): string | null {
  if (typeof channelId !== 'string') return null;
  const normalized = channelId.trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeCapabilityTokens(
  tokens: readonly string[] | undefined,
  fallback: readonly string[] = [],
): string[] {
  const normalized = new Set<string>();
  for (const token of tokens ?? fallback) {
    const value = token.trim();
    if (value.length > 0) {
      normalized.add(value);
    }
  }
  return [...normalized];
}

function normalizePositiveInteger(value: unknown, fallback: number): number {
  const normalized = typeof value === 'number' && Number.isFinite(value)
    ? Math.trunc(value)
    : fallback;
  return Math.max(1, normalized);
}

function normalizeOptionalText(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeRequiredText(value: string, field: string): string {
  const normalized = normalizeOptionalText(value);
  if (!normalized) {
    throw new Error(`${field} is required.`);
  }
  return normalized;
}

function dedupeArtifactRefs(references: readonly AutomataArtifactRef[]): AutomataArtifactRef[] {
  const byReference = new Map<string, AutomataArtifactRef>();
  for (const reference of references) {
    const kind = normalizeRequiredText(reference.kind, 'artifact kind');
    const ref = normalizeRequiredText(reference.ref, 'artifact ref');
    byReference.set(`${kind}\0${ref}`, { kind, ref, custody: reference.custody });
  }
  return [...byReference.values()];
}

function cloneSubagentResult(result: SubagentResult): SubagentResult {
  return {
    ...result,
    completionHandoff: { ...result.completionHandoff },
    ...(result.automataLifecycle?.status === 'recorded'
      ? {
          automataLifecycle: {
            ...result.automataLifecycle,
            findingRefs: [...result.automataLifecycle.findingRefs],
            evidenceRefs: [...result.automataLifecycle.evidenceRefs],
            artifactRefs: result.automataLifecycle.artifactRefs.map(reference => ({ ...reference })),
          },
        }
      : result.automataLifecycle
        ? { automataLifecycle: { ...result.automataLifecycle } }
        : {}),
    ...(result.partial
      ? {
          partial: {
            remainingBudget: { ...result.partial.remainingBudget },
            latestCheckpoint: { ...result.partial.latestCheckpoint },
          },
        }
      : {}),
    capabilities: [...result.capabilities],
    requiredCapabilities: [...result.requiredCapabilities],
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
