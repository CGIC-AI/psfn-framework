import { describe, expect, it, vi } from 'vitest';
import { fromAny } from '@total-typescript/shoehorn';
import type { AgentTool } from '../../../boundary/pi-agent/index.js';
import { ToolRuntimeFacade } from './tool-runtime-facade.js';
import {
  createWorkerExecutionPolicy,
  SUBAGENT_WORKER_LANE,
  WHISPER_WORKER_LANE,
} from '../worker-lanes.js';
import {
  NO_CAPABILITY_REQUIREMENT,
  withCapabilityRequirement,
} from '../../../system/capabilities/requirements.js';
import { gateToolWithCapabilities } from '../../../system/capabilities/gate.js';
import { createIcpAutonomyCandidateSchedulerMessage } from '../../icp/candidate-scheduler-origin.js';
import type { IcpInitiationCandidate } from '../../icp/initiation-candidate.js';
import type { IcpInitiationPermit } from '../../../shared/contracts/icp-autonomy.js';
import { runWithRequestContext } from '../../../primitives/llm/request-context.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import { listCanonicalToolSurfaces, listRetiredToolAliases } from '../tool-surface/registry.js';
import { getCanonicalToolSurfaceDescription } from '../tool-surface/descriptions.js';

function makeTool(name: string, execute = vi.fn(async () => ({
  content: [{ type: 'text', text: `${name} ok` }],
  details: {},
}))): AgentTool<any> {
  return {
    name,
    description: `${name} description`,
    parameters: {},
    execute,
  } as AgentTool<any>;
}

function createFacade(
  taskKind: string | null = null,
  grantedTokens: readonly string[] = ['external.companion'],
  configOverrides: Partial<SubstrateConfig> = {},
  disabledTools: readonly string[] = [],
) {
  // pi-agent-core 0.73 replaced Agent.setTools() with assignment to
  // agent.state.tools; the mock records each assignment via setTools so the
  // existing call-style assertions keep working.
  const setTools = vi.fn((_tools: AgentTool<any>[]): void => undefined);
  const agent = {
    setTools,
    state: {
      get tools(): AgentTool<any>[] {
        return setTools.mock.lastCall?.[0] ?? [];
      },
      set tools(tools: AgentTool<any>[]) {
        setTools(tools);
      },
    },
  };
  const emitTelemetry = vi.fn();
  const activeTurnCorrelation = {
    turnId: 'turn-123',
    requestId: 'req-123',
    channelId: 'internal:reflection:test',
    callType: 'background' as const,
    purpose: 'agent.turn',
  };
  const disabledToolSet = new Set(disabledTools);
  const askForDisabledTools = vi.fn(() => disabledToolSet);
  const resolveAccess = () => ({
    getTier: () => grantedTokens.includes('external.companion') ? 'autonomous' : 'custom',
    getGrantedTokens: () => new Set(grantedTokens),
    has: (token: string) => grantedTokens.includes(token),
    getDisabledTools: askForDisabledTools,
    isToolDisabled: (toolName: string) => askForDisabledTools().has(toolName),
  }) as never;
  const facade = new ToolRuntimeFacade({
    config: configOverrides as SubstrateConfig,
    agent: agent as never,
    resolveCapabilityAccess: resolveAccess,
    withCapabilityGates: tools => tools,
    withAdaptiveCorrelation: (correlation, purpose) => ({
      ...(correlation ? {
        turnId: correlation.turnId,
        requestId: correlation.requestId,
        channelId: correlation.channelId,
      } : {}),
      purpose,
    }),
    emitAdaptiveToolDecision: vi.fn(),
    emitTelemetry,
    getActiveTurnCorrelation: () => activeTurnCorrelation,
    getActiveTurnTaskKind: () => taskKind,
  });

  return {
    facade,
    agent,
    emitTelemetry,
    askForDisabledTools,
    correlation: activeTurnCorrelation,
    config: configOverrides,
  };
}

describe('ToolRuntimeFacade canonical descriptions', () => {
  it('gives private reflection the full configured toolset, including journal writes and extended tools', async () => {
    const { facade, agent, correlation } = createFacade('reflection', ['external.companion', 'repl.execute']);
    const journalExecute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'journal written' }], details: {},
    }));
    for (const name of ['memory', 'session', 'identity', 'subagent', 'analysis_workbench', 'generate_image']) {
      facade.registerTool(makeTool(name), 'core');
    }
    facade.registerTool(makeTool('journal', journalExecute), 'core');
    for (const name of ['repo', 'shell', 'beads', 'notify', 'world']) {
      facade.registerTool(withCapabilityRequirement(makeTool(name), NO_CAPABILITY_REQUIREMENT), 'extended');
    }
    const message = {
      id: 'private-reflection-tools', channelId: 'internal:reflection:daily-review',
      channelType: 'terminal' as const, authorId: 'scheduler', authorName: 'Daily Reflection',
      content: 'Reflect privately and use your tools as needed.', timestamp: new Date(),
      routing: {
        workerExecution: createWorkerExecutionPolicy(WHISPER_WORKER_LANE),
        reflectionTurn: { schemaVersion: 1 as const, stage: 'tool_grounding' as const, templateId: 'daily-review', mode: 'deliberation' as const },
      },
    };
    facade.applyActiveToolsToAgentForTurn(message, null, 'scheduled', correlation, { intent: null });
    const ordinaryTools = agent.state.tools.map(tool => tool.name);
    facade.applyActiveToolsToAgentForTurn(message, 'reflection', 'scheduled', correlation, { intent: 'reflection' });
    expect(agent.state.tools.map(tool => tool.name)).toEqual(ordinaryTools);
    const journal = agent.state.tools.find(tool => tool.name === 'journal');
    expect(journal).toBeDefined();
    await journal!.execute('reflection-journal-write', { action: 'write', path: 'daily.md', content: 'A reflection.' });
    expect(journalExecute).toHaveBeenCalledOnce();
  });

  it('uses the live registry description for every registered first-party surface', () => {
    const { facade } = createFacade();

    for (const surface of listCanonicalToolSurfaces()) {
      facade.registerTool(makeTool(surface.name), surface.exposure);
    }
    facade.registerTool(makeTool('third_party_probe'), 'extended');

    const catalog = facade.getToolCatalog();
    const registered = new Map(
      [...catalog.core, ...catalog.extended].map(tool => [tool.name, tool.description]),
    );
    for (const surface of listCanonicalToolSurfaces()) {
      expect(registered.get(surface.name), surface.name).toBe(surface.description);
    }
    expect(registered.get('third_party_probe')).toBe('third_party_probe description');
  });
});

function makeCandidateMessage() {
  const nowMs = Date.now();
  const candidate: IcpInitiationCandidate = {
    candidateId: '11111111-1111-4111-8111-111111111111',
    rootInitiationId: '22222222-2222-4222-8222-222222222222',
    localCompanionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    peerContactId: 'peer-contact-b',
    peerCompanionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    preferredChannel: 'dm',
    source: 'intention',
    provenanceRef: 'icp-prov:11111111-1111-4111-8111-111111111111',
    reasonSummary: 'Continue the approved private research task.',
    continuationTaskKind: 'research',
    createdAtMs: nowMs - 1_000,
    expiresAtMs: nowMs + 60_000,
    status: 'permitted',
    revision: 2,
  };
  const permit: IcpInitiationPermit = {
    permitId: '44444444-4444-4444-8444-444444444444',
    candidateId: candidate.candidateId,
    conversationId: '55555555-5555-4555-8555-555555555555',
    senderCompanionId: candidate.localCompanionId,
    recipientCompanionId: candidate.peerCompanionId,
    channelId: `companion-dm:${candidate.localCompanionId}:${candidate.peerCompanionId}`,
    provenanceRef: candidate.provenanceRef,
    issuedAtMs: nowMs - 500,
    expiresAtMs: nowMs + 60_000,
    status: 'issued',
    revision: 1,
  };
  return createIcpAutonomyCandidateSchedulerMessage({ candidate, permit });
}

