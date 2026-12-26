// What the agent composes for shadow and what for strict. The first layer stays
// in line in every mode: a broken one is put behind every place in the agent
// that asks it, and shadow hides nothing for that.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from '@sinclair/typebox';
import { fromAny } from '@total-typescript/shoehorn';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createWorldTool } from '../../../boundary/integrations/world/tools.js';
import type { AgentTool } from '../../../boundary/pi-agent/index.js';
import {
  buildTurnUserContent,
  type VisionIntakeImageScreenerPort,
} from '../../../core/agent/substrate-agent/vision-attachments.js';
import { executeToolCallsWithScheduler } from '../../../core/agent/tool-call-scheduler.js';
import { screenChatMessageBody } from '../../../core/cogsec/intake/chat-message-screening.js';
import type { CogSecArtifactAdmissionEvent } from '../../../core/cogsec/intake/durable-admission.js';
import type { CustodySnapshotStorePort } from '../../../core/cogsec/disclosure/custody-snapshot.js';
import type { IntakeScreeningService } from '../../../core/cogsec/intake/screening.js';
import type { ObservationQueue } from '../../../core/cogsec/observation-queue.js';
import type {
  CogSecReceiptStorePort,
  CogSecReceiptWriterPort,
} from '../../../core/cogsec/receipts/contracts.js';
import { CompanionSight } from '../../../core/embodiment/sight.js';
import { createCodeModeExecuteTool } from '../../../core/tools/code-mode-execute.js';
import { LiveShardDirectory } from '../../../faculties/shards/directory.js';
import { runWithRequestContext } from '../../../primitives/llm/request-context.js';
import type { CogSecMode } from '../../../shared/contracts/cogsec-mode.js';
import type { Attachment, TurnID } from '../../../shared/contracts/runtime.js';
import { logger as rootLogger } from '../../../shared/logger.js';
import { createCompanionId } from '../../../shared/routing/companion-id.js';
import { validateIntakePolicy } from '../../../system/config/intake-policy-config.js';
import {
  createAgentArtifactAdmission,
  createAgentCustodyStore,
  createAgentIntakeScreening,
  createAgentObservations,
  createAgentPictureScreening,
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

function screeningIn(
  mode: CogSecMode,
  observations = createAgentObservations(mode),
  receiptStore?: CogSecReceiptWriterPort,
): IntakeScreeningService {
  const seed = JSON.parse(
    readFileSync(join(process.cwd(), 'config', 'intake-policy.seed.json'), 'utf8'),
  ) as Record<string, unknown>;
  return createAgentIntakeScreening({
    policy: validateIntakePolicy({ ...seed, mode }, 'broken-first-layer.test'),
    actor: 'agent:test',
    l1Config: { rulesPath: join(process.cwd(), 'config', 'intake-l1-rules.json') },
    ...(receiptStore ? { receiptStore } : {}),
    observations,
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

  it('does not have a skill reported as one that passed its check', async () => {
    const onAdmission = vi.fn();
    await admissionBehind(screeningIn('shadow'), async () => null, onAdmission).admit(SKILL);

    await vi.waitFor(() => { expect(onAdmission).toHaveBeenCalledOnce(); });
    expect(onAdmission.mock.calls[0]).toMatchObject([{ outcome: 'released_unscreened' }]);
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
const failing = async () => { throw new Error('gateway lost'); };

/** Whether the work is still open once what it asks for has been asked. */
async function waitsFor(asked: Mock, work: Promise<unknown>): Promise<boolean> {
  const ended = vi.fn();
  void work.then(ended, ended);
  await vi.waitFor(() => { expect(asked).toHaveBeenCalled(); });
  await new Promise(resolve => { setImmediate(resolve); });
  return ended.mock.calls.length === 0;
}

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
    expect(await waitsFor(lookUp, admissionBehind(screeningIn('strict'), lookUp).admit(SKILL))).toBe(true);
  });
});

type Check = VisionIntakeImageScreenerPort['screenImageIntake'];
const PICTURE = 'iVBORw0KGgo=';

const CUSTODY_WRITES: ReadonlyArray<readonly [string, (store: CustodySnapshotStorePort) => Promise<unknown>]> = [
  ['its snapshot', async store => await store.record(fromAny({}))],
  ['its context manifest', async store => await store.recordContextManifest(fromAny({}))],
];

function custodyStoreThatAnswers(answer: () => Promise<unknown>): CustodySnapshotStorePort {
  return fromAny({ record: answer, recordContextManifest: answer });
}

/** Lets the queue begin with what it has: it does so in the next turn of the event loop. */
const queueBegins = async () => {
  for (let turn = 0; turn < 2; turn += 1) await new Promise(resolve => { setImmediate(resolve); });
};

describe('what gets no answer in shadow', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    return () => { vi.useRealTimers(); };
  });

  it.each<readonly [string, (observations: ObservationQueue, silent: Mock) => Promise<unknown>]>([
    ['a record', async (observations, silent) => await observations.run('egress_delivery_record', silent)],
    ['the check of a picture', async (observations, silent) => await createAgentPictureScreening(
      { screenImageIntake: silent },
      observations,
    ).screenImageIntake({ imageBase64: PICTURE, originRef: 'api:thread-1:message-1' })],
  ])('holds up the records behind %s for its time only', async (_what, observe) => {
    const observations = createAgentObservations('shadow')!;
    const silent = vi.fn(never);
    const write = vi.fn(async () => 'written');

    void observe(observations, silent);
    const next = observations.run('admission_receipt', write);
    await queueBegins();
    expect(silent).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(29_999);
    await queueBegins();
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(next).resolves.toBe('written');
  });

  it.each(CUSTODY_WRITES)('keeps a turn waiting for %s for a moment only', async (_what, write) => {
    const lost = expect(write(createAgentCustodyStore(
      custodyStoreThatAnswers(never),
      createAgentObservations('shadow'),
    ))).rejects.toThrow('Timed out');

    await vi.advanceTimersByTimeAsync(500);

    await lost;
  });
});

