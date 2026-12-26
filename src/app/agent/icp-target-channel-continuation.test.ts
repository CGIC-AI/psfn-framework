import { describe, expect, it, vi } from 'vitest';

import type { AgentResponse, SubstrateMessage } from '../../shared/contracts/runtime.js';
import type { IcpDeliveryObservation } from '../../core/session/icp-delivery-recovery.js';
import type { IcpConversationCorrelation } from '../../shared/contracts/icp-autonomy.js';
import type { IcpDyadContinuationAuthorization } from '../../boundary/gateway/icp-autonomy-contract.js';
import {
  createIcpTargetChannelContinuation,
} from './icp-target-channel-continuation.js';
import { createHumanRelayIntentCapsule } from '../../core/icp/human-relay-capsule.js';

const LOCAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PEER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DYAD = '11111111-1111-4111-8111-111111111111';
const DELIVERY = '22222222-2222-4222-8222-222222222222';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const CHANNEL = `companion-dm:${LOCAL}:${PEER}`;
const NOW = Date.parse('2026-08-28T12:00:00.000Z');

const authorization: IcpDyadContinuationAuthorization = {
  dyadId: DYAD,
  deliveryId: DELIVERY,
  peerCompanionId: PEER,
  channelId: CHANNEL,
  dyadLifecycleRevision: 4,
  episode: {
    conversationId: CONVERSATION,
    channelId: CHANNEL,
    participantCompanionIds: [LOCAL, PEER],
    rootInitiationId: DELIVERY,
    initiatedByCompanionId: LOCAL,
    initiationSource: 'foreground',
    provenanceRef: `icp-prov:${DELIVERY}`,
    openedAtMs: 1_000,
    lastActivityAtMs: 1_000,
    status: 'invited',
    revision: 1,
  },
};

function responseFor(message: SubstrateMessage, content: string): AgentResponse {
  const correlation = message.routing?.icpCorrelation!;
  return {
    content,
    channelId: CHANNEL,
    metadata: {
      model: 'deterministic-test-model',
      inputTokens: 4,
      outputTokens: 3,
      durationMs: 2,
      turnId: correlation.turnId,
      requestId: correlation.requestId,
      icpCorrelation: correlation,
    } as AgentResponse['metadata'],
  };
}

function harness(input: {
  content?: string;
  recorded?: {
    content: string;
    correlation: IcpConversationCorrelation;
    recoveryResponse: AgentResponse;
  } | null;
  observation?: IcpDeliveryObservation | null;
  sendError?: Error;
  nowMs?: number;
} = {}) {
  const order: string[] = [];
  const observations: IcpDeliveryObservation[] = [];
  const handledMessages: SubstrateMessage[] = [];
  const preAuthoredContents: Array<string | undefined> = [];
  const sendContinuation = vi.fn(async () => {
    order.push('transport');
    if (input.sendError) throw input.sendError;
    return { messageId: 'companion-continuation-delivery', deliveredTo: [PEER], duplicate: false };
  });
  const recordContinuationOutcome = vi.fn(async () => undefined);
  const findRecordedIcpInitiation = vi.fn(async () => input.recorded ?? null);
  const findIcpDeliveryObservation = vi.fn(async () => input.observation ?? null);
  const target = createIcpTargetChannelContinuation({
    localCompanionId: LOCAL,
    agent: {
      handleMessage: async (message, lifecycle) => {
        handledMessages.push(message);
        preAuthoredContents.push(lifecycle.preAuthoredContent);
        order.push(lifecycle.recoveredResponse ? 'resume-turn' : 'commit-turn');
        const response = lifecycle.recoveredResponse
          ?? responseFor(message, lifecycle.preAuthoredContent ?? input.content ?? 'Hello again.');
        await lifecycle.finalizeDelivery(response);
        return response;
      },
      findRecordedIcpInitiation,
      findIcpDeliveryObservation,
      recordIcpDeliveryObservation: async observation => {
        observations.push(observation);
      },
    },
    gateway: { sendContinuation, recordContinuationOutcome },
    now: () => input.nowMs ?? NOW,
  });
  return {
    target,
    order,
    observations,
    handledMessages,
    preAuthoredContents,
    sendContinuation,
    recordContinuationOutcome,
    findRecordedIcpInitiation,
    findIcpDeliveryObservation,
  };
}

async function relayCapsule(input: { targetCompanionId?: string; expiresAtMs?: number } = {}) {
  const targetCompanionId = input.targetCompanionId ?? PEER;
  return await createHumanRelayIntentCapsule({
    capsuleId: '44444444-4444-4444-8444-444444444444',
    intent: 'Would you like to meet in the library tomorrow?',
    sourceMessage: 'Please relay: Would you like to meet in the library tomorrow? Adjacent source secret.',
    source: {
      companionId: LOCAL,
      channelId: 'discord:dm:invented-human',
      turnId: '018f22a2-52b8-7a3a-8c16-25b7b14f7082',
      requestId: 'invented-source-request',
      messageId: 'invented-source-message',
      humanParticipantId: 'discord-user:invented-human',
      humanContactId: 'contact:invented-human',
      requesterKind: 'human',
    },
    target: {
      companionId: targetCompanionId,
      peerContactId: 'peer-contact',
      dyadId: DYAD,
      channelId: CHANNEL,
      participantCompanionIds: [LOCAL, targetCompanionId],
    },
    issuedAtMs: NOW,
    expiresAtMs: input.expiresAtMs ?? NOW + 60_000,
    sourceGate: binding => ({
      authorized: true,
      boundary: 'source_egress',
      bindingHash: binding.bindingHash,
      policyRef: 'cogsec:invented-source-policy',
      provenanceRefs: ['turn:invented-source'],
      disclosureCeiling: 'stated_intent_only',
      decidedAtMs: NOW,
    }),
  });
}

