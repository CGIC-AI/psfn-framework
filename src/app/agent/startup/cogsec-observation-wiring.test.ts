// What the agent composes for shadow and what for strict. The first layer stays
// in line in every mode: a broken one is put behind every place in the agent
// that asks it, and shadow hides nothing for that.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from '@sinclair/typebox';
import { fromAny } from '@total-typescript/shoehorn';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorldTool } from '../../../boundary/integrations/world/tools.js';
import type { AgentTool } from '../../../boundary/pi-agent/index.js';
import type { VisionIntakeImageScreenerPort } from '../../../core/agent/substrate-agent/vision-attachments.js';
import { executeToolCallsWithScheduler } from '../../../core/agent/tool-call-scheduler.js';
import { screenChatMessageBody } from '../../../core/cogsec/intake/chat-message-screening.js';
import type { CogSecArtifactAdmissionEvent } from '../../../core/cogsec/intake/durable-admission.js';
import type { IntakeScreeningService } from '../../../core/cogsec/intake/screening.js';
import type { CogSecReceiptStorePort } from '../../../core/cogsec/receipts/contracts.js';
import { CompanionSight } from '../../../core/embodiment/sight.js';
import { createCodeModeExecuteTool } from '../../../core/tools/code-mode-execute.js';
import { LiveShardDirectory } from '../../../faculties/shards/directory.js';
import type { CogSecMode } from '../../../shared/contracts/cogsec-mode.js';
import { createCompanionId } from '../../../shared/routing/companion-id.js';
import { validateIntakePolicy } from '../../../system/config/intake-policy-config.js';
import {
  createAgentArtifactAdmission,
  createAgentIntakeScreening,
  createAgentLookScreening,
  createAgentObservations,
} from './cogsec-observation-wiring.js';

const WORDS = 'The signal box is closed on Sundays.';
const FAULT = 'first layer out of order';
const TOOL_RESULT = {
  sourceClass: 'tool_output',
  origin: { ref: 'tool:journal:call-1' },
  scope: 'context',
} as const;

const logged = vi.hoisted(() => vi.fn());
const firstLayer = vi.hoisted(() => ({ broken: false }));

vi.mock('../../../shared/logger.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../shared/logger.js')>();
  return {
    ...original,
    createComponentLogger: (component: string) => {
      const logger = original.createComponentLogger(component);
      return component === 'CogSecShadowRelease' ? { ...logger, error: logged } : logger;
    },
  };
});

vi.mock('../../../core/cogsec/intake/scanners/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../core/cogsec/intake/scanners/index.js')>();
  return {
    ...original,
    createIntakeL1Scanner: (config: Parameters<typeof original.createIntakeL1Scanner>[0]) => {
      const scanner = original.createIntakeL1Scanner(config);
      return {
        ...scanner,
        scan: (...scanned: Parameters<typeof scanner.scan>) => {
          if (firstLayer.broken) throw new Error(FAULT);
          return scanner.scan(...scanned);
        },
      };
    },
  };
});

function screeningIn(mode: CogSecMode): IntakeScreeningService {
  const seed = JSON.parse(
    readFileSync(join(process.cwd(), 'config', 'intake-policy.seed.json'), 'utf8'),
  ) as Record<string, unknown>;
  return createAgentIntakeScreening({
    policy: validateIntakePolicy({ ...seed, mode }, 'broken-first-layer.test'),
    actor: 'agent:test',
    l1Config: { rulesPath: join(process.cwd(), 'config', 'intake-l1-rules.json') },
    observations: createAgentObservations(mode),
  })!;
}

const SKILL = { content: WORDS, artifactRef: 'skills/signals', origin: { ref: 'skill:signals' } };

function admissionBehind(
  screening: IntakeScreeningService,
  findLatestForContent: CogSecReceiptStorePort['findLatestForContent'] = async () => null,
  onAdmission?: (event: CogSecArtifactAdmissionEvent) => void,
) {
  return createAgentArtifactAdmission({
    kind: 'skill',
    screening,
    receipts: fromAny({ findLatestForContent }),
    trustedIssuerIds: [],
    observations: createAgentObservations(screening.globalMode),
    ...(onAdmission ? { onAdmission } : {}),
  });
}

