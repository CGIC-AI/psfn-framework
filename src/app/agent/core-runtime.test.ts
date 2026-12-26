import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

function readSource(fileName: string): string {
  return readFileSync(join(SRC_DIR, fileName), 'utf-8');
}

describe('agent core runtime builder', () => {
  it('agent-main delegates core wiring to the extracted builder', () => {
    const agentMainSource = readSource('main.ts');
    expect(agentMainSource).toContain('prepareAgentStartupContext(');
    expect(agentMainSource).toContain('bootstrapAgentCoreRuntime(');
    expect(agentMainSource).toContain('createAgentPersistenceRuntime(');
    expect(agentMainSource).not.toContain('wirePromptRuntime(');
    expect(agentMainSource).not.toContain('wireMemoryRuntime(');
  });

  it('finishes contact lifecycle startup recovery before registering contact/admin surfaces', () => {
    const agentMainSource = readSource('main.ts');
    const persistenceIndex = agentMainSource.indexOf('createAgentPersistenceRuntime(');
    const coreIndex = agentMainSource.indexOf('bootstrapAgentCoreRuntime(');
    const adminIndex = agentMainSource.indexOf('startOptionalAdminTransportServer(');
    expect(persistenceIndex).toBeGreaterThan(-1);
    expect(coreIndex).toBeGreaterThan(persistenceIndex);
    expect(adminIndex).toBeGreaterThan(coreIndex);
    expect(agentMainSource).toContain('contactLifecycleRecovery?.stop()');
  });

  it('wires authoritative intention handoff and scheduled stores into the Garden dashboard', () => {
    const agentMainSource = readSource('main.ts');
    const adminStart = agentMainSource.indexOf('startOptionalAdminTransportServer({');
    const adminEnd = agentMainSource.indexOf('if (adminTransport)', adminStart);
    const adminSurfaceSource = readSource('admin-surface.ts');
    const gardenContractSource = readFileSync(
      join(SRC_DIR, '../../operator/garden/local-admin-contract.ts'),
      'utf-8',
    );

    expect(adminStart).toBeGreaterThan(-1);
    expect(adminEnd).toBeGreaterThan(adminStart);
    expect(agentMainSource.slice(adminStart, adminEnd)).toContain(
      'scheduledPromptStore: persistenceRuntime.scheduledPromptStore',
    );
    expect(adminSurfaceSource).toContain(
      'pendingFollowUpStore: options.coreRuntime.intentionRuntime.pendingFollowUpStore',
    );
    expect(adminSurfaceSource).toContain(
      'scheduledPromptStore: options.scheduledPromptStore',
    );
    expect(gardenContractSource).toContain(
      'nearTermHorizonMs: options.effectiveSchedulerConfig.intentionFollowUp.nearTermHorizonMs',
    );
  });

  it('core-runtime owns the prompt/session/memory wiring seam', () => {
    const coreRuntimeSource = readSource('core-runtime.ts');
    expect(coreRuntimeSource).toContain('registerWebTools(');
    expect(coreRuntimeSource).toContain('wirePromptRuntime(');
    expect(coreRuntimeSource).toContain('wireSessionToolsRuntime(');
    expect(coreRuntimeSource).toContain('wireCoreMemoryRuntime(');
    expect(coreRuntimeSource).toContain('wireMemoryRuntime(');
    expect(coreRuntimeSource).toContain('agentLoop.cogSecMode = intakePolicy.mode');
  });

  it('constructs eligible worker Bus ports while keeping foreground retrieval Bus-free', () => {
    const agentMainSource = readSource('main.ts');
    const coreRuntimeSource = readSource('core-runtime.ts');
    const compositionSource = readFileSync(
      join(SRC_DIR, '../startup/composition/core-composition.ts'),
      'utf-8',
    );
    const memoryRuntimeStart = compositionSource.indexOf('export function wireMemoryRuntime(');
    const memoryRuntimeEnd = compositionSource.indexOf('export interface SubagentRuntimeOptions', memoryRuntimeStart);
    const memoryRuntime = compositionSource.slice(memoryRuntimeStart, memoryRuntimeEnd);
    const retrieverEnd = memoryRuntime.indexOf('const extractorFormationOptions');

    expect(coreRuntimeSource).toContain('createProductionAutomataBusWorkerAccess({');
    expect(coreRuntimeSource).toContain('createAutomataTerminalLifecycleAdapter({');
    expect(coreRuntimeSource).toContain('createBackgroundWorkAutomataLifecycle(');
    expect(coreRuntimeSource).toContain('backgroundWorkAutomataLifecycle:');
    expect(coreRuntimeSource).toContain('automataBusWorkerAccess: automataBus?.workerAccess');
    expect(memoryRuntime.slice(0, retrieverEnd)).not.toContain('automataBusWorkerAccess');
    expect(memoryRuntime.slice(retrieverEnd)).toContain(
      'automataBusWorkerAccess: options.automataBusWorkerAccess',
    );
    // mgdks.1: both eligible classes reach the durable terminal adapter, so the
    // governed lifecycle can terminalize each of them exactly once.
    expect(coreRuntimeSource).toContain('automataTerminalLifecycle: automataBus?.lifecycle');
    expect(memoryRuntime.slice(retrieverEnd)).toContain(
      'automataTerminalLifecycle: options.automataTerminalLifecycle',
    );
    expect(agentMainSource).toContain('automataBusWorkerAccess: coreRuntime.automataBus!.workerAccess');
    expect(agentMainSource).toContain('automataLifecyclePort: coreRuntime.automataBus!.lifecycle');
  });

  it('hands off restart-orphaned runs in both hosts before background work can open new ones', () => {
    for (const file of ['core-runtime.ts', '../companion/runtime.ts']) {
      const source = readSource(file);
      const composed = source.indexOf('const automataClassLifecycle: AutomataClassLifecycleRuntime');
      const reconciled = source.indexOf('void reconcileRestartOrphanHandoffs(automataClassLifecycle,');
      const supervised = source.search(/createBackgroundWorkAutomataLifecycle\(\s*automataClassLifecycle/u);
      expect(composed, file).toBeGreaterThan(-1);
      expect(reconciled, file).toBeGreaterThan(composed);
      expect(supervised, file).toBeGreaterThan(reconciled);
    }
  });

  it('registers the Automata Bus index retry on the maintenance cadence in both hosts', () => {
    for (const file of ['scheduler-runtime.ts', '../companion/scheduler-runtime.ts']) {
      expect(readSource(file), file).toContain('automataBusLagDrainOperation(options.automataBusLagDrain)');
    }
    expect(readSource('main.ts')).toContain('automataBusLagDrain: coreRuntime.automataBus!.lagDrain');
    const companionSource = readSource('../companion/runtime.ts');
    expect(companionSource).toContain('const automataBusLagDrain = new AutomataBusLagDrain({');
    expect(companionSource.slice(companionSource.indexOf('} = buildCompanionSchedulerRuntime({')))
      .toContain('automataBusLagDrain,');
  });

  it('production-wires one nonempty-envelope mutation intake into identity, wiki, and contacts', () => {
    const coreRuntimeSource = readSource('core-runtime.ts');
    const runtimeStart = coreRuntimeSource.indexOf('const selfAuthoredMutationIntake = {');
    const wikiWiring = coreRuntimeSource.indexOf('intake: selfAuthoredMutationIntake', runtimeStart);
    const identityWiring = coreRuntimeSource.indexOf('intake: selfAuthoredMutationIntake', wikiWiring + 1);
    const contactWiring = coreRuntimeSource.indexOf('intake: selfAuthoredMutationIntake', identityWiring + 1);

    expect(runtimeStart).toBeGreaterThan(-1);
    expect(coreRuntimeSource.slice(runtimeStart, wikiWiring)).toContain(
      'getIntakeSinkGate: () => intakeSinkGate',
    );
    expect(coreRuntimeSource.slice(runtimeStart, wikiWiring)).toContain(
      'getIntakeScreening: () => sessionManager.intakeScreening',
    );
    expect(coreRuntimeSource.slice(runtimeStart, wikiWiring)).toContain(
      'getActiveTurnIntakeEnvelopes: () => agentLoop.getActiveTurnIntakeEnvelopes()',
    );
    expect(wikiWiring).toBeGreaterThan(runtimeStart);
    expect(identityWiring).toBeGreaterThan(wikiWiring);
    expect(contactWiring).toBeGreaterThan(identityWiring);
  });

  it('registers the canonical lazy MCP client with runtime-derived disclosure lineage', () => {
    const coreRuntimeSource = readSource('core-runtime.ts');
    expect(coreRuntimeSource).toContain('agentLoop.registerTool(createMcpTool({');
    expect(coreRuntimeSource).toContain('createMcpTool({ gateway })');
  });

  it('gives her one body on the agent bus and lets it ask the gateway how many screens show it', () => {
    const coreRuntimeSource = readSource('core-runtime.ts');
    expect(coreRuntimeSource).toContain('agentLoop.registerTool(createEmbodyTool({');
    expect(coreRuntimeSource.split('new CompanionBody(eventBus)')).toHaveLength(2);
    expect(coreRuntimeSource).toContain('screens: () => gateway.embodimentScreens()');
    // The tool and her runtime context name the same motions.
    expect(coreRuntimeSource).toContain('agentLoop.avatarMotions = avatarMotions;');
    expect(coreRuntimeSource).toContain('motions: avatarMotions,');
  });

  it('production-wires ordinary sink denial incidents through the canonical operator notifier', () => {
    const coreRuntimeSource = readSource('core-runtime.ts');
    expect(coreRuntimeSource).toContain('onOrdinarySinkDenial: createOrdinaryIntakeSinkDenialRecorder({');
    expect(coreRuntimeSource).toContain('notifier: operatorNotifier');
    expect(coreRuntimeSource).toContain('companionName: card.data.name');
  });

  it('wires concern resolution through isolated startup reconciliation and scoped emotion state', () => {
    const coreRuntimeSource = readSource('core-runtime.ts');
    expect(coreRuntimeSource).toContain('createConcernResolutionArcRecorder({');
    expect(coreRuntimeSource).toContain('agentLoop.applyConcernResolutionDelta(');
    expect(coreRuntimeSource).toContain('await reconcileConcernResolutionArcsAtStartup({');
    expect(coreRuntimeSource).not.toContain('await reconcileConcernResolutionArcs({');
    expect(coreRuntimeSource).toContain(
      "eventBus.on('intention.concern.resolution_appraisal', concernResolutionArcRecorder)",
    );
  });

  it('wires live self_status statistics through the trusted subject provider', () => {
    const coreRuntimeSource = readSource('core-runtime.ts');
    expect(coreRuntimeSource).toContain(
      'getMemoryStats: createSelfStatusMemoryStatsProvider(memoryStore)',
    );
    expect(coreRuntimeSource).not.toContain('getMemoryStats: () => memoryStore.getStats()');
  });

  it('wires fatigue accounting into the live agent runtime', () => {
    const coreRuntimeSource = readSource('core-runtime.ts');
    expect(coreRuntimeSource).toContain('composeFatigueBudgetRuntime({ config, eventBus })');
    expect(coreRuntimeSource).toContain('fatigueBudget: fatigueRuntime.fatigueBudget');
    expect(coreRuntimeSource).toContain('fatigueLedger: fatigueRuntime.fatigueLedger');
  });

  it('threads scheduler-owned durable background-work tuning and welfare into every live runtime layer', () => {
    const agentMainSource = readSource('main.ts');
    const coreBootstrapSource = readSource('core-bootstrap.ts');
    const coreRuntimeSource = readSource('core-runtime.ts');
    const compositionSource = readFileSync(
      join(SRC_DIR, '../startup/composition/core-composition.ts'),
      'utf-8',
    );
    const icpCertificationAgentSource = readFileSync(
      join(SRC_DIR, '../e2e/icp-certification/agent-process.ts'),
      'utf-8',
    );
    const substrateAgentSource = readFileSync(
      join(SRC_DIR, '../../core/agent/substrate-agent.ts'),
      'utf-8',
    );

    expect(agentMainSource).toContain(
      'backgroundWorkTuning: schedulerConfig.backgroundWork',
    );
    expect(agentMainSource).toContain(
      'schedulerConfig.backgroundWorkWelfare ?? DEFAULT_BACKGROUND_WORK_WELFARE_CONFIG',
    );
    expect(coreBootstrapSource).toContain('backgroundWorkTuning,');
    expect(coreBootstrapSource).toContain('backgroundWorkWelfare: options.backgroundWorkWelfare');
    expect(coreRuntimeSource).toContain(
      'backgroundWorkTuning: options.backgroundWorkTuning',
    );
    expect(coreRuntimeSource).toContain(
      'backgroundWorkWelfare: options.backgroundWorkWelfare',
    );
    expect(compositionSource).toContain(
      'backgroundWorkTuning: options.backgroundWorkTuning',
    );
    expect(compositionSource).toContain(
      'backgroundWorkWelfare: options.backgroundWorkWelfare',
    );
    expect(icpCertificationAgentSource).toContain(
      'backgroundWorkWelfare: startup.schedulerConfig.backgroundWorkWelfare',
    );
    expect(substrateAgentSource).toContain('...backgroundWorkTuning.supervisor');
    expect(substrateAgentSource).toContain('tuning: backgroundWorkTuning.postTurn');
    expect(substrateAgentSource).toContain('welfare: backgroundWorkWelfare');
    expect(substrateAgentSource).toContain(
      'SubstrateAgent requires scheduler-owned durable background work tuning',
    );
    expect(substrateAgentSource).toContain(
      'SubstrateAgent requires scheduler-owned durable background work welfare policy',
    );
  });

  it('threads injected episodic stores instead of disabling L0.1 when sqlite db is absent', () => {
    const agentMainSource = readSource('main.ts');
    const coreRuntimeSource = readSource('core-runtime.ts');
    expect(agentMainSource).toContain('episodicStore: companionEpisodicStore');
    expect(agentMainSource).not.toContain('db ? new EpisodicStore(db) : null');
    expect(agentMainSource).toContain('wireEpisodeSemanticIndexRuntime({');
    expect(agentMainSource).toContain('resolveEmbeddingProviderProvenanceFromConfig(');
    expect(agentMainSource).toContain('backgroundMaintenance,');
    expect(agentMainSource).toContain('episodeEmbeddingRuntime.startupBackfill.catch(');
    expect(coreRuntimeSource).toContain('PostgreSQL core runtime requires an injected episodic store');
    expect(coreRuntimeSource).not.toContain('episodicStore: db ? new EpisodicStore(db) : null');
  });

  it('fails closed instead of using sqlite fallbacks for postgres-owned runtime stores', () => {
    const coreRuntimeSource = readSource('core-runtime.ts');
    expect(coreRuntimeSource).toContain('PostgreSQL core runtime requires an injected memory store');
    expect(coreRuntimeSource).toContain('PostgreSQL core runtime requires an injected contact store');
    expect(coreRuntimeSource).toContain('PostgreSQL core runtime requires injected intention persistence stores');
  });

  it('hands its observation queue to all that would otherwise wait for a check or a record', () => {
    const agentMainSource = readSource('main.ts');
    const coreRuntimeSource = readSource('core-runtime.ts');
    const compositionSource = readFileSync(
      join(SRC_DIR, '../startup/composition/core-composition.ts'),
      'utf-8',
    );
    const substrateAgentSource = readFileSync(
      join(SRC_DIR, '../../core/agent/substrate-agent.ts'),
      'utf-8',
    );

    expect(coreRuntimeSource).toContain('createAgentObservations(intakePolicy.mode)');
    // Receipts, and the admission of skills and wiki pages.
    expect(agentMainSource).toContain('observations: coreRuntime.cogSecObservations,');
    expect(coreRuntimeSource.split('observations: cogSecObservations,')).toHaveLength(3);
    // Pictures of a message, and those of the world camera.
    expect(coreRuntimeSource).toContain('createAgentPictureScreening(gateway, cogSecObservations)');
    expect(agentMainSource).toContain(
      'createAgentPictureScreening(gateway, coreRuntime.cogSecObservations)',
    );
    // The records of a turn, and those of a delivery.
    expect(coreRuntimeSource).toContain(
      'createAgentCustodyStore(options.custodySnapshotStore, cogSecObservations)',
    );
    expect(coreRuntimeSource).toContain('...(cogSecObservations ? { cogSecObservations } : {}),');
    expect(compositionSource).toContain('{ cogSecObservations: options.cogSecObservations }');
    expect(substrateAgentSource).toContain('observations: options.cogSecObservations,');
  });

  it('ends what it still observes before it closes the stores that writes to', () => {
    const agentMainSource = readSource('main.ts');
    const observationsEnd = agentMainSource.indexOf('coreRuntime.cogSecObservations?.close(');
    expect(observationsEnd).toBeGreaterThan(-1);
    for (const store of ['cogSecReceiptStore', 'custodySnapshotStore', 'egressDeliveryRecordStore']) {
      expect(agentMainSource.indexOf(`persistenceRuntime.${store}.close()`))
        .toBeGreaterThan(observationsEnd);
    }
  });

  it('threads shared-world caretaker maintenance and shutdown handles through agent main', () => {
    const agentMainSource = readSource('main.ts');
    const coreRuntimeSource = readSource('core-runtime.ts');

    expect(coreRuntimeSource).toContain(
      'sharedWorldWikiCaretaker: wikiRuntime.sharedWorldCaretaker',
    );
    expect(coreRuntimeSource).toContain('closeWikiRuntime: wikiRuntime.close');
    expect(agentMainSource).toContain(
      'sharedWorldWikiCaretaker: coreRuntime.sharedWorldWikiCaretaker',
    );
    expect(agentMainSource).toContain('await coreRuntime.closeWikiRuntime()');
  });
});
