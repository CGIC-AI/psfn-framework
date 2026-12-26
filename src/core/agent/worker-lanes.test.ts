import { describe, expect, it } from 'vitest';
import {
  resolveUncontextedTurnChargeLane,
  BACKGROUND_CONTINUATION_RUNTIME_CLASS,
  FOREGROUND_CHAT_RUNTIME_CLASS,
  MAINTENANCE_REFLECTION_RUNTIME_CLASS,
  POST_TURN_APPRAISAL_RUNTIME_CLASS,
  SUBAGENT_WORKER_LANE,
  SUBCONSCIOUS_WORKER_PROFILE_CLASS,
  TASK_FOCUSED_WORKER_PROFILE_CLASS,
  WHISPER_WORKER_LANE,
  compareRuntimeLanePriority,
  createWorkerExecutionPolicy,
  isRuntimeLaneClass,
  isSubagentWorkerLane,
  isWhisperWorkerLane,
  resolveRuntimeLaneBudgetProfile,
  resolveRuntimeLaneClassForModelCall,
  resolveRuntimeLaneClassForPostTurnActionKind,
  resolveRuntimeLaneClassForTurn,
  resolveWorkerProfileClassForLane,
} from './worker-lanes.js';

describe('worker lanes', () => {
  it('keeps task-focused subagents separate from the whisper metacognitive lane', () => {
    expect(SUBAGENT_WORKER_LANE).toBe('subagent');
    expect(WHISPER_WORKER_LANE).toBe('whisper');
    expect(isSubagentWorkerLane(SUBAGENT_WORKER_LANE)).toBe(true);
    expect(isSubagentWorkerLane(WHISPER_WORKER_LANE)).toBe(false);
    expect(isWhisperWorkerLane(WHISPER_WORKER_LANE)).toBe(true);
    expect(isWhisperWorkerLane(SUBAGENT_WORKER_LANE)).toBe(false);
  });

  it('maps worker lanes to explicit execution profiles and purpose slots', () => {
    expect(resolveWorkerProfileClassForLane(SUBAGENT_WORKER_LANE)).toBe(TASK_FOCUSED_WORKER_PROFILE_CLASS);
    expect(resolveWorkerProfileClassForLane(WHISPER_WORKER_LANE)).toBe(SUBCONSCIOUS_WORKER_PROFILE_CLASS);

    expect(createWorkerExecutionPolicy(SUBAGENT_WORKER_LANE)).toEqual({
      lane: 'subagent',
      profileClass: 'task_focused',
      modelPurpose: 'background',
      failClosed: true,
    });
    expect(createWorkerExecutionPolicy(WHISPER_WORKER_LANE)).toEqual({
      lane: 'whisper',
      profileClass: 'subconscious',
      modelPurpose: 'memory',
      failClosed: true,
    });
  });

  it('classifies runtime cognition into explicit foreground, appraisal, continuation, and maintenance classes', () => {
    expect(isRuntimeLaneClass(FOREGROUND_CHAT_RUNTIME_CLASS)).toBe(true);
    expect(isRuntimeLaneClass('not-a-runtime-class')).toBe(false);

    expect(resolveRuntimeLaneClassForTurn({
      callType: 'chat',
      channelId: 'terminal:session-a',
    })).toBe(FOREGROUND_CHAT_RUNTIME_CLASS);
    expect(resolveRuntimeLaneClassForTurn({
      callType: 'background',
      channelId: 'terminal:session-a',
      deferredContinuationId: 'action-1',
    })).toBe(BACKGROUND_CONTINUATION_RUNTIME_CLASS);
    expect(resolveRuntimeLaneClassForTurn({
      callType: 'scheduled',
      channelId: 'internal:reflection:musing',
      taskKind: 'reflection',
    })).toBe(MAINTENANCE_REFLECTION_RUNTIME_CLASS);
    // A per-contact outreach turn is chat priority by design (vcq8v.4), even
    // though its internal channel infers a scheduled call type.
    expect(resolveRuntimeLaneClassForTurn({
      callType: 'scheduled',
      channelId: 'internal:social-outreach:contact-1',
    })).toBe(FOREGROUND_CHAT_RUNTIME_CLASS);
    expect(resolveRuntimeLaneClassForModelCall({
      purpose: 'background',
      callType: 'scheduled',
      channelId: 'internal:social-outreach:contact-1',
    })).toBe(FOREGROUND_CHAT_RUNTIME_CLASS);
    // Concern formation must not be preempted away (vcq8v.5), nor may the
    // participation appraisal that gates an inbound ICP reply (se807).
    for (const originStage of [
      'intention.appraisal.post_turn',
      'intention.concern_candidate_review',
      'participation.appraisal',
    ]) {
      expect(resolveRuntimeLaneClassForModelCall({
        purpose: 'background',
        callType: 'background',
        channelId: '123456789012345678',
        originStage,
      })).toBe(POST_TURN_APPRAISAL_RUNTIME_CLASS);
    }

    expect(resolveRuntimeLaneClassForPostTurnActionKind('intention.follow_up')).toBe(
      POST_TURN_APPRAISAL_RUNTIME_CLASS,
    );
    expect(resolveRuntimeLaneClassForPostTurnActionKind('custom.follow_up')).toBe(
      POST_TURN_APPRAISAL_RUNTIME_CLASS,
    );
    expect(resolveRuntimeLaneClassForPostTurnActionKind('heartbeat.run_template')).toBe(
      MAINTENANCE_REFLECTION_RUNTIME_CLASS,
    );
    expect(resolveRuntimeLaneClassForPostTurnActionKind('memory.external.process')).toBe(
      MAINTENANCE_REFLECTION_RUNTIME_CLASS,
    );
    expect(resolveRuntimeLaneClassForPostTurnActionKind('scheduler.preempted_retry:free_time')).toBe(
      MAINTENANCE_REFLECTION_RUNTIME_CLASS,
    );
  });

  it('keeps a scheduled heartbeat or reflection turn in maintenance for its chat-purpose model calls (22ovy)', () => {
    // The round's preemptor: a scheduled daily-review turn runs the chat loop,
    // so its calls carry purpose 'chat'; they must not outrank background work.
    for (const input of [
      { purpose: 'chat', callType: 'scheduled', channelId: 'internal:reflection:daily-review' },
      { purpose: 'chat', callType: 'tool', channelId: 'internal:reflection:weekly-review' },
      { purpose: 'chat', callType: 'chat', channelId: 'internal:heartbeat' },
      { purpose: 'chat', callType: 'chat', channelId: 'internal:heartbeat:morning' },
    ] as const) {
      expect(resolveRuntimeLaneClassForModelCall({ ...input, originStage: 'agent.turn.prompt' }))
        .toBe(MAINTENANCE_REFLECTION_RUNTIME_CLASS);
      expect(resolveRuntimeLaneClassForModelCall(input))
        .toBe(resolveRuntimeLaneClassForTurn({ callType: input.callType, channelId: input.channelId }));
    }
    // A conversational turn keeps chat priority.
    expect(resolveRuntimeLaneClassForModelCall({
      purpose: 'chat',
      callType: 'chat',
      channelId: 'api:testing-harness',
      originStage: 'agent.turn.prompt',
    })).toBe(FOREGROUND_CHAT_RUNTIME_CLASS);
  });

  it('maps model-bound work into explicit runtime classes for contention control', () => {
    expect(resolveRuntimeLaneClassForModelCall({
      purpose: 'chat',
      callType: 'chat',
      originStage: 'agent.turn.prompt',
    })).toBe(FOREGROUND_CHAT_RUNTIME_CLASS);
    expect(resolveRuntimeLaneClassForModelCall({
      purpose: 'reasoning',
      callType: 'tool',
      originStage: 'repl.analysis_workbench.tool',
    })).toBe(FOREGROUND_CHAT_RUNTIME_CLASS);
    expect(resolveRuntimeLaneClassForModelCall({
      purpose: 'summary',
      callType: 'summary',
      originStage: 'session.compaction.summary',
    })).toBe(POST_TURN_APPRAISAL_RUNTIME_CLASS);
    expect(resolveRuntimeLaneClassForModelCall({
      purpose: 'background',
      callType: 'background',
      originStage: 'subagent.spawn',
    })).toBe(BACKGROUND_CONTINUATION_RUNTIME_CLASS);
    expect(resolveRuntimeLaneClassForModelCall({
      purpose: 'memory',
      callType: 'memory',
      channelId: 'internal:heartbeat',
      originStage: 'memory.sleeptime.run',
    })).toBe(MAINTENANCE_REFLECTION_RUNTIME_CLASS);
    expect(resolveRuntimeLaneClassForModelCall({
      purpose: 'reasoning',
      callType: 'background',
      originStage: 'heartbeat.deliberation.voice.reasoning',
    })).toBe(MAINTENANCE_REFLECTION_RUNTIME_CLASS);
  });

  it('assigns bounded priorities, budgets, and degradation rules per runtime class', () => {
    expect(compareRuntimeLanePriority(
      FOREGROUND_CHAT_RUNTIME_CLASS,
      MAINTENANCE_REFLECTION_RUNTIME_CLASS,
    )).toBeLessThan(0);

    expect(resolveRuntimeLaneBudgetProfile(FOREGROUND_CHAT_RUNTIME_CLASS)).toEqual({
      runtimeClass: 'foreground_chat',
      priority: 0,
      preemptable: false,
      welfareReserveSlots: 0,
      chargeLane: 'interactive',
      modelPurpose: 'chat',
      maxQueuedActions: 0,
      maxRunsPerSchedulerTick: 0,
      maxPendingSessionDeliveries: 0,
      maxDeliveriesPerForegroundTurn: 0,
      requiresForegroundIdle: false,
      degradationMode: 'preserve_foreground',
    });
    expect(resolveRuntimeLaneBudgetProfile(POST_TURN_APPRAISAL_RUNTIME_CLASS)).toMatchObject({
      priority: 1,
      preemptable: false,
      welfareReserveSlots: 0,
      chargeLane: 'background',
      maxQueuedActions: 12,
      maxRunsPerSchedulerTick: 2,
      degradationMode: 'drop_oldest_queued',
    });
    expect(resolveRuntimeLaneBudgetProfile(BACKGROUND_CONTINUATION_RUNTIME_CLASS)).toMatchObject({
      priority: 2,
      preemptable: true,
      welfareReserveSlots: 1,
      chargeLane: 'background',
      maxPendingSessionDeliveries: 2,
      maxDeliveriesPerForegroundTurn: 1,
      degradationMode: 'deliver_on_next_foreground_turn',
    });
    expect(resolveRuntimeLaneBudgetProfile(MAINTENANCE_REFLECTION_RUNTIME_CLASS)).toMatchObject({
      priority: 3,
      preemptable: true,
      welfareReserveSlots: 1,
      chargeLane: 'maintenance',
      maxQueuedActions: 3,
      maxRunsPerSchedulerTick: 1,
      requiresForegroundIdle: true,
      degradationMode: 'defer_until_idle',
    });
  });
});


describe('resolveUncontextedTurnChargeLane (6da92)', () => {
  it('charges a whisper worker turn on an internal reflection channel to the maintenance lane', () => {
    expect(resolveUncontextedTurnChargeLane({
      channelId: 'internal:reflection:sleeptime-review',
      workerExecution: true,
      callType: 'scheduled',
    })).toBe('maintenance');
  });

  it('keeps ordinary turns on the interactive lane', () => {
    expect(resolveUncontextedTurnChargeLane({
      channelId: 'api:session-1',
      workerExecution: false,
      callType: 'chat',
    })).toBe('interactive');
  });
});