const journal: AgentTool & { wiringMeta: unknown } = {
  name: 'journal',
  label: 'journal',
  description: 'journal',
  parameters: Type.Object({}),
  execute: async () => ({ content: [{ type: 'text', text: WORDS }], details: {} }),
  wiringMeta: {
    concurrency: {
      class: 'read_only',
      exclusivityKeyPolicy: 'none',
      interruptibility: 'cooperative',
      eligibility: { foreground: true, background: true },
    },
  },
};

/** What each place hands on of the words that came in. */
const PLACES: ReadonlyArray<readonly [string, (screening: IntakeScreeningService) => Promise<unknown>]> = [
  ['a message', async screening => await screenChatMessageBody({
    content: WORDS,
    screening,
    sourceClass: 'regular_contact',
    surface: 'api',
    channelId: 'thread-1',
    messageId: 'message-1',
    channelTopology: 'direct',
  })],
  ['a tool result', async screening => await executeToolCallsWithScheduler(
    [journal],
    fromAny({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call-1', name: 'journal', arguments: {} }],
      stopReason: 'stop',
    }),
    undefined,
    { stream: { push: () => undefined } },
    { maxParallelToolCalls: 1, toolResultScreener: ({ text }) => screening.screenSync(text, TOOL_RESULT) },
  )],
  ['a tool result inside a program', async screening => await createCodeModeExecuteTool({
    getCallableTools: () => [journal],
    toolResultScreener: ({ text }) => screening.screenSync(text, TOOL_RESULT),
  }).execute('call-1', { code: 'return await sdk.journal({});' })],
  ['what is seen in a picture', async (screening) => {
    const sight = new CompanionSight({
      reviewer: fromAny({ analyze: async () => ({ summary: WORDS }) }),
      screening: () => screening,
    });
    sight.look({
      messageId: 'message-1',
      channelId: 'thread-1',
      views: [{ source: 'desktop', jpegBase64: '/9j/AAAA' }],
    });
    return await sight.contextBlock('message-1');
  }],
  ['a skill', async screening => await admissionBehind(screening).admit(SKILL)],
];

describe('a first layer that breaks', () => {
  beforeEach(() => {
    firstLayer.broken = true;
    return () => { firstLayer.broken = false; };
  });

  it.each(PLACES)('hides %s from nobody in shadow', async (_place, handedOn) => {
    expect(JSON.stringify(await handedOn(screeningIn('shadow')))).toContain(WORDS);
  });

  it.each(PLACES)('keeps back %s in strict', async (_place, handedOn) => {
    const result = await handedOn(screeningIn('strict')).catch((error: unknown) => String(error));
    expect(JSON.stringify(result)).not.toContain(WORDS);
  });

  it('leaves an envelope that claims no check, and a line in the log', () => {
    logged.mockClear();

    const released = screeningIn('shadow').screenSync(WORDS, TOOL_RESULT);

    expect(released).toMatchObject({
      action: 'pass',
      mode: 'shadow',
      withheld: false,
      effectiveText: WORDS,
      snapshot: {
        sourceClass: 'tool_output',
        sourceRiskTier: 'untrusted',
        state: 'released',
        riskLabels: [],
        enforcementPosture: 'shadow',
      },
      report: { scannerErrors: [{ message: FAULT }] },
      receiptAbsence: 'screening_incomplete',
    });
    expect(released.receipt).toBeUndefined();
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('goes on unchecked'),
      expect.objectContaining({ originRef: TOOL_RESULT.origin.ref, error: FAULT }),
    );
  });

  it('still fails a caller that names a surface the policy does not know', async () => {
    await expect(screeningIn('shadow').screen(WORDS, {
      ...TOOL_RESULT,
      surface: { workflow: 'unheard_of' as 'web_fetch' },
    })).rejects.toThrow(/unknown cogsec workflow/iu);
  });

  it.each(['shadow', 'strict'] as const)(
    'never lets the list of shards name a task nobody could check for private data (%s)',
    (mode) => {
      const parentCompanionId = createCompanionId('11111111-1111-4111-8111-111111111111');
      const directory = new LiveShardDirectory({
        parentCompanionId: () => parentCompanionId,
        refreshDeployments: () => undefined,
        deployments: () => [
          { id: 'shard-1', name: WORDS, task: WORDS, startedAt: 1, state: 'ready', health: 'healthy' },
        ],
        intakeScreening: screeningIn(mode),
      });
      directory.register('shard-1', { channelId: 'shard:shard-1:human', agentLoop: fromAny({}) });

      let listed: unknown;
      try {
        listed = directory.listShards(parentCompanionId);
      } catch (error) {
        listed = String(error);
      }

      expect(JSON.stringify(listed)).not.toContain(WORDS);
    },
  );
});

