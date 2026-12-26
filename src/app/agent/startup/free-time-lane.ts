// ── Free-time lanes (E8.1) ──
// Self-directed time, extracted from agent/main.ts (charter 12.1 god-file
// split, emh3p.1). Two entry lanes (quiet-hours inside the rest window; idle
// after a long partner gap) share one bounded, budget-capped, multi-turn
// agent-loop block on an INTERNAL channel. The ordinary default prompt stack
// supplies identity and policy; her normal tools apply, including governed
// peer outreach, while the block transcript stays private. Deterministic gates run before any spend; the block runs
// inside a 'background' charge context and ends gracefully when the per-block
// turn/charge budget is exhausted. After a block WITH activity, a "while you
// were away" note is placed on the partner session via the shared summarizer;
// empty "loafed" blocks surface nothing.

import { renderPendingConcernCandidatesSection, type PendingConcernCandidate } from '../../../core/intention/concern-candidate-prompt.js';
import { randomUUID } from 'node:crypto';

import type { SubstrateAgent } from '../../../core/agent/substrate-agent.js';
import type { LLMProviderPort } from '../../../core/agent/contracts.js';
import type { ContactStorePort } from '../../../core/contacts/contact-store-port.js';
import type { Contact } from '../../../core/contacts/types.js';
import type { DisclosureLineage } from '../../../core/cogsec/disclosure/contracts.js';
import { deriveConversationScopeEnvelope } from '../../../core/session/conversation-scope.js';
import type { SessionManager } from '../../../core/session/manager.js';
import type { SessionEntry } from '../../../core/session/types.js';
import { summarizeRecentSessionEntries } from '../../../core/session/manager/compaction-service.js';
import {
  freeTimeWorkspaceChannelId,
  registerFreeTimeTasks,
  type FreeTimeBlockResult,
  type FreeTimeRuntimeOptions,
} from '../../../core/scheduler/free-time.js';
import {
  FreeTimeWorkspaceResolver,
  type FreeTimeProjectRecord,
  type FreeTimeWorkspaceContext,
  type FreeTimeWorkspace,
} from '../../../core/scheduler/free-time-workspace-resolver.js';
import {
  FreeTimeChooser,
  createFreeTimeRoomChannelResolver,
  type FreeTimeProjectSummary,
} from '../../../core/scheduler/free-time-chooser.js';
import {
  DurableRestWindowPolicy,
  type RestSilenceStorePort,
} from '../../../core/scheduler/rest-window-policy.js';
import type { PromptRegistryStatePort } from '../../../core/identity/prompt-state-port.js';
import type {
  PersonalProjectsPort,
  PersonalProjectWorkContext,
} from '../../../shared/contracts/personal-projects-port.js';
import type { EventBus } from '../../../shared/event-bus.js';
import { createComponentLogger } from '../../../shared/logger.js';
import type { ChargePolicyConfig } from '../../../shared/contracts/charge-policy.js';
import { getRunChargeSnapshot, runWithChargeContext } from '../../../shared/telemetry/run-charge.js';
import { getRequestContext } from '../../../primitives/llm/request-context.js';
import { getVisibilityDisclosureCeiling } from '../../../system/trust/policy.js';
import type { SchedulerRuntimeConfig as SchedulerConfig } from '../../../system/config/scheduler-config.js';
import {
  runGovernedAutomataClass,
  type AutomataClassLifecycleRuntime,
} from '../../../faculties/automata/bus/class-lifecycle.js';
import type { PostTurnActionRuntime } from '../../../core/agent/post-turn-action-runtime.js';
import { withLaneReasoningEffort } from '../../../core/agent/reasoning-effort/provider.js';
import type { ProductionAutomataClassId } from '../../../faculties/automata/registry-contract.js';

export interface FreeTimeLaneDeps {
  scheduler: FreeTimeRuntimeOptions['scheduler'];
  sessionManager: FreeTimeRuntimeOptions['sessionManager'] & Pick<SessionManager, 'resolveSessionOfSourceChannel'>;
  config: FreeTimeRuntimeOptions['config'];
  restWindow: FreeTimeRuntimeOptions['restWindow'];
  /** Fleet poll-phase stagger; absent for a single-companion deployment. */
  fleetStagger?: FreeTimeRuntimeOptions['fleetStagger'];
  chooserSettings: SchedulerConfig['socialAutonomy']['freeTimeChooser'];
  eventBus: EventBus;
  agentLoop: SubstrateAgent;
  llmProvider: LLMProviderPort;
  promptRegistry: PromptRegistryStatePort | null;
  companionName: string;
  companionId: string | undefined;
  chargePolicy: ChargePolicyConfig | undefined;
  personalProjects: PersonalProjectsPort;
  contactStore: Pick<ContactStorePort, 'getById'>;
  /** Governed Automata Bus lifecycle. Absent where no durable Automata runtime is composed. */
  automataLifecycle?: AutomataClassLifecycleRuntime;
  /** Concern candidates still waiting for her decision, shown in free time (vcq8v.5). */
  listPendingConcernCandidates: () => Promise<readonly PendingConcernCandidate[]>;
  /** Companion-private durable rest silence (89muv); survives restart. */
  restSilenceStore: RestSilenceStorePort;
  /** Optional durable post-turn queue for retrying preempted free-time blocks. */
  postTurnActions?: Pick<PostTurnActionRuntime, 'enqueue' | 'registerHandler'>;
}