describe('ICP target-channel dyad continuation', () => {
  it('commits an ordinary target-channel turn before asynchronous transport', async () => {
    const test = harness();
    await expect(test.target.continueDyad({
      authorization,
      peerContactId: 'peer-contact',
      privateIntent: 'Check in without presuming a reply.',
    })).resolves.toEqual({ disposition: 'delivered' });

    expect(test.order).toEqual(['commit-turn', 'transport']);
    expect(test.sendContinuation).toHaveBeenCalledWith(expect.objectContaining({
      authorization,
      content: 'Hello again.',
      correlation: expect.objectContaining({
        dyadId: DYAD,
        conversationId: CONVERSATION,
        channelId: CHANNEL,
      }),
    }));
    expect(test.sendContinuation.mock.calls[0]?.[0]).not.toHaveProperty('privateIntent');
    expect(test.observations.at(-1)).toMatchObject({
      status: 'delivered',
      turnCompleted: true,
      gatewayMessageId: 'companion-continuation-delivery',
    });
  });

  it('durably distinguishes a companion decline without transporting or awaiting a peer', async () => {
    const test = harness({ content: '' });
    await expect(test.target.continueDyad({
      authorization,
      peerContactId: 'peer-contact',
      privateIntent: 'Decide whether to say anything.',
    })).resolves.toEqual({ disposition: 'suppressed' });

    expect(test.sendContinuation).not.toHaveBeenCalled();
    expect(test.recordContinuationOutcome).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'suppressed',
      reasonCode: 'conversation_ended',
    }));
    expect(test.observations.at(-1)).toMatchObject({ status: 'suppressed', turnCompleted: true });
  });

  it('recovers a committed turn after transport failure without re-authoring it', async () => {
    const first = harness({ sendError: new Error('route unavailable') });
    await expect(first.target.continueDyad({
      authorization,
      peerContactId: 'peer-contact',
      privateIntent: 'Try a gentle greeting.',
    })).rejects.toThrow('route unavailable');
    const failed = first.observations.at(-1)!;
    const recoveryResponse = failed.recoveryResponse!;
    const correlation = recoveryResponse.metadata.icpCorrelation!;

    const restarted = harness({
      recorded: { content: recoveryResponse.content, correlation, recoveryResponse },
      observation: failed,
    });
    await expect(restarted.target.continueDyad({
      authorization,
      peerContactId: 'peer-contact',
      privateIntent: 'Try a gentle greeting.',
    })).resolves.toEqual({ disposition: 'delivered' });
    expect(restarted.order).toEqual(['resume-turn', 'transport']);
    const lookup = [CHANNEL, correlation.messageId, authorization.episode.openedAtMs];
    expect(restarted.findRecordedIcpInitiation).toHaveBeenCalledWith(...lookup);
    expect(restarted.findIcpDeliveryObservation).toHaveBeenCalledWith(...lookup);
  });

  it('opens a human relay into the real target-channel turn without adjacent source chat', async () => {
    const test = harness();
    const capsule = await relayCapsule();

    await expect(test.target.relayHumanIntent({
      authorization,
      peerContactId: 'peer-contact',
      capsule,
    })).resolves.toEqual({ disposition: 'delivered' });

    expect(test.order).toEqual(['commit-turn', 'transport']);
    expect(test.handledMessages[0]?.content).toContain('Would you like to meet in the library tomorrow?');
    expect(test.handledMessages[0]?.content).not.toContain('Adjacent source secret');
    expect(test.sendContinuation).toHaveBeenCalledOnce();
    expect(JSON.stringify(test.sendContinuation.mock.calls)).not.toContain('Adjacent source secret');
  });

  it('fails closed on stale, replayed, and wrong-destination human relay capsules', async () => {
    const stale = await relayCapsule({ expiresAtMs: NOW + 1 });
    await expect(harness({ nowMs: NOW + 1 }).target.relayHumanIntent({
      authorization,
      peerContactId: 'peer-contact',
      capsule: stale,
    })).rejects.toThrow(/expired/i);

    const wrongDestination = await relayCapsule({
      targetCompanionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    });
    await expect(harness().target.relayHumanIntent({
      authorization,
      peerContactId: 'peer-contact',
      capsule: wrongDestination,
    })).rejects.toThrow(/destination/i);

    const replayHarness = harness();
    const capsule = await relayCapsule();
    await replayHarness.target.relayHumanIntent({ authorization, peerContactId: 'peer-contact', capsule });
    await expect(replayHarness.target.relayHumanIntent({
      authorization,
      peerContactId: 'peer-contact',
      capsule,
    })).rejects.toThrow(/replay/i);
  });

  it('delivers direct companion-authored DM content without a blank rewrite turn (eoj3s.5)', async () => {
    const h = harness();
    const authored = 'Hey — I wanted to share my notes from free time.';

    await expect(h.target.continueDyad({
      authorization,
      peerContactId: 'peer-contact',
      authoredMessage: authored,
    })).resolves.toEqual({ disposition: 'delivered' });

    expect(h.preAuthoredContents).toEqual([authored]);
    expect(h.sendContinuation).toHaveBeenCalledWith(expect.objectContaining({
      content: authored,
      peerContactId: 'peer-contact',
    }));
  });
});