describe('ToolRuntimeFacade maintenance core tool policy', () => {
  it('owns intake provenance in the exact async-local turn context', async () => {
    const { facade } = createFacade();
    const firstEnvelope = {
      envelopeId: 'first-turn-envelope',
      sourceClass: 'web_fetch',
      sourceRiskTier: 'untrusted',
      state: 'released',
      riskLabels: [],
      subject: { kind: 'body' },
    } as const;
    const secondEnvelope = {
      ...firstEnvelope,
      envelopeId: 'second-turn-envelope',
    } as const;
    const makeMessage = (
      id: string,
      envelope: typeof firstEnvelope | typeof secondEnvelope,
    ) => ({
      id,
      channelId: `api:${id}`,
      channelType: 'api',
      authorId: 'primary-user',
      authorName: 'Primary User',
      content: 'screened turn',
      timestamp: new Date('2026-07-15T10:00:00Z'),
      routing: { intakeEnvelopes: [envelope] },
    }) as never;

    expect(facade.getActiveTurnIntakeEnvelopes()).toEqual([]);
    await Promise.all([
      facade.runWithTurnToolContext(
        makeMessage('first-intake-turn', firstEnvelope),
        async () => {
          await Promise.resolve();
          expect(facade.getActiveTurnIntakeEnvelopes()).toEqual([firstEnvelope]);
        },
      ),
      facade.runWithTurnToolContext(
        makeMessage('second-intake-turn', secondEnvelope),
        async () => {
          await Promise.resolve();
          expect(facade.getActiveTurnIntakeEnvelopes()).toEqual([secondEnvelope]);
        },
      ),
    ]);
    expect(facade.getActiveTurnIntakeEnvelopes()).toEqual([]);
  });

  it('makes an unpinned extended tool callable on the first ordinary turn', async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: 'text', text: 'extended result' }],
      details: {},
    }));
    const { facade, correlation } = createFacade();
    facade.registerTool(makeTool('ordinary_core'), 'core');
    facade.registerTool(makeTool('extended_probe', execute), 'extended');
    const message = {
      id: 'first-turn-extended',
      channelId: 'api:first-turn',
      channelType: 'api',
      authorId: 'primary-user',
      authorName: 'Primary User',
      content: 'run the extended probe',
      timestamp: new Date('2026-07-15T10:00:00Z'),
    } as never;
    const turnCorrelation = {
      ...correlation,
      requestId: message.id,
      channelId: message.channelId,
      callType: 'chat' as const,
    };

    await facade.runWithTurnToolContext(message, async () => {
      facade.applyActiveToolsToAgentForTurn(
        message,
        undefined,
        'chat',
        turnCorrelation,
        { intent: null },
      );
      const tool = facade.getActiveTurnTools().find(candidate => candidate.name === 'extended_probe');
      expect(tool).toBeDefined();
      await tool!.execute('first-turn-call', {});
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(facade.getPromotedExtendedTools()).toEqual([]);
  });

  it('gates the world tool on a world-plane turn: keeps the plane verbs, refuses control and off-plane moves (u2dx3)', async () => {
    const execute = vi.fn(async (_id: string, params: Record<string, unknown>) => ({
      content: [{ type: 'text', text: `world ${String(params.action)} ok` }],
      details: {},
    }));
    const { facade, correlation, emitTelemetry } = createFacade();
    facade.registerTool(makeTool('world', execute as never), 'extended');
    facade.setWorldPlanePlaceResolver((placeId) => placeId.startsWith('eidoverse:'));
    const message = {
      id: 'world-turn',
      channelId: 'satellite:world-avatar:eidoverse:abc',
      channelType: 'satellite.endpoint',
      authorId: 'eidoverse-visitor:visitor',
      authorName: 'Visitor',
      content: 'come over here',
      timestamp: new Date('2026-09-10T16:00:00Z'),
      routing: {
        source: 'satellite',
        satellite: {
          claimType: 'world-avatar', satelliteId: 'hub', endpointId: 'hub', placeId: 'eidoverse:commons',
          capabilities: { effective: ['text'] },
        },
      },
    } as never;
    const turnCorrelation = { ...correlation, requestId: 'world-turn', channelId: 'satellite:world-avatar:eidoverse:abc', callType: 'chat' as const };

    await facade.runWithTurnToolContext(message, async () => {
      facade.applyActiveToolsToAgentForTurn(message, undefined, 'chat', turnCorrelation, { intent: null });
      const world = facade.getActiveTurnTools().find(candidate => candidate.name === 'world');
      expect(world).toBeDefined();

      const allowed = [
        { action: 'perceive' },
        { action: 'act', verb: 'emote', arguments: { emote: 'wave' } },
        { action: 'move', participant: 'visitor' },
        { action: 'move', position: { x: 3, z: 1 } },
        { action: 'move', placeId: 'eidoverse:commons:plaza' },
        { action: 'list' },
      ];
      for (const params of allowed) {
        const result = await world!.execute(`call-${params.action}`, params);
        expect(JSON.stringify(result)).not.toContain('permission_denied');
      }
      expect(execute).toHaveBeenCalledTimes(allowed.length);

      const control = await world!.execute('call-control', { action: 'control', placeId: 'place.living-room', affordanceId: 'aff.lamp', command: 'on' });
      expect(JSON.stringify(control)).toContain('permission_denied');
      expect(JSON.stringify(control)).toContain('not on this plane');
      const houseMove = await world!.execute('call-house-move', { action: 'move', placeId: 'place.living-room' });
      expect(JSON.stringify(houseMove)).toContain('permission_denied');
      expect(JSON.stringify(houseMove)).toContain('not a place on this world plane');
      expect(execute).toHaveBeenCalledTimes(allowed.length);
    });
    expect(emitTelemetry).toHaveBeenCalledWith(
      'agent.tools.core_guardrail.denied',
      expect.objectContaining({ toolName: 'world', requestedAction: 'control', reason: 'world_plane_turn' }),
    );

    // Off the plane nothing changes: the same calls pass straight through.
    const houseMessage = { ...(message as object), routing: { source: 'satellite', satellite: { claimType: 'satellite-endpoint', satelliteId: 'bedroom', endpointId: 'pi', capabilities: { effective: ['text'] } } } } as never;
    await facade.runWithTurnToolContext(houseMessage, async () => {
      facade.applyActiveToolsToAgentForTurn(houseMessage, undefined, 'chat', turnCorrelation, { intent: null });
      const world = facade.getActiveTurnTools().find(candidate => candidate.name === 'world');
      const control = await world!.execute('call-control-home', { action: 'control', placeId: 'place.living-room' });
      expect(JSON.stringify(control)).not.toContain('permission_denied');
    });
  });

  it('isolates candidate notify from an overlapping ordinary turn without an agent-global grant', async () => {
    const { facade, agent } = createFacade();
    facade.registerTool(withCapabilityRequirement(
      makeTool('notify'),
      'external.companion',
    ), 'extended');
    facade.registerTool(makeTool('ordinary_core'), 'core');
    const candidateMessage = makeCandidateMessage();
    const ordinaryMessage = {
      id: 'discord-message-1',
      channelId: 'discord:general',
      channelType: 'discord',
      authorId: 'operator-1',
      authorName: 'Operator',
      content: 'ordinary overlapping turn',
      timestamp: new Date(),
    } as never;
    let releaseCandidate!: () => void;
    let candidateEntered!: () => void;
    const entered = new Promise<void>((resolve) => { candidateEntered = resolve; });
    const release = new Promise<void>((resolve) => { releaseCandidate = resolve; });

    const candidateRun = facade.runWithIcpAutonomyCandidateNotifyScope(candidateMessage, async () => {
      facade.applyActiveToolsToAgentForTurn(
        candidateMessage,
        'research',
        'background',
        {
          turnId: 'turn-candidate',
          requestId: 'request-candidate',
          channelId: candidateMessage.channelId,
          callType: 'background',
          purpose: 'agent.turn',
        },
        { intent: 'ops' },
      );
      expect(facade.getActiveTurnTools().map(tool => tool.name)).toContain('notify');
      candidateEntered();
      await release;
      expect(facade.getActiveTurnTools().map(tool => tool.name)).toContain('notify');
    });
    await entered;

    await facade.runWithTurnToolContext(ordinaryMessage, async () => {
      facade.applyActiveToolsToAgentForTurn(
        ordinaryMessage,
        undefined,
        'chat',
        {
          turnId: 'turn-ordinary',
          requestId: 'request-ordinary',
          channelId: ordinaryMessage.channelId,
          callType: 'chat',
          purpose: 'agent.turn',
        },
        { intent: null },
      );
      expect(facade.getActiveTurnTools().map(tool => tool.name)).toEqual([
        'notify',
        'ordinary_core',
      ]);
    });

    expect(agent.setTools).not.toHaveBeenCalled();
    releaseCandidate();
    await candidateRun;
    expect(facade.getAdaptiveToolRuntimeState().activeTools).toContainEqual(
      expect.objectContaining({ toolName: 'notify', source: 'extended' }),
    );
  });

  it('rechecks the exact candidate turn request context when notify executes', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text', text: 'queued' }], details: {} }));
    const grantedTokens = ['external.companion'];
    const { facade } = createFacade(null, grantedTokens);
    facade.registerTool(withCapabilityRequirement(
      makeTool('notify', execute),
      'external.companion',
    ), 'extended');
    const message = makeCandidateMessage();
    await facade.runWithIcpAutonomyCandidateNotifyScope(message, async () => {
      const correlation = {
        turnId: 'turn-candidate',
        requestId: 'request-candidate',
        channelId: message.channelId,
        callType: 'background' as const,
        purpose: 'agent.turn',
      };
      facade.applyActiveToolsToAgentForTurn(
        message,
        'research',
        'background',
        correlation,
        { intent: 'ops' },
      );
      const notify = facade.getActiveTurnTools().find(tool => tool.name === 'notify')!;
      const params = {
        action: 'initiate_companion',
        contact_id: 'peer-contact-b',
        initiation_permit: '44444444-4444-4444-8444-444444444444',
      };

      const denied = await runWithRequestContext({
        ...correlation,
        requestId: 'request-forged',
      }, () => notify.execute('call-forged', params));
      expect(denied).toMatchObject({ details: { isError: true } });
      expect(execute).not.toHaveBeenCalled();

      await runWithRequestContext(correlation, () => notify.execute('call-exact', params));
      expect(execute).toHaveBeenCalledOnce();

      grantedTokens.length = 0;
      const revoked = await runWithRequestContext(
        correlation,
        () => notify.execute('call-revoked', params),
      );
      expect(revoked).toMatchObject({ details: { isError: true } });
      expect(execute).toHaveBeenCalledOnce();
    });
  });

  it('keeps catalog, tool_search, toolset describe, and direct calls inside the companion lane', async () => {
    const externalDispatch = vi.fn(async () => ({
      content: [{ type: 'text', text: 'external dispatched' }],
      details: {},
    }));
    const { facade } = createFacade(null, [
      'external.companion',
      'external.discord',
      'external.email',
      'external.web',
    ]);
    facade.registerTool(withCapabilityRequirement(
      makeTool('notify', externalDispatch),
      params => params.target_kind === 'companion' ? 'external.companion' : 'external.web',
    ), 'extended');
    const message = makeCandidateMessage();

    await facade.runWithIcpAutonomyCandidateNotifyScope(message, async () => {
      const correlation = {
        turnId: 'turn-candidate-catalog',
        requestId: 'request-candidate-catalog',
        channelId: message.channelId,
        callType: 'background' as const,
        purpose: 'agent.turn',
      };
      facade.applyActiveToolsToAgentForTurn(
        message,
        'research',
        'background',
        correlation,
        { intent: 'ops' },
      );

      const catalogNotify = facade.getToolCatalog().extended.find(tool => tool.name === 'notify')!;
      expect(Object.keys(fromAny<{ properties: Record<string, unknown> }>(catalogNotify.parameters).properties).sort()).toEqual([
        'action',
        'contact_id',
        'initiation_permit',
      ]);
      const candidateDescription = getCanonicalToolSurfaceDescription('notify', 'companion_candidate');
      expect(catalogNotify.description).toBe(candidateDescription);

      const searchResult = await facade.createToolSearchTool().execute(
        'call-search-notify',
        { query: 'notify' },
      );
      const searchMatch = (searchResult.details as {
        toolSearch?: { matches?: Array<{ description?: string }> };
      }).toolSearch?.matches?.[0];
      expect(searchMatch?.description).toBe(candidateDescription);

      const describeResult = await facade.createToolsetTool().execute(
        'call-describe-notify',
        { action: 'describe', tool: 'notify' },
      );
      const describedPayload = JSON.parse(describeResult.content[0]?.text ?? '{}') as {
        tools?: Array<{
          description?: string;
          schema?: { actions?: Array<{ name?: string }>; requiredParameters?: string[] };
        }>;
      };
      expect(describedPayload.tools?.[0]?.description).toBe(candidateDescription);
      expect(describedPayload.tools?.[0]?.schema?.actions?.map(action => action.name)).toEqual(['initiate_companion']);
      expect(describedPayload.tools?.[0]?.schema?.requiredParameters).toEqual([
        'action',
        'contact_id',
        'initiation_permit',
      ]);

      const activeNotify = facade.getActiveTurnTools().find(tool => tool.name === 'notify')!;
      for (const params of [
        {
          action: 'send',
          target_kind: 'external',
          message: 'escape',
          delivery_channel: 'discord',
          delivery_target: 'operator-channel',
        },
        { action: 'brief', message: 'escape' },
        {
          action: 'approval_request',
          approval_id: 'approval-1',
          approval_method: 'runtime.restart',
          approval_action: 'restart',
          approval_scope: 'system',
          approval_reason: 'escape',
        },
      ]) {
        const result = await runWithRequestContext(
          correlation,
          () => activeNotify.execute('call-candidate-escape', params),
        );
        expect(result).toMatchObject({ details: { isError: true } });
      }
      expect(externalDispatch).not.toHaveBeenCalled();
    });
  });

  it('exposes exactly candidate notify and blocks pinned, builtin, and toolset escape paths', async () => {
    const notifyDispatch = vi.fn(async () => ({ content: [{ type: 'text', text: 'notify sent' }], details: {} }));
    const webDispatch = vi.fn(async () => ({ content: [{ type: 'text', text: 'web sent' }], details: {} }));
    const discordDispatch = vi.fn(async () => ({ content: [{ type: 'text', text: 'discord sent' }], details: {} }));
    const emailDispatch = vi.fn(async () => ({ content: [{ type: 'text', text: 'email sent' }], details: {} }));
    const builtinExecute = vi.fn(async () => ({ content: [{ type: 'text', text: 'builtin ran' }], details: {} }));
    const persistPromotedExtendedTools = vi.fn();
    const config: Partial<SubstrateConfig> = {
      promotedExtendedTools: ['discord_send'],
      runtimeHooks: { persistPromotedExtendedTools } as never,
    };
    const { facade, agent } = createFacade(null, [
      'external.companion',
      'external.discord',
      'external.email',
      'external.web',
    ], config);
    const toolset = facade.createToolsetTool();
    const builtin = withCapabilityRequirement(makeTool('builtin_plugin', builtinExecute), NO_CAPABILITY_REQUIREMENT);
    const notify = withCapabilityRequirement(makeTool('notify', notifyDispatch), 'external.companion');
    const externalWeb = withCapabilityRequirement(makeTool('external_web', webDispatch), 'external.web');
    const discord = withCapabilityRequirement(makeTool('discord_send', discordDispatch), 'external.discord');
    const email = withCapabilityRequirement(makeTool('email_send', emailDispatch), 'external.email');
    facade.registerTool(toolset, 'core');
    facade.registerTool(builtin, 'core');
    facade.registerTool(notify, 'extended');
    facade.registerTool(externalWeb, 'extended');
    facade.registerTool(discord, 'extended');
    facade.registerTool(email, 'extended');
    const captured = Object.fromEntries([
      ...facade.getToolCatalog().core,
      ...facade.getToolCatalog().extended,
    ].map(tool => [tool.name, tool] as const));
    const before = {
      promoted: [...facade.getPromotedExtendedTools()],
      agentTools: (agent.state.tools as Array<{ name: string }>).map(tool => tool.name),
      lastSnapshot: facade.getAdaptiveToolRuntimeState().lastSnapshot,
    };
    const message = makeCandidateMessage();
    const correlation = {
      turnId: 'turn-candidate-exact-surface',
      requestId: 'request-candidate-exact-surface',
      channelId: message.channelId,
      callType: 'background' as const,
      purpose: 'agent.turn',
    };

    await facade.runWithIcpAutonomyCandidateNotifyScope(message, async () => {
      facade.applyActiveToolsToAgentForTurn(
        message,
        'research',
        'background',
        correlation,
        { intent: 'ops' },
      );

      expect(facade.getActiveTurnTools().map(tool => tool.name)).toEqual(['notify']);
      expect([
        ...facade.getToolCatalog().core,
        ...facade.getToolCatalog().extended,
      ].map(tool => tool.name)).toEqual(['notify']);
      expect(facade.getToolCatalogSnapshot().tools.map(tool => tool.name)).toEqual(['notify']);
      expect(facade.getAdaptiveToolRuntimeState()).toMatchObject({
        coreTools: [],
        extendedTools: ['notify'],
        promotedToolsConfigured: [],
        promotedToolsActive: [],
        activeTools: [{ toolName: 'notify', source: 'extended' }],
      });

      const search = await facade.createToolSearchTool().execute('candidate-search', { query: 'external notify' });
      expect(JSON.stringify(search)).toContain('notify');
      expect(JSON.stringify(search)).not.toMatch(/external_web|discord_send|email_send|builtin_plugin/);
      const describeNotify = await facade.createToolsetTool().execute(
        'candidate-describe-notify',
        { action: 'describe', tool: 'notify' },
      );
      expect(JSON.stringify(describeNotify)).toContain('initiation_permit');
      const describeWeb = await facade.createToolsetTool().execute(
        'candidate-describe-web',
        { action: 'describe', tool: 'external_web' },
      );
      expect(JSON.stringify(describeWeb)).not.toContain('external_web description');

      const manipulatedToolset = facade.createToolsetTool();
      for (const params of [
        { action: 'list' },
        { action: 'suggest', intent: 'use external web' },
        { action: 'pin', tool: 'email_send' },
        { action: 'unpin', tool: 'discord_send' },
      ]) {
        const result = await manipulatedToolset.execute('candidate-toolset-escape', params);
        expect(result).toMatchObject({ details: { isError: true } });
      }
      await expect(captured.toolset!.execute(
        'candidate-captured-toolset-escape',
        { action: 'pin', tool: 'external_web' },
      )).resolves.toMatchObject({ details: { isError: true } });
      await expect(facade.addPromotedExtendedTool('email_send')).resolves.toMatchObject({
        ok: false,
        changed: false,
        errorCode: 'capability_denied',
      });
      expect(facade.setPromotedExtendedTools(['email_send'])).toEqual([]);
      expect(await facade.persistPromotedExtendedTools(['email_send']))
        .toContain('cannot mutate or widen');

      for (const [name, params] of [
        ['builtin_plugin', {}],
        ['external_web', { action: 'dispatch' }],
        ['discord_send', { action: 'send' }],
        ['email_send', { action: 'send' }],
        ['notify', {
          action: 'send',
          target_kind: 'companion',
          contact_id: 'peer-contact-b',
          initiation_permit: '44444444-4444-4444-8444-444444444444',
        }],
      ] as const) {
        const result = await runWithRequestContext(
          correlation,
          () => captured[name]!.execute(`candidate-direct-${name}`, params),
        );
        expect(result).toMatchObject({ details: { isError: true } });
      }
    });

    expect(notifyDispatch).not.toHaveBeenCalled();
    expect(webDispatch).not.toHaveBeenCalled();
    expect(discordDispatch).not.toHaveBeenCalled();
    expect(emailDispatch).not.toHaveBeenCalled();
    expect(builtinExecute).not.toHaveBeenCalled();
    expect(persistPromotedExtendedTools).not.toHaveBeenCalled();
    expect({
      promoted: [...facade.getPromotedExtendedTools()],
      agentTools: (agent.state.tools as Array<{ name: string }>).map(tool => tool.name),
      lastSnapshot: facade.getAdaptiveToolRuntimeState().lastSnapshot,
    }).toEqual(before);
    expect(facade.getActiveTurnTools().map(tool => tool.name)).not.toContain('notify');
  });

  it('refuses trusted candidate scope when live capability policy denies the tool', async () => {
    const { facade } = createFacade(null, []);
    facade.registerTool(withCapabilityRequirement(
      makeTool('notify'),
      'external.companion',
    ), 'extended');

    await expect(facade.runWithIcpAutonomyCandidateNotifyScope(
      makeCandidateMessage(),
      async () => undefined,
    )).rejects.toThrow('not capability authorized');
    expect(facade.getActiveTurnTools()).toEqual([]);
  });

  it('clears cancelled candidate scopes without leaving an exact-surface grant behind', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text', text: 'queued' }], details: {} }));
    const { facade } = createFacade();
    facade.registerTool(withCapabilityRequirement(
      makeTool('notify', execute),
      'external.companion',
    ), 'extended');
    const message = makeCandidateMessage();
    const correlation = {
      turnId: 'turn-live-overlay',
      requestId: 'request-live-overlay',
      channelId: message.channelId,
      callType: 'background' as const,
      purpose: 'agent.turn',
    };

    await expect(facade.runWithIcpAutonomyCandidateNotifyScope(message, async () => {
      facade.applyActiveToolsToAgentForTurn(
        message,
        'research',
        'background',
        correlation,
        { intent: 'ops' },
      );
      expect(facade.getActiveTurnTools().map(tool => tool.name)).toEqual(['notify']);
      expect(execute).not.toHaveBeenCalled();
      throw new DOMException('candidate cancelled', 'AbortError');
    })).rejects.toThrow('candidate cancelled');

    expect(facade.getActiveTurnTools().map(tool => tool.name)).not.toContain('notify');
    expect(facade.getAdaptiveToolRuntimeState().activeTools).toContainEqual(
      expect.objectContaining({ toolName: 'notify', source: 'extended' }),
    );
  });

  it('rejects candidate notify execution inherited by detached work after scope cleanup', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text', text: 'queued' }], details: {} }));
    const { facade } = createFacade();
    facade.registerTool(withCapabilityRequirement(
      makeTool('notify', execute),
      'external.companion',
    ), 'extended');
    const message = makeCandidateMessage();
    const correlation = {
      turnId: 'turn-detached-candidate-notify',
      requestId: 'request-detached-candidate-notify',
      channelId: message.channelId,
      callType: 'background' as const,
      purpose: 'agent.turn',
    };
    let releaseDetached!: () => void;
    const detachedRelease = new Promise<void>((resolve) => {
      releaseDetached = resolve;
    });
    let detachedResult!: Promise<unknown>;

    await facade.runWithIcpAutonomyCandidateNotifyScope(message, async () => {
      facade.applyActiveToolsToAgentForTurn(
        message,
        'research',
        'background',
        correlation,
        { intent: 'ops' },
      );
      const notify = facade.getActiveTurnTools().find(tool => tool.name === 'notify')!;
      detachedResult = (async () => {
        await detachedRelease;
        const result = await runWithRequestContext(correlation, () => notify.execute(
          'call-detached-candidate-notify',
          {
            action: 'send',
            target_kind: 'companion',
            contact_id: 'peer-contact-b',
            initiation_permit: '44444444-4444-4444-8444-444444444444',
          },
        ));
        return {
          activeToolNames: facade.getActiveTurnTools().map(tool => tool.name),
          catalogToolNames: [
            ...facade.getToolCatalog().core,
            ...facade.getToolCatalog().extended,
          ].map(tool => tool.name),
          result,
        };
      })();
    });

    releaseDetached();
    await expect(detachedResult).resolves.toMatchObject({
      activeToolNames: [],
      catalogToolNames: [],
      result: { details: { isError: true } },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('fails startup validation for an unclassified executable tool', () => {
    const { facade } = createFacade(null);
    facade.registerTool(makeTool('unclassified_plugin_tool'), 'extended');

    expect(() => facade.validateToolWiring('gateway')).toThrow(
      'Tool "unclassified_plugin_tool" has no declared capability policy',
    );
  });

  it('accepts an explicitly reviewed no-capability policy', () => {
    const { facade } = createFacade(null);
    const tool = withCapabilityRequirement(
      makeTool('reviewed_unrestricted_tool'),
      NO_CAPABILITY_REQUIREMENT,
    );
    facade.registerTool(tool, 'extended');

    expect(() => facade.validateToolWiring('gateway')).not.toThrow();
  });

  it('rejects high-risk retired first-party aliases at the model-facing registration boundary', () => {
    const { facade } = createFacade(null);
    expect(() => facade.registerTool(makeTool('fs_read'), 'core')).toThrow(
      'core tool registration includes retired first-party tool aliases: fs_read->file_editor',
    );
    expect(() => facade.registerTool(makeTool('session_new'), 'core')).toThrow(
      'core tool registration includes retired first-party tool aliases: session_new->session',
    );
    // The retired media name can never re-enter the model-facing surface.
    expect(() => facade.registerTool(makeTool('media'), 'core')).toThrow(
      'core tool registration includes retired first-party tool aliases: media->generate_image',
    );
    expect(() => facade.registerTool(makeTool('selfie_create'), 'core')).not.toThrow();
  });

  it('rejects retired split-surface aliases with live factories that the narrow drift guard omitted (as1wr)', () => {
    const { facade } = createFacade(null);
    // These four names each carry a live exported factory (createMemoryWriteTool,
    // createScratchpadReadTool, createContactListTool, createContactLookupTool)
    // and are declared exposure:'retired', but the hand-typed model-facing drift
    // guard list omitted them. A single registerTool(createMemoryWriteTool(...))
    // would have re-exposed a split surface Law 33 forbids, uncaught. The funnel
    // now runs the comprehensive registry-derived guard, so each throws.
    for (const alias of ['memory_write', 'scratchpad_read', 'contact_list', 'contact_lookup']) {
      expect(() => facade.registerTool(makeTool(alias), 'core'), alias).toThrow(
        `core tool registration includes retired first-party tool aliases: ${alias}->`,
      );
    }
  });

  it('automatically enforces every exposure:retired split surface at registration (no drifting hand-typed list, as1wr)', () => {
    // The registration guard derives its rejection set from the registry's own
    // exposure:'retired' declarations, so a newly retired split surface is
    // enforced with no second hand-typed list to keep in sync. Every such alias
    // without a charter exception must be rejected by the registration funnel.
    const retiredSplitSurfaces = listRetiredToolAliases()
      .filter(alias => alias.exposure === 'retired' && !alias.charterException);
    expect(retiredSplitSurfaces.length).toBeGreaterThan(0);
    for (const alias of retiredSplitSurfaces) {
      const { facade } = createFacade(null);
      expect(() => facade.registerTool(makeTool(alias.alias), 'extended'), alias.alias).toThrow(
        `extended tool registration includes retired first-party tool aliases: ${alias.alias}->${alias.canonicalName}`,
      );
    }
  });

  it('presents social/expressive tools before admin and boundary tools', () => {
    const { facade, agent, correlation } = createFacade(null);
    facade.registerTool(makeTool('system'), 'core');
    facade.registerTool(makeTool('file_editor'), 'core');
    facade.registerTool(makeTool('memory'), 'core');
    facade.registerTool(makeTool('generate_image'), 'core');
    facade.registerTool(makeTool('contact'), 'core');
    facade.registerTool(makeTool('selfie_create'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-ordering-1',
      channelId: 'discord:general',
      channelType: 'discord',
      authorId: 'primary-user',
      authorName: 'Primary User',
      content: 'hey there',
      timestamp: new Date('2026-04-23T12:00:00Z'),
    } as never, undefined, 'chat', correlation, { intent: null });

    const tools = agent.state.tools;
    expect(tools.map(tool => tool.name)).toEqual([
      'memory',
      'contact',
      'selfie_create',
      'generate_image',
      'file_editor',
      'system',
    ]);
  });

  it('rejects widened drift-guard aliases for concerns, north_star, and lifecycle', () => {
    const { facade } = createFacade(null);
    expect(() => facade.registerTool(makeTool('create_concern'), 'core')).toThrow(
      'core tool registration includes retired first-party tool aliases: create_concern->concerns',
    );
    expect(() => facade.registerTool(makeTool('list_concerns'), 'core')).toThrow(
      'core tool registration includes retired first-party tool aliases: list_concerns->concerns',
    );
    expect(() => facade.registerTool(makeTool('resolve_concern'), 'core')).toThrow(
      'core tool registration includes retired first-party tool aliases: resolve_concern->concerns',
    );
    for (const alias of [
      'north_star_list',
      'north_star_create',
      'north_star_update',
      'north_star_delete',
      'north_star_reorder',
    ]) {
      expect(() => facade.registerTool(makeTool(alias), 'extended')).toThrow(
        `extended tool registration includes retired first-party tool aliases: ${alias}->north_star`,
      );
    }
    expect(() => facade.registerTool(makeTool('self_restart'), 'core')).toThrow(
      'core tool registration includes retired first-party tool aliases: self_restart->system',
    );
    expect(() => facade.registerTool(makeTool('self_rebuild'), 'core')).toThrow(
      'core tool registration includes retired first-party tool aliases: self_rebuild->system',
    );
  });

  it('keeps all registered core tools active for reflection turns', () => {
    const { facade, agent, emitTelemetry, correlation } = createFacade('reflection');
    facade.registerTool(makeTool('identity'), 'core');
    facade.registerTool(makeTool('system'), 'core');
    facade.registerTool(makeTool('self_status'), 'core');
    facade.registerTool(makeTool('session'), 'core');
    facade.registerTool(makeTool('memory'), 'core');
    facade.registerTool(makeTool('contact'), 'core');
    facade.registerTool(makeTool('subagent'), 'core');
    facade.registerTool(makeTool('analysis_workbench'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-1',
      channelId: 'internal:reflection:test',
      channelType: 'api',
      authorId: 'runtime',
      authorName: 'Runtime',
      content: 'reflect',
      timestamp: new Date('2026-04-23T12:00:00Z'),
    }, 'reflection', 'background', correlation, { intent: null });

    const tools = agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>;
    expect(tools.map(tool => tool.name)).toEqual([
      'memory',
      'contact',
      'session',
      'identity',
      'analysis_workbench',
      'subagent',
      'self_status',
      'system',
    ]);

    const skippedEvents = emitTelemetry.mock.calls
      .filter(([eventName]) => eventName === 'agent.tools.core_guardrail.skipped');
    expect(skippedEvents).toEqual([]);
  });

  it('lets daily reflection recall, write memories, and use analysis_workbench', async () => {
    const memoryExecute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'cross-tier companion memory evidence' }],
      details: {},
    }));
    const sessionExecute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'same-day session evidence' }],
      details: {},
    }));
    const workbenchExecute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'workbench result' }],
      details: {},
    }));
    const { facade, agent, emitTelemetry, correlation } = createFacade('reflection', ['repl.execute']);
    facade.registerTool(makeTool('memory', memoryExecute), 'core');
    facade.registerTool(makeTool('session', sessionExecute), 'core');
    facade.registerTool(makeTool('analysis_workbench', workbenchExecute), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-reflection-worker-1',
      channelId: 'internal:reflection:daily-review',
      channelType: 'api',
      authorId: 'scheduler',
      authorName: 'Daily Reflection',
      content: 'I need to gather evidence about today. Use analysis_workbench before reflecting.',
      routing: {
        workerExecution: createWorkerExecutionPolicy(WHISPER_WORKER_LANE),
        reflectionTurn: {
          schemaVersion: 1,
          stage: 'tool_grounding',
          templateId: 'daily-review',
          mode: 'deliberation',
        },
      },
      timestamp: new Date('2026-04-23T12:00:00Z'),
    }, 'reflection', 'background', correlation, { intent: 'reflection' });

    const tools = agent.state.tools;
    expect(tools.map(tool => tool.name)).toEqual(['memory', 'session', 'analysis_workbench']);
    for (const [toolCallId, params] of [
      ['memory-recall-1', { action: 'search', query: 'today' }],
      ['episode-recall-1', { action: 'episode_search', query: 'recovery plan' }],
      ['episode-timeline-1', { action: 'timeline', from: '2026-04-22', to: '2026-04-23' }],
      ['episode-get-1', { action: 'get', episodeId: 'episode-1' }],
    ] as const) {
      await tools.find(tool => tool.name === 'memory')?.execute(toolCallId, params);
    }
    await tools.find(tool => tool.name === 'session')?.execute('session-recall-1', {
      action: 'search',
      query: 'today',
    });
    const mutation = await tools.find(tool => tool.name === 'memory')?.execute(
      'memory-write-1',
      { action: 'write', text: 'a reflection memory' },
    );
    expect(memoryExecute).toHaveBeenCalledTimes(5);
    expect(memoryExecute.mock.calls.map(([, params]) => params)).toEqual([
      { action: 'search', query: 'today' },
      { action: 'episode_search', query: 'recovery plan' },
      { action: 'timeline', from: '2026-04-22', to: '2026-04-23' },
      { action: 'get', episodeId: 'episode-1' },
      { action: 'write', text: 'a reflection memory' },
    ]);
    expect(sessionExecute).toHaveBeenCalledOnce();
    await tools.find(tool => tool.name === 'analysis_workbench')?.execute('reflection-analysis', {});
    expect(workbenchExecute).toHaveBeenCalledOnce();
    expect(mutation?.details).not.toMatchObject({ isError: true });
    expect(emitTelemetry.mock.calls.filter(([name]) => name === 'agent.tools.core_guardrail.skipped')).toEqual([]);
  });

  it.each(['heartbeat', 'maintenance'] as const)(
    'applies the explicit maintenance allowlist to authorized core and extended tools on %s turns',
    (taskKind) => {
      const grantedTokens = [
        'external.companion',
        'external.discord',
        'external.email',
        'external.web',
        'git.read',
        'git.write',
        'issue.read',
        'issue.write',
        'issue.close',
        'repl.execute',
        'world.read',
        'world.control',
      ];
      const { facade, agent, emitTelemetry, correlation } = createFacade(taskKind, grantedTokens);
      facade.registerTool(makeTool('identity'), 'core');
      facade.registerTool(makeTool('self_status'), 'core');
      for (const toolName of ['repo', 'shell', 'beads', 'notify', 'world']) {
        facade.registerTool(makeTool(toolName), 'extended');
      }

      facade.applyActiveToolsToAgentForTurn({
        id: `msg-${taskKind}-source-agnostic`,
        channelId: `internal:${taskKind}`,
        channelType: 'api',
        authorId: 'runtime',
        authorName: 'Runtime',
        content: taskKind,
        timestamp: new Date('2026-07-15T11:00:00Z'),
      }, taskKind, 'background', correlation, { intent: 'ops' });

      const activeNames = (agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>)
        .map(tool => tool.name);
      expect(activeNames).toEqual(expect.arrayContaining(['identity', 'self_status']));
      expect(activeNames).not.toEqual(expect.arrayContaining(['repo', 'shell', 'beads', 'notify', 'world']));

      const snapshot = emitTelemetry.mock.calls.find(
        ([eventName]) => eventName === 'agent.tools.adaptive.snapshot',
      )?.[1];
      expect(snapshot).toMatchObject({
        tools: expect.arrayContaining([
          { toolName: 'identity', source: 'core' },
          { toolName: 'self_status', source: 'core' },
        ]),
        counts: { core: 2, extended: 0, total: 2 },
      });

      const skipped = emitTelemetry.mock.calls
        .filter(([eventName]) => eventName === 'agent.tools.core_guardrail.skipped')
        .map(([, payload]) => payload);
      for (const toolName of ['repo', 'shell', 'beads', 'notify', 'world']) {
        expect(skipped).toContainEqual(expect.objectContaining({
          toolName,
          source: 'extended',
          taskKind,
          reason: 'maintenance_turn_allowlist',
        }));
      }
    },
  );

  it('keeps expressive image tools available on heartbeat turns (psfn img2)', () => {
    const { facade, agent, correlation } = createFacade('heartbeat');
    facade.registerTool(makeTool('selfie_create'), 'core');
    facade.registerTool(makeTool('generate_image'), 'core');
    facade.registerTool(makeTool('subagent'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-hb-expressive',
      channelId: 'internal:heartbeat',
      channelType: 'api',
      authorId: 'runtime',
      authorName: 'Runtime',
      content: 'heartbeat',
      timestamp: new Date('2026-04-23T12:00:00Z'),
    }, 'heartbeat', 'background', correlation, { intent: null });

    const names = (agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>).map(t => t.name);
    // Expressive tools survive the heartbeat self-directed turn; non-allowlisted
    // core tools (subagent) are still dropped.
    expect(names).toContain('selfie_create');
    expect(names).toContain('generate_image');
    expect(names).not.toContain('subagent');
  });

  it('keeps expressive image tools available during private reflection', () => {
    const { facade, agent, correlation } = createFacade('reflection');
    facade.registerTool(makeTool('selfie_create'), 'core');
    facade.registerTool(makeTool('generate_image'), 'core');
    facade.registerTool(makeTool('self_status'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-refl-expressive',
      channelId: 'internal:reflection:test',
      channelType: 'api',
      authorId: 'runtime',
      authorName: 'Runtime',
      content: 'reflect',
      timestamp: new Date('2026-04-23T12:00:00Z'),
    }, 'reflection', 'background', correlation, { intent: null });

    const names = (agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>).map(t => t.name);
    // Private reflection has the full configured creative tool surface.
    expect(names).toContain('selfie_create');
    expect(names).toContain('generate_image');
    expect(names).toContain('self_status');
  });

  it('allows direct analysis_workbench use from a parent turn', () => {
    const { facade, agent, emitTelemetry, correlation } = createFacade(null);
    facade.registerTool(makeTool('identity'), 'core');
    facade.registerTool(makeTool('system'), 'core');
    facade.registerTool(makeTool('session'), 'core');
    facade.registerTool(makeTool('contact'), 'core');
    facade.registerTool(makeTool('subagent'), 'core');
    facade.registerTool(makeTool('analysis_workbench'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-2',
      channelId: 'ch-1',
      channelType: 'api',
      authorId: 'user-1',
      authorName: 'User',
      content: 'hello',
      timestamp: new Date('2026-04-23T12:00:00Z'),
    }, undefined, 'chat', correlation, { intent: null });

    const tools = agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>;
    expect(tools.map(tool => tool.name)).toEqual([
      'contact',
      'session',
      'identity',
      'analysis_workbench',
      'subagent',
      'system',
    ]);
    expect(emitTelemetry).not.toHaveBeenCalledWith(
      'agent.tools.core_guardrail.skipped',
      expect.objectContaining({
        toolName: 'analysis_workbench',
        reason: 'analysis_workbench_worker_context_required',
        recommendation: 'delegate_large_evidence_analysis_to_subagent_or_shard',
      }),
    );
  });

  it('removes analysis_workbench from routine memory-intent concern turns', () => {
    const { facade, agent, emitTelemetry, correlation } = createFacade(null);
    facade.registerTool(makeTool('orient'), 'core');
    facade.registerTool(makeTool('memory'), 'core');
    facade.registerTool(makeTool('analysis_workbench'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-concern-1',
      channelId: 'api:routine-concern',
      channelType: 'api',
      authorId: 'user-1',
      authorName: 'User',
      content: 'Use orient to create_concern, list_concerns, resolve_concern, and list_concerns again.',
      timestamp: new Date('2026-04-23T12:00:00Z'),
    }, undefined, 'chat', correlation, { intent: 'memory' });

    const tools = agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>;
    expect(tools.map(tool => tool.name)).toEqual(['memory', 'orient']);
    expect(emitTelemetry).toHaveBeenCalledWith(
      'agent.tools.core_guardrail.skipped',
      expect.objectContaining({
        toolName: 'analysis_workbench',
        intent: 'memory',
        reason: 'routine_intent_direct_tool_path',
      }),
    );
  });

  it('removes analysis_workbench from internal maintenance turns', () => {
    const { facade, agent, emitTelemetry, correlation } = createFacade('maintenance');
    facade.registerTool(makeTool('identity'), 'core');
    facade.registerTool(makeTool('system'), 'core');
    facade.registerTool(makeTool('session'), 'core');
    facade.registerTool(makeTool('analysis_workbench'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-maintenance-1',
      channelId: 'internal:maintenance',
      channelType: 'api',
      authorId: 'runtime',
      authorName: 'Maintenance',
      content: 'routine maintenance',
      timestamp: new Date('2026-04-23T12:00:00Z'),
    }, 'maintenance', 'background', correlation, { intent: null });

    const tools = agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>;
    expect(tools.map(tool => tool.name)).toEqual(['session', 'identity', 'system']);
    expect(emitTelemetry).toHaveBeenCalledWith(
      'agent.tools.core_guardrail.skipped',
      expect.objectContaining({
        toolName: 'analysis_workbench',
        taskKind: 'maintenance',
        reason: 'maintenance_turn_allowlist',
      }),
    );
  });

  it('allows direct analysis_workbench use for explicit large-evidence parent turns', () => {
    const { facade, agent, emitTelemetry, correlation } = createFacade(null);
    facade.registerTool(makeTool('session'), 'core');
    facade.registerTool(makeTool('analysis_workbench'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-large-evidence-1',
      channelId: 'api:analysis',
      channelType: 'api',
      authorId: 'user-1',
      authorName: 'User',
      content: 'Analyze this large transcript and evidence set.',
      timestamp: new Date('2026-04-23T12:00:00Z'),
    }, undefined, 'chat', correlation, { intent: 'memory' });

    const tools = agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>;
    expect(tools.map(tool => tool.name)).toEqual(['session', 'analysis_workbench']);
    expect(emitTelemetry).not.toHaveBeenCalledWith(
      'agent.tools.core_guardrail.skipped',
      expect.objectContaining({
        toolName: 'analysis_workbench',
        intent: 'memory',
        reason: 'analysis_workbench_worker_context_required',
      }),
    );
  });

  it('makes analysis_workbench eligible when a parsed attachment carries large evidence', () => {
    const { facade, agent, emitTelemetry, correlation } = createFacade(null);
    facade.registerTool(makeTool('session'), 'core');
    facade.registerTool(makeTool('analysis_workbench'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-parsed-attachment-1',
      channelId: 'discord:analysis',
      channelType: 'discord',
      authorId: 'user-1',
      authorName: 'User',
      content: 'Please examine the attachment.',
      attachments: [{
        url: 'https://cdn.example.invalid/evidence.md',
        contentType: 'text/markdown',
        name: 'evidence.md',
        parsedTextPath: 'downloads/parsed/evidence.md',
      }],
      timestamp: new Date('2026-04-23T12:00:00Z'),
    }, undefined, 'chat', correlation, { intent: 'memory' });

    const tools = agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>;
    expect(tools.map(tool => tool.name)).toEqual(['session', 'analysis_workbench']);
    expect(emitTelemetry).not.toHaveBeenCalledWith(
      'agent.tools.core_guardrail.skipped',
      expect.objectContaining({
        toolName: 'analysis_workbench',
        reason: 'routine_intent_direct_tool_path',
      }),
    );
  });

  it('keeps analysis_workbench available inside worker contexts', () => {
    const { facade, agent, emitTelemetry, correlation } = createFacade(null);
    facade.registerTool(makeTool('session'), 'core');
    facade.registerTool(makeTool('analysis_workbench'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-worker-large-evidence-1',
      channelId: 'subagent:analysis',
      channelType: 'api',
      authorId: 'system:subagent-task',
      authorName: 'Subagent Task',
      content: 'Analyze this large transcript and evidence set.',
      routing: {
        workerExecution: createWorkerExecutionPolicy(SUBAGENT_WORKER_LANE),
      },
      timestamp: new Date('2026-04-23T12:00:00Z'),
    }, undefined, 'background', correlation, { intent: 'memory' });

    const tools = agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>;
    expect(tools.map(tool => tool.name)).toEqual(['session', 'analysis_workbench']);
    expect(emitTelemetry).not.toHaveBeenCalledWith(
      'agent.tools.core_guardrail.skipped',
      expect.objectContaining({
        toolName: 'analysis_workbench',
        reason: 'analysis_workbench_worker_context_required',
      }),
    );
  });

  it('removes visual tools from audio-only satellite turns', () => {
    const { facade, agent, emitTelemetry, correlation } = createFacade(null);
    facade.registerTool(makeTool('session'), 'core');
    facade.registerTool(makeTool('generate_image'), 'core');
    facade.registerTool(makeTool('selfie_create'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-audio-satellite-1',
      channelId: 'satellite:voice-pi:kitchen',
      channelType: 'api',
      authorId: 'primary-user',
      authorName: 'Primary User',
      content: 'talk with me',
      routing: {
        source: 'satellite',
        satellite: {
          schemaVersion: 1,
          satelliteId: 'pi-voice',
          satelliteDisplayName: 'Kitchen Voice Pi',
          endpointId: 'wyoming-voice',
          endpointDisplayName: 'Wyoming Voice Endpoint',
          claimType: 'voice-pi',
          sessionId: 'kitchen',
          mobility: 'static',
          promptChannelType: 'voice_satellite',
          capabilities: {
            advertised: ['text', 'audio_input', 'speech_to_text', 'audio_output', 'text_to_speech'],
            registryMax: ['text', 'audio_input', 'speech_to_text', 'audio_output', 'text_to_speech'],
            effective: ['text', 'audio_input', 'speech_to_text', 'audio_output', 'text_to_speech'],
            policyDenied: [],
          },
          telemetryScopes: ['presence'],
          auth: {
            mode: 'api_key',
            principalId: 'api-key-test',
            certBound: false,
          },
        },
      },
      timestamp: new Date('2026-04-23T12:00:00Z'),
    }, undefined, 'chat', correlation, { intent: null });

    const tools = agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>;
    expect(tools.map(tool => tool.name)).toEqual(['session']);
    expect(emitTelemetry).toHaveBeenCalledWith(
      'agent.tools.core_guardrail.skipped',
      expect.objectContaining({
        toolName: 'generate_image',
        satelliteId: 'pi-voice',
        reason: 'satellite_capability_denied',
      }),
    );
    expect(emitTelemetry).toHaveBeenCalledWith(
      'agent.tools.core_guardrail.skipped',
      expect.objectContaining({
        toolName: 'selfie_create',
        satelliteId: 'pi-voice',
        reason: 'satellite_capability_denied',
      }),
    );
  });

  it('denies disallowed maintenance-turn core tool actions and emits audit telemetry', async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: 'text', text: 'identity ok' }],
      details: {},
    }));
    const { facade, agent, emitTelemetry, correlation } = createFacade('heartbeat');
    facade.registerTool(makeTool('identity', execute), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-3',
      channelId: 'internal:heartbeat',
      channelType: 'api',
      authorId: 'runtime',
      authorName: 'Heartbeat',
      content: 'tick',
      timestamp: new Date('2026-04-23T12:00:00Z'),
    }, 'heartbeat', 'background', correlation, { intent: null });

    const tools = agent.setTools.mock.calls.at(-1)?.[0] as AgentTool<any>[];
    const identityTool = tools.find(tool => tool.name === 'identity');
    expect(identityTool).toBeDefined();

    const denied = await identityTool!.execute('call-denied', {
      action: 'update_layer',
      layer_id: 'runtime.main',
      content: 'mutate',
    });
    expect(execute).not.toHaveBeenCalled();
    expect(denied.details).toMatchObject({
      isError: true,
      errorClass: 'permission_denied',
      retryHint: 'operator_escalation',
      retryable: false,
      companionMessage: expect.stringContaining('read-only introspection'),
    });
    expect(fromAny<{ rawDiagnostic: string }>(denied.details).rawDiagnostic).toContain('maintenance_turn_allowlist');
    expect(denied.content[0]).toMatchObject({
      type: 'text',
    });
    expect((denied.content[0] as { text?: string }).text).toContain('read-only introspection');
    expect(emitTelemetry).toHaveBeenCalledWith(
      'agent.tools.core_guardrail.denied',
      expect.objectContaining({
        toolName: 'identity',
        taskKind: 'heartbeat',
        requestedAction: 'update_layer',
        reason: 'maintenance_turn_allowlist',
      }),
    );

    const allowed = await identityTool!.execute('call-allowed', {
      action: 'history',
      layer_id: 'runtime.main',
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(allowed).toMatchObject({
      content: [{ type: 'text', text: 'identity ok' }],
    });
  });

  it('keeps capability self-inspection available during maintenance turns', async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: 'text', text: 'capability grant ok' }],
      details: {},
    }));
    const { facade, agent, correlation } = createFacade('reflection', []);
    facade.registerTool(makeTool('self_status', execute), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-capability-self-inspection',
      channelId: 'internal:reflection:test',
      channelType: 'api',
      authorId: 'runtime',
      authorName: 'Runtime',
      content: 'inspect current capability grant',
      timestamp: new Date('2026-07-30T12:00:00Z'),
    }, 'reflection', 'background', correlation, { intent: 'reflection' });

    const tools = agent.setTools.mock.calls.at(-1)?.[0] as AgentTool<any>[];
    const selfStatusTool = tools.find(tool => tool.name === 'self_status');
    expect(selfStatusTool).toBeDefined();

    const result = await selfStatusTool!.execute('call-capabilities', {
      action: 'capabilities',
    });

    expect(execute).toHaveBeenCalledWith(
      'call-capabilities',
      { action: 'capabilities' },
      undefined,
    );
    expect(result.content).toEqual([{ type: 'text', text: 'capability grant ok' }]);
  });

  it('keeps analysis_workbench available on internal:free-time turns despite ops intent classification (bo1e0)', () => {
    const { facade, agent, correlation } = createFacade(null);
    facade.registerTool(makeTool('journal'), 'core');
    facade.registerTool(makeTool('analysis_workbench'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-free-time-1',
      channelId: 'internal:free-time:wandering',
      channelType: 'terminal',
      authorId: 'scheduler',
      authorName: 'Free Time',
      content: '[Free time]',
      timestamp: new Date('2026-07-30T12:00:00Z'),
    }, undefined, 'background', correlation, { intent: 'ops' });

    const names = (agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>).map(tool => tool.name);
    expect(names).toContain('journal');
    expect(names).toContain('analysis_workbench');
  });

  it('strips all tool schemas on sleeptime JSON review turns (ik47b.2)', () => {
    const { facade, agent, correlation } = createFacade('reflection');
    facade.registerTool(makeTool('memory'), 'core');
    facade.registerTool(makeTool('journal'), 'core');
    facade.registerTool(makeTool('analysis_workbench'), 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-sleeptime-review-1',
      channelId: 'internal:reflection:sleeptime-review',
      channelType: 'terminal',
      authorId: 'scheduler',
      authorName: 'Sleeptime Review',
      content: 'Return strict JSON.',
      timestamp: new Date('2026-07-30T12:00:00Z'),
    }, 'reflection', 'background', correlation, { intent: 'reflection' });

    const tools = agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>;
    expect(tools).toEqual([]);
  });

  it('asks for the disabled tools once per list, however many tools there are', () => {
    const { facade, askForDisabledTools } = createFacade(null, [], {}, ['core_3', 'extended_3']);
    for (let index = 0; index < 20; index += 1) {
      facade.registerTool(makeTool(`core_${String(index)}`), 'core');
      facade.registerTool(
        withCapabilityRequirement(makeTool(`extended_${String(index)}`), NO_CAPABILITY_REQUIREMENT),
        'extended',
      );
    }
    askForDisabledTools.mockClear();

    const catalog = facade.getToolCatalog();

    expect(catalog.core).toHaveLength(19);
    expect(catalog.extended).toHaveLength(19);
    expect(askForDisabledTools).toHaveBeenCalledTimes(2);
  });

  it('prunes per-companion disabledTools from LLM turn tools, catalog, tool_search, and toolset while enforcing execute fail-closed', async () => {
    const shellExecute = vi.fn(async () => ({
      content: [{ type: 'text', text: 'shell ran' }],
      details: {},
    }));
    const webExecute = vi.fn(async () => ({
      content: [{ type: 'text', text: 'web ran' }],
      details: {},
    }));
    const disabledSet = new Set(['shell', 'web', 'group_chat']);
    const access = {
      getTier: () => 'autonomous' as const,
      getGrantedTokens: () => new Set(['identity.read', 'memory.write', 'repl.execute', 'external.companion'] as const),
      has: () => true,
      getDisabledTools: () => disabledSet,
      isToolDisabled: (name: string) => disabledSet.has(name),
    };
    const setTools = vi.fn((_tools: AgentTool<any>[]): void => undefined);
    const agent = {
      setTools,
      state: {
        get tools(): AgentTool<any>[] {
          return setTools.mock.lastCall?.[0] ?? [];
        },
        set tools(tools: AgentTool<any>[]) {
          setTools(tools);
        },
      },
    };
    const correlation = {
      turnId: 'turn-disabled-override',
      requestId: 'req-disabled-override',
      channelId: 'discord:general',
      callType: 'chat' as const,
      purpose: 'agent.turn',
    };
    const facade = new ToolRuntimeFacade({
      config: {} as SubstrateConfig,
      agent: agent as never,
      resolveCapabilityAccess: () => access as never,
      withCapabilityGates: tools => tools.map(tool => gateToolWithCapabilities(tool, () => access as never)),
      withAdaptiveCorrelation: (_corr, purpose) => ({ purpose }),
      emitAdaptiveToolDecision: vi.fn(),
      emitTelemetry: vi.fn(),
      getActiveTurnCorrelation: () => correlation,
      getActiveTurnTaskKind: () => null,
    });

    const memoryTool = makeTool('memory');
    const webTool = makeTool('web', webExecute);
    const shellTool = makeTool('shell', shellExecute);
    const groupChatTool = withCapabilityRequirement(makeTool('group_chat'), NO_CAPABILITY_REQUIREMENT);
    facade.registerTool(memoryTool, 'core');
    facade.registerTool(webTool, 'core');
    facade.registerTool(shellTool, 'extended');
    facade.registerTool(groupChatTool, 'extended');
    const toolSearch = facade.createToolSearchTool();
    const toolset = facade.createToolsetTool();
    facade.registerTool(toolSearch, 'core');
    facade.registerTool(toolset, 'core');

    facade.applyActiveToolsToAgentForTurn({
      id: 'msg-disabled-override',
      channelId: 'discord:general',
      channelType: 'discord',
      authorId: 'user-1',
      authorName: 'User',
      content: 'run a command or browse the web',
      timestamp: new Date('2026-07-30T12:00:00Z'),
    } as never, undefined, 'chat', correlation, { intent: null });

    const activeNames = (agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>).map(t => t.name);
    expect(activeNames).toContain('memory');
    expect(activeNames).not.toContain('web');
    expect(activeNames).not.toContain('shell');
    expect(activeNames).not.toContain('group_chat');

    // Catalog, prompt-visible extended list, tool_search, and toolset omit disabled tools.
    expect(facade.getToolCatalog().core.map(t => t.name)).not.toContain('web');
    expect(facade.getExtendedTools().map(t => t.name)).not.toContain('shell');
    expect(facade.getExtendedTools().map(t => t.name)).not.toContain('group_chat');

    const searchResult = await toolSearch.execute('call-search', { query: 'shell' });
    expect(fromAny(searchResult.details).toolSearch.matches).toEqual([]);

    const describeResult = await toolset.execute('call-describe', { action: 'describe', tool: 'web' });
    expect(JSON.parse(fromAny(describeResult.content[0]).text).tools).toEqual([]);

    const pinResult = await facade.addPromotedExtendedTool('shell');
    expect(pinResult.ok).toBe(false);
    expect(pinResult.message).toContain('disabled by per-companion tool override');

    // Direct execute on a gated disabled tool still fails closed.
    const gatedShell = gateToolWithCapabilities(shellTool, () => access as never);
    const directDenied = await gatedShell.execute('call-direct-shell', { action: 'exec', command: 'ls' });
    expect(shellExecute).not.toHaveBeenCalled();
    expect(fromAny(directDenied.details).toolDisabledByOverride).toBe(true);

    // Re-enabling the tool via hot-reload immediately restores it on refreshActiveTools().
    disabledSet.delete('shell');
    facade.refreshActiveTools();
    const restoredNames = (agent.setTools.mock.calls.at(-1)?.[0] as Array<{ name: string }>).map(t => t.name);
    expect(restoredNames).toContain('shell');
    expect(restoredNames).not.toContain('web');
  });

  it('blocks ICP candidate notify scope when notify is disabled by override', async () => {
    const { facade } = createFacade(null, ['external.companion'], {}, ['notify']);
    facade.registerTool(withCapabilityRequirement(
      makeTool('notify'),
      'external.companion',
    ), 'extended');

    await expect(facade.runWithIcpAutonomyCandidateNotifyScope(
      makeCandidateMessage(),
      async () => undefined,
    )).rejects.toThrow('not capability authorized');
  });

  it('projects Hybrid Code Mode provider wire tools while keeping full turn tools executable via execute (b3h5p.4)', async () => {
    const { facade } = createFacade(null, [
      'identity.read',
      'memory.write',
      'external.web',
      'external.companion',
    ]);
    facade.registerTool(makeTool('memory'), 'core');
    facade.registerTool(makeTool('journal'), 'core');
    facade.registerTool(makeTool('wiki'), 'core');
    facade.registerTool(makeTool('response_control'), 'core');
    facade.registerTool(makeTool('embody'), 'core');
    facade.registerTool(makeTool('generate_image'), 'core');
    facade.registerTool(makeTool('selfie_create'), 'core');
    facade.registerTool(facade.createToolSearchTool(), 'core');
    facade.registerTool(facade.createCodeModeExecuteTool(), 'core');
    facade.registerTool(makeTool('notify'), 'extended');
    facade.registerTool(makeTool('mcp'), 'core');

    const correlation = {
      turnId: 'turn-hcm',
      requestId: 'req-hcm',
      channelId: 'discord:general',
      callType: 'chat' as const,
      purpose: 'agent.turn',
    };

    const ordinaryMessage = {
      id: 'msg-hcm-ordinary',
      channelId: 'discord:general',
      channelType: 'discord',
      authorId: 'user-1',
      authorName: 'User',
      content: 'How was our trip to Paris?',
      timestamp: new Date('2026-07-30T12:00:00Z'),
    } as never;

    await facade.runWithTurnToolContext(ordinaryMessage, async () => {
      facade.applyActiveToolsToAgentForTurn(ordinaryMessage, undefined, 'chat', correlation, { intent: null });
      const ownedNames = facade.resolveOwnedTurnTools()?.map(t => t.name) ?? [];
      const wireNames = facade.resolveOwnedTurnProviderWireTools()?.map(t => t.name) ?? [];
      expect(ownedNames).toEqual(expect.arrayContaining(['memory', 'journal', 'wiki', 'execute', 'tool_search', 'notify', 'mcp', 'response_control']));
      expect(wireNames.sort()).toEqual(['execute', 'mcp', 'notify', 'response_control', 'selfie_create', 'tool_search']);
    });

    const explicitMessage = {
      id: 'msg-hcm-explicit',
      channelId: 'discord:general',
      channelType: 'discord',
      authorId: 'user-1',
      authorName: 'User',
      content: 'Please call memory to check our notes about Paris.',
      timestamp: new Date('2026-07-30T12:01:00Z'),
    } as never;

    await facade.runWithTurnToolContext(explicitMessage, async () => {
      facade.applyActiveToolsToAgentForTurn(explicitMessage, undefined, 'chat', correlation, { intent: null });
      const wireNames = facade.resolveOwnedTurnProviderWireTools()?.map(t => t.name) ?? [];
      expect(wireNames.sort()).toEqual(['execute', 'mcp', 'memory', 'notify', 'response_control', 'selfie_create', 'tool_search']);
    });

    const photo = {
      ...(ordinaryMessage as object), content: 'Make the sky warmer',
      attachments: [{ name: 'sky.jpg', url: 'inline:image:1', contentType: 'image/jpeg' }],
    } as never;
    await facade.runWithTurnToolContext(photo, async () => {
      facade.applyActiveToolsToAgentForTurn(photo, undefined, 'chat', correlation, { intent: null });
      expect(facade.resolveOwnedTurnProviderWireTools()?.map(tool => tool.name)).toContain('generate_image');
    });

    // Somebody looks at her: she can move without searching for the tool first.
    const device = (...effective: string[]) => ({
      satellite: { claimType: 'room-display', capabilities: { effective, policyDenied: [] }, telemetryScopes: [] },
    });
    for (const [where, routing, expected] of [
      ['page-shown', { companionUiPage: { heard: true, seen: true } }, ['embody', 'selfie_create']],
      ['page-chat', { companionUiPage: { heard: true, seen: false } }, ['selfie_create']],
      ['device-avatar', device('text', 'avatar'), ['embody', 'selfie_create']],
      ['device-voice', device('text', 'audio_input'), []],
    ] as const) {
      const message = { ...(ordinaryMessage as object), id: `msg-hcm-${where}`, routing } as never;
      await facade.runWithTurnToolContext(message, async () => {
        facade.applyActiveToolsToAgentForTurn(message, undefined, 'chat', correlation, { intent: null });
        const wireNames = facade.resolveOwnedTurnProviderWireTools()?.map(t => t.name) ?? [];
        // A device that shows no pictures has no selfie_create at all.
        expect(wireNames.sort()).toEqual([...expected, 'execute', 'mcp', 'notify', 'response_control', 'tool_search'].sort());
      });
    }
  });
});