const FREE_TIME_CLASS: ProductionAutomataClassId = 'scheduler.free_time';
const FREE_TIME_WORKER_ID = 'free-time-lane';
const FREE_TIME_TASK_LABEL = 'Free-time block';
const FREE_TIME_TASK_SUMMARY =
  'Run one bounded self-directed free-time block on the internal channel.';
const FREE_TIME_BRIEFING_QUERY = 'free time self-directed work block';

const log = createComponentLogger('FreeTimeLane');

function sessionEntryLineageKey(entry: Pick<SessionEntry, 'channelId' | 'id'>): string {
  return `${entry.channelId}:${entry.id}`;
}

function mostRecentPrivateConversationChannel(contact: Contact | undefined): string | null {
  if (!contact || contact.archivedAt) return null;
  const candidates = (contact.conversationChannels ?? [])
    .filter(channel => channel.privacyLevel === 'private' && channel.channelId.trim().length > 0)
    .map(channel => ({
      channelId: channel.channelId.trim(),
      lastSeenMs: Date.parse(channel.lastSeen),
    }))
    .filter(channel => Number.isFinite(channel.lastSeenMs))
    .sort((left, right) => (
      right.lastSeenMs - left.lastSeenMs || left.channelId.localeCompare(right.channelId)
    ));
  return candidates[0]?.channelId ?? null;
}

async function resolveWorkspaceContactDm(
  workspace: FreeTimeWorkspace,
  contactStore: Pick<ContactStorePort, 'getById'>,
): Promise<{ contactId: string; channelId: string } | null> {
  if (workspace.returnPolicy.kind !== 'contact_dm') return null;
  const contactId = workspace.returnPolicy.contactId;
  const channelId = mostRecentPrivateConversationChannel(await contactStore.getById(contactId));
  return channelId ? { contactId, channelId } : null;
}