describe('the log line of an observation that is lost in shadow', () => {
  /** What the queue says of what `observe` hands over. */
  const linesOf = async (observe: (observations: ObservationQueue) => Promise<unknown>) => {
    const write = vi.spyOn(rootLogger, 'write');
    const observations = createAgentObservations('shadow')!;
    await observe(observations);
    await observations.settled();
    const lines = write.mock.calls.map(([line]) => line as Record<string, unknown>);
    write.mockRestore();
    return lines.filter(line => line.component === 'CogSecObservation');
  };

  it('names the envelope of a receipt', async () => {
    let envelopeId: string | undefined;

    const lines = await linesOf(async (observations) => {
      const screening = screeningIn('shadow', observations, { record: failing });
      envelopeId = (await screening.screen(WORDS, TOOL_RESULT)).snapshot.envelopeId;
    });

    expect(envelopeId).toBeDefined();
    expect(lines).toEqual([expect.objectContaining({ purpose: 'admission_receipt', envelopeId })]);
  });

  it('names the turn of a picture', async () => {
    const lines = await linesOf(async (observations) => {
      const screener = createAgentPictureScreening({ screenImageIntake: failing }, observations);
      await runWithRequestContext({ turnId: 'turn-1' as TurnID }, async () => await screener.screenImageIntake({
        imageBase64: PICTURE,
        originRef: 'world-avatar-snapshot',
        requestScope: 'thread-1',
      }));
    });

    expect(lines).toEqual([expect.objectContaining({ purpose: 'picture', turnId: 'turn-1' })]);
  });
});

describe('the custody records of a turn', () => {
  it.each(CUSTODY_WRITES)('tell in shadow what became of %s', async (_what, write) => {
    const observations = createAgentObservations('shadow');

    await expect(write(createAgentCustodyStore(custodyStoreThatAnswers(async () => 'diverged'), observations)))
      .resolves.toBe('diverged');
    await expect(write(createAgentCustodyStore(custodyStoreThatAnswers(failing), observations)))
      .rejects.toThrow('gateway lost');
  });

  it('are waited for in strict', () => {
    const store = custodyStoreThatAnswers(never);
    expect(createAgentCustodyStore(store, createAgentObservations('strict'))).toBe(store);
  });
});

describe('the check of a look through the world camera', () => {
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
    screenImage: createAgentPictureScreening({ screenImageIntake }, createAgentObservations(mode)),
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

    expect(await waitsFor(check, look('strict', check))).toBe(true);
    expect(await look('strict', failing)).toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining('gateway lost') }],
      details: { isError: true },
    });
  });
});

describe('the check of a picture that comes with a message', () => {
  const byAddress: Attachment = {
    url: 'https://media.example/window-sill.png',
    contentType: 'image/png',
    name: 'window-sill.png',
  };
  const withBytes: Attachment = { ...byAddress, url: 'inline:image:0', dataBase64: PICTURE };
  const REVIEW = 'A plant on a window sill.';

  /** What the companion gets of the message. */
  const receive = async (mode: CogSecMode, attachment: Attachment, screenImageIntake: Check) => (
    JSON.stringify((await buildTurnUserContent({
      message: {
        id: 'message-1',
        channelType: 'api',
        channelId: 'thread-1',
        senderId: 'person-1',
        senderName: 'Person',
        content: 'Look at this.',
        timestamp: 1,
        attachments: [attachment],
      },
      llmClient: fromAny({}),
      runtimeMode: 'gateway',
      logger: { warn: vi.fn(), debug: vi.fn() },
      visionReviewer: fromAny({ analyze: async () => ({ summary: REVIEW }) }),
      visionIntakeScreener: createAgentPictureScreening(
        { screenImageIntake },
        createAgentObservations(mode),
      ),
      visionIntakeEnforcing: mode !== 'shadow',
      imageRetentionScope: 'turn-1',
    })).content)
  );

  describe.each([
    ['its address', byAddress, REVIEW],
    ['its bytes', withBytes, PICTURE],
  ])('given as %s', (_given, attachment, shown) => {
    it.each([['never answers', never], ['fails', failing]])(
      'keeps nothing back in shadow when it %s',
      async (_what, answer) => {
        const check = vi.fn<Check>(answer);

        expect(await receive('shadow', attachment, check)).toContain(shown);

        await vi.waitFor(() => { expect(check).toHaveBeenCalledOnce(); });
        expect(check.mock.calls[0]).toMatchObject([{
          ...(attachment.dataBase64 ? { imageBase64: PICTURE } : { imageUrl: attachment.url }),
          requestScope: 'turn-1',
        }]);
      },
    );

    it('is waited for in strict, and a picture without it is kept back', async () => {
      const check = vi.fn<Check>(never);

      expect(await waitsFor(check, receive('strict', attachment, check))).toBe(true);
      expect(await receive('strict', attachment, failing)).not.toContain(shown);
    });
  });
});
