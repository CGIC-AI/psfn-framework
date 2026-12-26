import { describe, expect, it, vi } from 'vitest';
import type { TurnRecord } from '../../../shared/contracts/runtime.js';
import { emptyHandoffQueue } from '../../../test-support/background-work-handoff-queue.js';
import {
  BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE,
  BackgroundWorkHandoffRetryCapacityError,
  TURN_RECORD_RECOVERY_STRUCTURAL_EVIDENCE_CODE,
  TurnRecordRecoveryEvidenceError,
  type TurnRecordRecoveryEvidenceSkip,
} from './recovery-contract.js';
import { BackgroundWorkHandoffRecoveryRuntime } from './handoff-recovery-runtime.js';
import type { BackgroundWorkHandoffRecoveryInput } from './types.js';

function recordedTurns(count: number): TurnRecord[] {
  return Array.from({ length: count }, (_, index) => ({
    status: 'completed',
    channelId: 'api:recorded-turns',
    sessionId: 'api:recorded-turns',
    turnId: `turn-${String(index)}`,
    backgroundWorkHandoff: {
      schemaVersion: 1,
      jobs: [{ jobId: `job-${String(index)}` }],
    },
  })) as unknown as TurnRecord[];
}

function sessionsWith(
  stream: () => AsyncIterable<TurnRecord>,
  defer: (record: TurnRecord) => void = () => undefined,
) {
  return {
    streamRecoverableBackgroundWorkTurnRecords: vi.fn(stream),
    deferWorkerValidatedBackgroundWorkHandoffRecovery: vi.fn(defer),
    recoverPendingBackgroundWorkHandoffs: vi.fn(async () => 0),
    quarantineCorruptBackgroundWorkHandoffRecoveryOwner: vi.fn(async () => undefined),
  };
}

/** A queue that names the jobs handed over to it and holds everything except `missing`. */
function queueWithout(missing: readonly string[]) {
  const handedOver: string[] = [];
  const pages: number[] = [];
  return {
    handedOver,
    pages,
    recoverHandoff: vi.fn(async (input: BackgroundWorkHandoffRecoveryInput) => {
      handedOver.push(input.jobs[0]!.jobId);
    }),
    acceptedHandoffs: vi.fn(async (inputs: readonly BackgroundWorkHandoffRecoveryInput[]) => {
      pages.push(inputs.length);
      return inputs.map(input => !missing.includes(input.jobs[0]!.jobId));
    }),
  };
}