export function registerFreeTimeLane(deps: FreeTimeLaneDeps): void {
  const {
    scheduler,
    sessionManager,
    config,
    restWindow,
    fleetStagger,
    chooserSettings,
    eventBus,
    agentLoop,
    llmProvider,
    promptRegistry,
    companionName,
    companionId,
    chargePolicy,
    personalProjects,
    contactStore,
    automataLifecycle,
  } = deps;

  let selectedWorkspace: FreeTimeWorkspace | undefined;
  let selectedContactDm: { contactId: string; channelId: string } | null = null;
  const entryDisclosureLineage = new Map<string, DisclosureLineage>();

  // Companion free-time chooser (jp36.2.1.2): supersedes the LRU auto-select.
  // The companion picks rest / private wander / resume / create through ONE
  // cheap background call; rest ends the block with no free-time turn and
  // persists silence so she is not re-prompted this quiet period. The
  // roomChannelResolver sources its disclosure ceiling from
  // getVisibilityDisclosureCeiling (the resolver's documented port obligation),
  // and public_room retrieval is clamped to 'public' inside the resolver. v1
  // personal projects are private-only, so today's live menu is rest / private
  // wander / resume(private); the manifest-v2 room/publication binding and the
  // lane→continuity-session merge are jp36.2.4 / jp36.2.2.
  const freeTimeRoomChannelResolver = createFreeTimeRoomChannelResolver(
    (channelId) => deriveConversationScopeEnvelope({
      channelId,
      kind: 'group',
      // Fail-closed roster: a project-bound room resolved outside a live
      // conversation has no roster snapshot; the conservative envelope holds
      // until jp36.2.4 supplies the manifest-v2 room binding.
      recentSpeakerCount: 0,
    }),
    getVisibilityDisclosureCeiling,
  );
  // Map a manifest-v2 durable work context (faculties/wiki) onto the resolver's
  // structurally-identical FreeTimeWorkspaceContext (jp36.2.4 seam). Explicit
  // per-kind reconstruction keeps optional fields honest under
  // exactOptionalPropertyTypes and localizes the cross-module shape coupling.
  const toFreeTimeWorkspaceContext = (
    workContext: PersonalProjectWorkContext,
  ): FreeTimeWorkspaceContext => {
    switch (workContext.kind) {
      case 'private':
        return workContext.returnTarget
          ? { kind: 'private', returnTarget: workContext.returnTarget }
          : { kind: 'private' };
      case 'room':
        return { kind: 'room', channelId: workContext.channelId };
      case 'publication':
        return workContext.surfaceRef
          ? { kind: 'publication', mode: workContext.mode, surfaceRef: workContext.surfaceRef }
          : { kind: 'publication', mode: workContext.mode };
      default: {
        const unknown = workContext as { kind?: unknown };
        throw new Error(`unknown personal-project work-context kind: ${String(unknown.kind)}`);
      }
    }
  };
  const workContextLabel = (workContext: PersonalProjectWorkContext): string => {
    switch (workContext.kind) {
      case 'private':
        return 'private';
      case 'room':
        return 'room';
      case 'publication':
        return workContext.mode === 'public_clean' ? 'publication' : 'publication review draft';
      default:
        return 'private';
    }
  };
  const freeTimeResolver = new FreeTimeWorkspaceResolver({
    projectDirectory: (projectRef: string): FreeTimeProjectRecord | null => {
      const normalizedRef = projectRef.startsWith('project:') ? projectRef : `project:${projectRef}`;
      const match = personalProjects.listProjects().find(project => project.ref === normalizedRef);
      // Unknown ref → null so the resolver fails closed on it. A known project
      // serves its durable manifest-v2 work context (jp36.2.4); v1 manifests were
      // upgraded to a private context on read, so resume inherits without a
      // reclassification prompt (bible §10.1/§10.5).
      return match
        ? { projectRef: match.ref, workspace: toFreeTimeWorkspaceContext(match.workContext) }
        : null;
    },
    roomChannelResolver: freeTimeRoomChannelResolver,
  });
  const freeTimeRestWindowPolicy = new DurableRestWindowPolicy(deps.restSilenceStore);
  const freeTimeChooser = new FreeTimeChooser({
    // The choice is the start of the companion's own time: it runs on the
    // free-time reasoning lane (psfn-framework-xzt46).
    llmProvider: withLaneReasoningEffort(llmProvider, agentLoop.getReasoningEffortRuntime()),
    reasoningEffort: agentLoop.getReasoningEffortRuntime(),
    resolver: freeTimeResolver,
    restWindowPolicy: freeTimeRestWindowPolicy,
    listResumableProjects: (): FreeTimeProjectSummary[] => personalProjects.listProjects()
      .filter(project => project.status === 'active')
      .map(project => ({
        projectRef: project.ref,
        title: project.title,
        workContextLabel: workContextLabel(project.workContext),
        focusHint: project.nextStep,
      })),
    companionName,
    // The same canonical identity/policy prompt reflection deliberation uses, so
    // the choice is made in her own voice rather than by a nameless model.
    resolveIdentityPrompt: () => agentLoop.getCurrentAuthoritativeSystemPrompt(),
    // Free-time chooser tunables (incl. the rest / silence-persistence window)
    // are owned by scheduler.json socialAutonomy.freeTimeChooser (jp36.8.2).
    settings: chooserSettings,
    ...(companionId ? { companionId } : {}),
  });
  registerFreeTimeTasks({
    scheduler,
    sessionManager,
    config,
    restWindow,
    opportunityPolicy: freeTimeRestWindowPolicy,
    ...(fleetStagger ? { fleetStagger } : {}),
    ...(companionId ? { companionId } : {}),
    ...(deps.postTurnActions ? { postTurnActions: deps.postTurnActions } : {}),
    eventBus,
    renderPendingConcernCandidates: async () => renderPendingConcernCandidatesSection(
      await deps.listPendingConcernCandidates(),
      'orient_tool',
    ),
    // The whole block runs inside a 'background' charge context so per-turn LLM
    // spend accumulates against the background lane; getRunChargeSnapshot lets
    // the runner read cumulative spend before each turn for the hard cap.
    runBlock: async ({ lane, run }) => {
      const runCharged = (): Promise<FreeTimeBlockResult> => {
        if (!chargePolicy) {
          // No charge policy → run with a zero reader; the turn cap still bounds.
          return run(() => 0);
        }
        return runWithChargeContext({
          chargePolicy,
          eventBus,
          lane: 'background',
          correlation: getRequestContext(),
        }, () => run(() => getRunChargeSnapshot()?.spentByLane.background ?? 0));
      };
      // The block itself is unchanged; only its durable run identity, bounded
      // briefing, governed tool, and terminal settlement move into the shared
      // Bus lifecycle. The block's own turn/charge budget still bounds spend.
      const outcome = await runGovernedAutomataClass({
        runtime: automataLifecycle,
        spec: {
          automatonClass: FREE_TIME_CLASS,
          runId: `free-time:${lane}:${randomUUID()}`,
          workerId: FREE_TIME_WORKER_ID,
          taskId: `free-time:${lane}`,
          taskLabel: FREE_TIME_TASK_LABEL,
          taskSummary: FREE_TIME_TASK_SUMMARY,
        },
        briefingQuery: FREE_TIME_BRIEFING_QUERY,
        work: async () => {
          const result = await runCharged();
          // Counts and the block's own end reason only: no free-time content,
          // workspace text, or partner material reaches the Bus.
          return {
            value: result,
            summary: `Free-time ${result.lane} block: turnsUsed=${result.turnsUsed} `
              + `activity=${result.activity} endReason=${result.endReason}`,
          };
        },
      });
      if (outcome.status === 'replayed') {
        throw new Error('Free-time block re-entered an already terminal Automata run');
      }
      return outcome.value;
    },
    // One free-time turn through the ordinary agent loop on the internal
    // channel. Ordinary replies stay private; explicit peer messaging uses the
    // normal governed tools and a separate destination turn. The default
    // identity stack applies (no restricted reflection policy). A "silent"
    // reply ends the block; staying quiet / loafing is a valid outcome.
    invokeTurn: async ({ lane, channelId, turnIndex, content }) => {
      if (turnIndex === 0) entryDisclosureLineage.clear();
      const startedAtMs = Date.now();
      const messageId = `free-time-${lane}-${turnIndex}-${startedAtMs}`;
      let completedDisclosureLineage: DisclosureLineage | undefined;
      const response = await agentLoop.handleMessage(
        {
          id: messageId,
          channelId,
          channelType: 'terminal',
          authorId: 'scheduler',
          authorName: 'Free Time',
          content,
          timestamp: new Date(),
        },
        undefined,
        undefined,
        lineage => { completedDisclosureLineage = lineage; },
      );
      if (completedDisclosureLineage) {
        // Located by the turn's own source message, not a recent-entry window
        // that interleaved system/tool entries can push the reply out of
        // (psfn-framework-993cv).
        const assistantEntry = sessionManager.findAssistantEntryForSourceMessage(
          channelId,
          messageId,
          startedAtMs,
        );
        if (assistantEntry) {
          entryDisclosureLineage.set(
            sessionEntryLineageKey(assistantEntry),
            completedDisclosureLineage,
          );
        } else if (response.content.trim().length > 0) {
          log.warn('Free-time reply disclosure lineage could not be attached: no assistant entry for the turn', {
            channelId,
            messageId,
            lane,
          });
        }
      }
      return { content: response.content };
    },
    // Shared summarizer, free-time lane identity: distinct purpose/originStage
    // ('free_time_return') and a freeTime-owned token budget — never borrowed
    // from the morning-wake catch-up lane.
    summarizeActivity: async ({ channelId, entries }) => summarizeRecentSessionEntries({
      channelId,
      entries,
      characterName: companionName,
      llmProvider,
      promptRegistry,
      maxTokens: config.returnNote.summaryMaxTokens,
      purpose: 'free_time_return',
    }),
    loadProjectContext: async () => {
      const activeProjects = personalProjects.listProjects()
        .filter(project => project.status === 'active')
        .slice(0, Math.max(0, chooserSettings.projectListCap));
      const resumed = (await personalProjects.resumeNextActiveProject())?.context ?? null;
      if (activeProjects.length === 0) return resumed;
      const summaryLines = [
        '[Your active projects]',
        ...activeProjects.map(project => (
          project.nextStep.trim()
            ? `- ${project.title} (${project.ref}): ${project.nextStep.trim()}`
            : `- ${project.title} (${project.ref})`
        )),
      ].join('\n');
      return resumed ? `${summaryLines}\n\n${resumed}` : summaryLines;
    },
    // Companion chooser drives rest / workspace selection; rest persists silence
    // for the quiet period (fails closed to rest, never a forced workspace).
    chooseWorkspace: async ({ lane, nowMs, beforePrompt }) => {
      selectedWorkspace = undefined;
      selectedContactDm = null;
      const outcome = await freeTimeChooser.chooseWorkspace({ lane, nowMs, beforePrompt });
      if (outcome.kind === 'workspace') {
        selectedWorkspace = outcome.workspace;
        try {
          selectedContactDm = await resolveWorkspaceContactDm(
            outcome.workspace,
            contactStore,
          );
        } catch (error) {
          log.warn('Free-time contact-DM resolution failed closed', {
            error: String(error),
          });
        }
      }
      return outcome;
    },
    resolveWorkspaceChannelId: () => selectedWorkspace?.sessionId ?? freeTimeWorkspaceChannelId(),
    resolveContactDmSessionId: async (contactId) => (
      selectedContactDm?.contactId === contactId
        ? await sessionManager.resolveSessionOfSourceChannel(selectedContactDm.channelId)
        : null
    ),
    resolveEntryDisclosureLineage: (entry) => entryDisclosureLineage.get(sessionEntryLineageKey(entry)),
  });
}