const never = () => new Promise<never>(() => undefined);

describe('the admission of skills and wiki pages', () => {
  it('lets them be used at once in shadow, and is carried out beside', async () => {
    const waiting = admissionBehind(screeningIn('shadow'), never);
    expect(await waiting.admit(SKILL)).toMatchObject({ admitted: true, content: WORDS });

    const onAdmission = vi.fn();
    const working = admissionBehind(screeningIn('shadow'), async () => null, onAdmission);
    await working.admit(SKILL);
    await vi.waitFor(() => { expect(onAdmission).toHaveBeenCalledOnce(); });
    expect(onAdmission.mock.calls[0]).toMatchObject([{ outcome: 'screened_admitted' }]);
  });

  it('is waited for in strict', async () => {
    const lookUp = vi.fn(never);
    const answered = vi.fn();

    void admissionBehind(screeningIn('strict'), lookUp).admit(SKILL).then(answered);
    await vi.waitFor(() => { expect(lookUp).toHaveBeenCalled(); });
    await new Promise(resolve => { setImmediate(resolve); });

    expect(answered).not.toHaveBeenCalled();
  });
});

describe('the check of a look through the world camera', () => {
  type Check = VisionIntakeImageScreenerPort['screenImageIntake'];
  const PICTURE = 'iVBORw0KGgo=';
  const failing = async () => { throw new Error('gateway lost'); };

  const look = async (mode: CogSecMode, screenImageIntake: Check) => await createWorldTool(fromAny({
    avatarPerceive: async () => ({ world: 'commons', capturedAt: 'now', people: [], things: [] }),
    avatarSnapshot: async () => ({
      available: true,
      world: 'commons',
      mimeType: 'image/png',
      dataBase64: PICTURE,
      bytes: 8,
      capturedAt: 'now',
    }),
  }), {
    placesRegistry: {
      schemaVersion: 1,
      sites: [{ siteId: 'eidoverse', displayName: 'Eidoverse', kind: 'virtual' }],
      places: [{
        placeId: 'eidoverse:commons',
        siteId: 'eidoverse',
        displayName: 'Commons',
        kind: 'virtual',
        eidoverse: { world: 'commons' },
        affordances: [],
      }],
    },
    screenImage: createAgentLookScreening({ screenImageIntake }, createAgentObservations(mode)),
  }).execute('call-1', { action: 'perceive', placeId: 'eidoverse:commons', detail: 'snapshot' });

  it.each([['never answers', never], ['fails', failing]])(
    'keeps no picture back in shadow when it %s',
    async (_what, answer) => {
      const check = vi.fn<Check>(answer);

      expect((await look('shadow', check)).content).toContainEqual(
        { type: 'image', data: PICTURE, mimeType: 'image/png' },
      );

      await vi.waitFor(() => { expect(check).toHaveBeenCalledOnce(); });
      expect(check.mock.calls[0]).toMatchObject([{ imageBase64: PICTURE, originDetail: 'commons:first' }]);
    },
  );

  it('is waited for in strict, and a look without it fails', async () => {
    const check = vi.fn<Check>(never);
    const answered = vi.fn();

    void look('strict', check).then(answered);
    await vi.waitFor(() => { expect(check).toHaveBeenCalled(); });
    await new Promise(resolve => { setImmediate(resolve); });

    expect(answered).not.toHaveBeenCalled();
    expect(await look('strict', failing)).toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining('gateway lost') }],
      details: { isError: true },
    });
  });
});
