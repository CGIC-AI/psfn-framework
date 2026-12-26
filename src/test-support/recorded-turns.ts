import { createHash } from 'node:crypto';
import {
  createBackgroundWorkIdentity,
  fingerprintBackgroundWorkPayload,
  fingerprintBackgroundWorkTurnRecord,
  stableBackgroundWorkStringify,
  type BackgroundWorkPayload,
} from '../core/agent/background-work/types.js';
import type { TurnID, TurnRecord } from '../shared/contracts/runtime.js';
import { DEFAULT_BACKGROUND_WORK_TUNING } from '../system/config/scheduler-config.js';

export function turnIdOf(index: number): TurnID {
  return `019d2326-d9e1-701d-bcee-${String(index).padStart(12, '0')}` as TurnID;
}

/** The record of the turn with this number, as short as a record may be. */
export function recordedTurn(
  index: number,
  { channelId = 'api:recorded', ...overrides }: Partial<TurnRecord> = {},
): TurnRecord {
  const startedAt = 1_742_000_000_000 + index;
  return {
    schemaVersion: 1,
    turnId: turnIdOf(index),
    requestId: `request-${String(index)}`,
    channelId,
    channelType: 'api',
    startedAt,
    completedAt: startedAt + 500,
    status: 'completed',
    userMessage: { role: 'user', content: `question ${String(index)}`, timestamp: startedAt },
    assistantMessage: { role: 'assistant', content: `answer ${String(index)}`, timestamp: startedAt + 500 },
    toolCalls: [],
    extractedMemoryIds: [],
    concernDeltaRefs: [],
    contactDeltaRefs: [],
    versionPointers: { model: 'm' },
    provenanceRefs: [],
    ...overrides,
  };
}

function jobOf(
  record: TurnRecord,
  payload: Pick<BackgroundWorkPayload, 'kind'>,
  payloadFingerprint: string,
): object {
  const logicalSessionId = record.sessionId ?? record.channelId;
  return {
    ...createBackgroundWorkIdentity({ logicalSessionId, turnId: record.turnId, kind: payload.kind }),
    logicalSessionId,
    kind: payload.kind,
    payload,
    payloadFingerprint,
    sourceTurnId: record.turnId,
    sourceRequestId: record.requestId,
    sourceChannelId: record.channelId,
    createdAtMs: record.completedAt,
    maxAttempts: DEFAULT_BACKGROUND_WORK_TUNING.postTurn.maxAttempts,
  };
}

function sourceOf(record: TurnRecord): object {
  return {
    schemaVersion: 1,
    logicalSessionId: record.sessionId ?? record.channelId,
    channelId: record.channelId,
    turnId: record.turnId,
    requestId: record.requestId,
    turnRecordFingerprint: fingerprintBackgroundWorkTurnRecord(record),
    createdAtMs: record.completedAt,
  };
}

/** The record with one job that was to be done after the answer. */
export function withHandoff(record: TurnRecord): TurnRecord {
  const payload = { schemaVersion: 1, kind: 'memory_extraction', source: sourceOf(record) } as BackgroundWorkPayload;
  return {
    ...record,
    backgroundWorkHandoff: {
      schemaVersion: 1,
      jobs: [jobOf(record, payload, fingerprintBackgroundWorkPayload(payload))],
    },
  } as TurnRecord;
}

/** The same, and before that job an appraisal of the form that no release takes any more. */
export function withRetiredAppraisal(record: TurnRecord): TurnRecord {
  const current = withHandoff(record);
  const payload = {
    schemaVersion: 1,
    kind: 'emotion_appraisal' as const,
    source: sourceOf(record),
    emotionSessionId: record.sessionId ?? record.channelId,
    internalStateSnapshotRef: 'internal-state-v1:retired-appraisal',
    appraisalState: {
      schemaVersion: 1,
      emotional: {
        vad: { valence: 0.2, arousal: 0.3, dominance: 0.4 },
        mood: { valence: 0.1, arousal: 0.2, dominance: 0.3 },
        discreteEmotions: { joy: 0.7 },
        confidence: 0.8,
        telemetry: { status: 'trusted', source: 'runtime_state', reasons: [], weight: 1 },
      },
      cognitive: { certaintyLevel: 0.6, topicEngagement: 0.7, processingQuality: 'fluent' },
      attention: { activeConcernCount: 2, salientEntityCount: 1, conversationTrajectory: 'deepening' },
      relational: { contactId: 'contact-1', trustLevel: 'regular', moodDrift: 0.1 },
    },
    personalityOwnerRef: 'character-card',
    personalityProjectionHash: 'a'.repeat(64),
  };
  const retired = jobOf(
    record,
    payload,
    createHash('sha256').update(stableBackgroundWorkStringify(payload)).digest('hex'),
  );
  return {
    ...current,
    backgroundWorkHandoff: { schemaVersion: 1, jobs: [retired, ...current.backgroundWorkHandoff!.jobs] },
  } as TurnRecord;
}