describe('BackgroundWorkHandoffRecoveryRuntime', () => {
  it('asks for a page at a time what the queue holds and hands over only the rest, in order', async () => {
    const sessions = sessionsWith(async function* () { yield* recordedTurns(1_004); });
    const queue = queueWithout(['job-5', 'job-40', 'job-700', 'job-1003']);

    await new BackgroundWorkHandoffRecoveryRuntime(sessions).recover(queue);

    expect(queue.handedOver).toEqual(['job-5', 'job-40', 'job-700', 'job-1003']);
    expect(queue.pages).toEqual([
      ...Array.from({ length: 31 }, () => BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE),
      1_004 - 31 * BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE,
    ]);
  });

  it('hands over a whole page that it could not ask about', async () => {
    const sessions = sessionsWith(async function* () { yield* recordedTurns(40); });
    const queue = queueWithout([]);
    queue.acceptedHandoffs.mockRejectedValueOnce(new Error('backing store unavailable'));

    await new BackgroundWorkHandoffRecoveryRuntime(sessions).recover(queue);

    expect(queue.handedOver).toEqual(
      Array.from({ length: BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE }, (_, index) => `job-${String(index)}`),
    );
  });

  it('hands over what came before a fault in the history, in the stream or in a record', async () => {
    const poison = new TurnRecordRecoveryEvidenceError('unreadable history');
    const brokenOff = queueWithout(['job-1']);
    await expect(new BackgroundWorkHandoffRecoveryRuntime(sessionsWith(async function* () {
      yield* recordedTurns(3);
      throw poison;
    })).recover(brokenOff)).rejects.toBe(poison);
    expect(brokenOff.handedOver).toEqual(['job-1']);

    const withoutHandoff = queueWithout(['job-1', 'job-3']);
    await expect(new BackgroundWorkHandoffRecoveryRuntime(sessionsWith(async function* () {
      const records = recordedTurns(4);
      yield* records.slice(0, 2);
      yield { ...records[2]!, backgroundWorkHandoff: undefined };
      yield records[3]!;
    })).recover(withoutHandoff)).rejects.toBeInstanceOf(TurnRecordRecoveryEvidenceError);
    expect(withoutHandoff.handedOver).toContain('job-1');
    expect(withoutHandoff.handedOver).not.toContain('job-3');
  });

  it('hands nothing over any more once it was aborted', async () => {
    const missing = recordedTurns(3).map((_, index) => `job-${String(index)}`);
    const duringTheRead = queueWithout(missing);
    const reading = new BackgroundWorkHandoffRecoveryRuntime(sessionsWith(async function* () {
      yield* recordedTurns(3);
      reading.abort();
      throw new DOMException('aborted', 'AbortError');
    }));
    await expect(reading.recover(duringTheRead)).rejects.toMatchObject({ name: 'AbortError' });
    expect(duringTheRead.acceptedHandoffs).not.toHaveBeenCalled();
    expect(duringTheRead.handedOver).toEqual([]);

    const duringThePage = queueWithout(missing);
    const handingOver = new BackgroundWorkHandoffRecoveryRuntime(
      sessionsWith(async function* () { yield* recordedTurns(3); }),
    );
    duringThePage.recoverHandoff.mockImplementation(async (input) => {
      duringThePage.handedOver.push(input.jobs[0]!.jobId);
      handingOver.abort();
    });
    await expect(handingOver.recover(duringThePage)).rejects.toMatchObject({ name: 'AbortError' });
    expect(duringThePage.handedOver).toEqual(['job-0']);
  });

  it('reads the history again when the retry index filled up on its last page', async () => {
    let retained = 0;
    const sessions = sessionsWith(
      async function* () { yield* recordedTurns(BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE + 8); },
      () => {
        if (retained === BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE) {
          throw new BackgroundWorkHandoffRetryCapacityError(retained);
        }
        retained += 1;
      },
    );
    const outage = vi.fn(async () => { throw new Error('backing store unavailable'); });
    const runtime = new BackgroundWorkHandoffRecoveryRuntime(sessions);
    await expect(runtime.recover({ recoverHandoff: outage, acceptedHandoffs: outage }))
      .rejects.toBeInstanceOf(BackgroundWorkHandoffRetryCapacityError);

    const queue = queueWithout(['job-39']);
    await runtime.recover(queue);
    await runtime.recover(queue);

    expect(sessions.streamRecoverableBackgroundWorkTurnRecords).toHaveBeenCalledTimes(2);
    expect(queue.handedOver).toEqual(['job-39']);
  });

  it('drains a full retry batch before performing exactly one durable rescan', async () => {
    const records = Array.from({ length: 100 }, (_, index) => ({
      status: 'completed',
      channelId: 'api:bounded-startup-retry',
      sessionId: 'api:bounded-startup-retry',
      turnId: `turn-${String(index)}`,
      backgroundWorkHandoff: {
        schemaVersion: 1,
        jobs: [{ jobId: `job-${String(index)}` }],
      },
    })) as unknown as TurnRecord[];
    let outage = true;
    let pending = 0;
    const enumerated: string[] = [];
    const recoveryStream = vi.fn(() => (async function* () {
      for (const record of records) {
        enumerated.push(record.turnId);
        yield record;
      }
    })());
    const sessions = {
      streamRecoverableBackgroundWorkTurnRecords: recoveryStream,
      deferWorkerValidatedBackgroundWorkHandoffRecovery: vi.fn(() => {
        if (pending === BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE) {
          throw new BackgroundWorkHandoffRetryCapacityError(
            BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE,
          );
        }
        pending += 1;
      }),
      recoverPendingBackgroundWorkHandoffs: vi.fn(async () => {
        if (outage) throw new Error('backing store unavailable');
        const recovered = pending;
        pending = 0;
        return recovered;
      }),
      quarantineCorruptBackgroundWorkHandoffRecoveryOwner: vi.fn(async () => undefined),
    };
    const enqueue = vi.fn(async () => {
      if (outage) throw new Error('backing store unavailable');
    });
    const runtime = new BackgroundWorkHandoffRecoveryRuntime(sessions);
    // The history is read by the page, and the second page has the first handoff that no longer fits.
    const readUntilFull = 2 * BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE;

    await expect(runtime.recover(emptyHandoffQueue(enqueue)))
      .rejects.toBeInstanceOf(BackgroundWorkHandoffRetryCapacityError);
    expect(enumerated).toHaveLength(readUntilFull);
    expect(pending).toBe(BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE);
    expect(recoveryStream).toHaveBeenCalledOnce();

    await expect(runtime.recover(emptyHandoffQueue(enqueue))).rejects.toThrow('backing store unavailable');
    expect(recoveryStream).toHaveBeenCalledOnce();
    expect(enumerated).toHaveLength(readUntilFull);
    expect(pending).toBe(BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE);

    outage = false;
    await expect(runtime.recover(emptyHandoffQueue(enqueue))).resolves.toBeUndefined();
    expect(recoveryStream).toHaveBeenCalledOnce();
    expect(pending).toBe(0);

    await expect(runtime.recover(emptyHandoffQueue(enqueue))).resolves.toBeUndefined();
    expect(recoveryStream).toHaveBeenCalledTimes(2);
    expect(enumerated).toHaveLength(records.length + readUntilFull);

    await expect(runtime.recover(emptyHandoffQueue(enqueue))).resolves.toBeUndefined();
    expect(recoveryStream).toHaveBeenCalledTimes(2);
    expect(enumerated).toHaveLength(records.length + readUntilFull);
  });

  it('backs off after structural evidence poison and resets after a later clean enumeration', async () => {
    const poison = new TurnRecordRecoveryEvidenceError('invalid source fingerprint', {
      code: TURN_RECORD_RECOVERY_STRUCTURAL_EVIDENCE_CODE,
    });
    let poisoned = true;
    const recoveryStream = vi.fn(() => (async function* () {
      if (poisoned) throw new AggregateError([new Error('transient peer'), poison]);
    })());
    const recoverPending = vi.fn(async () => 0);
    const runtime = new BackgroundWorkHandoffRecoveryRuntime({
      streamRecoverableBackgroundWorkTurnRecords: recoveryStream,
      deferWorkerValidatedBackgroundWorkHandoffRecovery: vi.fn(),
      recoverPendingBackgroundWorkHandoffs: recoverPending,
      quarantineCorruptBackgroundWorkHandoffRecoveryOwner: vi.fn(async () => undefined),
    });

    await expect(runtime.recover(emptyHandoffQueue())).rejects.toMatchObject({
      errors: [expect.any(Error), poison],
    });
    await expect(runtime.recover(emptyHandoffQueue())).resolves.toBeUndefined();
    expect(recoveryStream).toHaveBeenCalledOnce();

    poisoned = false;
    await expect(runtime.recover(emptyHandoffQueue())).resolves.toBeUndefined();
    await expect(runtime.recover(emptyHandoffQueue())).resolves.toBeUndefined();

    expect(recoveryStream).toHaveBeenCalledTimes(2);
    expect(recoverPending).toHaveBeenCalledTimes(3);
  });

  it.each(['ESTALE', 'EIO'])(
    'retries %s owner evidence skips until a later full enumeration completes cleanly',
    async (errno) => {
      const record = {
        status: 'completed',
        channelId: 'api:concurrent-append-owner',
        sessionId: 'api:concurrent-append-owner',
        turnId: 'turn-after-quiet',
        backgroundWorkHandoff: {
          schemaVersion: 1,
          jobs: [{ jobId: 'job-after-quiet' }],
        },
      } as unknown as TurnRecord;
      let scanAttempt = 0;
      const recoveryStream = vi.fn((
        _signal?: AbortSignal,
        onEvidenceOwnerSkipped?: (skip: TurnRecordRecoveryEvidenceSkip) => void,
      ) => (async function* () {
        scanAttempt += 1;
        if (scanAttempt <= 2) {
          onEvidenceOwnerSkipped?.({
            errno,
            ownerSessionId: record.sessionId!,
          });
          return;
        }
        yield record;
      })());
      const enqueue = vi.fn(async () => undefined);
      const quarantine = vi.fn(async () => undefined);
      const runtime = new BackgroundWorkHandoffRecoveryRuntime({
        streamRecoverableBackgroundWorkTurnRecords: recoveryStream,
        deferWorkerValidatedBackgroundWorkHandoffRecovery: vi.fn(),
        recoverPendingBackgroundWorkHandoffs: vi.fn(async () => 0),
        quarantineCorruptBackgroundWorkHandoffRecoveryOwner: quarantine,
      });

      await expect(runtime.recover(emptyHandoffQueue(enqueue))).resolves.toBeUndefined();
      await expect(runtime.recover(emptyHandoffQueue(enqueue))).resolves.toBeUndefined();
      expect(enqueue).not.toHaveBeenCalled();

      await expect(runtime.recover(emptyHandoffQueue(enqueue))).resolves.toBeUndefined();
      expect(enqueue).toHaveBeenCalledOnce();
      expect(recoveryStream).toHaveBeenCalledTimes(3);
      expect(quarantine).not.toHaveBeenCalled();

      await expect(runtime.recover(emptyHandoffQueue(enqueue))).resolves.toBeUndefined();
      expect(recoveryStream).toHaveBeenCalledTimes(3);
    },
  );

  it('terminally disposes EBADMSG owners once while leaving the clean rescan recoverable', async () => {
    let corrupted = true;
    const recoveryStream = vi.fn((
      _signal?: AbortSignal,
      onEvidenceOwnerSkipped?: (skip: TurnRecordRecoveryEvidenceSkip) => void,
    ) => (async function* () {
      if (corrupted) {
        onEvidenceOwnerSkipped?.({
          errno: 'EBADMSG',
          ownerSessionId: 'api:corrupt-owner',
          sourceChannelId: 'api:corrupt-owner',
          sourceFingerprint: 'a'.repeat(64),
          sourceArchiveFingerprint: 'b'.repeat(64),
          sourceArchivePaths: ['/tmp/corrupt-owner.jsonl'],
        });
      }
    })());
    const quarantine = vi.fn(async () => { corrupted = false; });
    const runtime = new BackgroundWorkHandoffRecoveryRuntime({
      streamRecoverableBackgroundWorkTurnRecords: recoveryStream,
      deferWorkerValidatedBackgroundWorkHandoffRecovery: vi.fn(),
      recoverPendingBackgroundWorkHandoffs: vi.fn(async () => 0),
      quarantineCorruptBackgroundWorkHandoffRecoveryOwner: quarantine,
    });

    await expect(runtime.recover(emptyHandoffQueue())).resolves.toBeUndefined();
    await expect(runtime.recover(emptyHandoffQueue())).resolves.toBeUndefined();
    await expect(runtime.recover(emptyHandoffQueue())).resolves.toBeUndefined();

    expect(quarantine).toHaveBeenCalledOnce();
    expect(quarantine).toHaveBeenCalledWith({
      errno: 'EBADMSG',
      ownerSessionId: 'api:corrupt-owner',
      sourceChannelId: 'api:corrupt-owner',
      sourceFingerprint: 'a'.repeat(64),
      sourceArchiveFingerprint: 'b'.repeat(64),
      sourceArchivePaths: ['/tmp/corrupt-owner.jsonl'],
    });
    expect(recoveryStream).toHaveBeenCalledTimes(2);
  });

  it.each(['ESTALE', 'EBADMSG'])(
    'does not latch a stream-level %s evidence failure',
    async (code) => {
      const retryableEvidenceError = new TurnRecordRecoveryEvidenceError(
        `retryable evidence failure: ${code}`,
        { code },
      );
      let fail = true;
      const recoveryStream = vi.fn(() => (async function* () {
        if (fail) {
          fail = false;
          throw retryableEvidenceError;
        }
      })());
      const runtime = new BackgroundWorkHandoffRecoveryRuntime({
        streamRecoverableBackgroundWorkTurnRecords: recoveryStream,
        deferWorkerValidatedBackgroundWorkHandoffRecovery: vi.fn(),
        recoverPendingBackgroundWorkHandoffs: vi.fn(async () => 0),
        quarantineCorruptBackgroundWorkHandoffRecoveryOwner: vi.fn(async () => undefined),
      });

      await expect(runtime.recover(emptyHandoffQueue())).rejects.toBe(retryableEvidenceError);
      await expect(runtime.recover(emptyHandoffQueue())).resolves.toBeUndefined();
      await expect(runtime.recover(emptyHandoffQueue())).resolves.toBeUndefined();

      expect(recoveryStream).toHaveBeenCalledTimes(2);
    },
  );
});
