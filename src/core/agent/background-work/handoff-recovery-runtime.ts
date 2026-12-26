import type { TurnRecord } from '../../../shared/contracts/runtime.js';
import { createComponentLogger } from '../../../shared/logger.js';
import {
  parseTurnRecordBackgroundWorkHandoffRecovery,
  type BackgroundWorkHandoffRecoveryInput,
  type EnqueueBackgroundWorkInput,
} from './types.js';
import {
  BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE,
  BackgroundWorkHandoffRetryCapacityError,
  TURN_RECORD_RECOVERY_CORRUPT_EVIDENCE_CODE,
  TURN_RECORD_RECOVERY_STRUCTURAL_EVIDENCE_CODE,
  TurnRecordRecoveryEvidenceError,
  isCorruptTurnRecordRecoveryEvidenceSkip,
  isTurnRecordRecoveryEvidenceError,
  type CorruptTurnRecordRecoveryEvidenceSkip,
  type TurnRecordRecoveryEvidenceSkip,
} from './recovery-contract.js';
import { recoverHistoricalBackgroundWorkHandoffs } from './tick-runtime.js';

const log = createComponentLogger('BackgroundWorkHandoffRecovery');

export interface BackgroundWorkHandoffRecoverySessionPort {
  streamRecoverableBackgroundWorkTurnRecords(
    signal?: AbortSignal,
    onEvidenceOwnerSkipped?: (skip: TurnRecordRecoveryEvidenceSkip) => void,
  ): AsyncIterable<TurnRecord>;
  deferWorkerValidatedBackgroundWorkHandoffRecovery(record: TurnRecord): void;
  recoverPendingBackgroundWorkHandoffs(
    limit: number,
    operation: (record: TurnRecord) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<number>;
  quarantineCorruptBackgroundWorkHandoffRecoveryOwner(
    skip: CorruptTurnRecordRecoveryEvidenceSkip,
  ): Promise<void>;
}

/** The durable queue as the recovery sees it. */
export interface BackgroundWorkHandoffQueue {
  recoverHandoff(input: BackgroundWorkHandoffRecoveryInput): Promise<void>;
  /** For each handoff: does the queue already hold exactly this one? Asking changes nothing. */
  acceptedHandoffs(
    inputs: readonly BackgroundWorkHandoffRecoveryInput[],
  ): Promise<readonly boolean[]>;
}

/**
 * Owns the complete startup handoff recovery state machine so SubstrateAgent
 * remains a wiring shell: snapshot-once state, bounded-capacity latch,
 * deterministic evidence latch, concurrent tick deduplication, and abort.
 */
export class BackgroundWorkHandoffRecoveryRuntime {
  private historicalSnapshotRecovered = false;
  private capacityBlocked = false;
  private evidenceBlocked = false;
  private activeRecovery: Promise<void> | null = null;
  private activeAbortController: AbortController | null = null;
  private abortRequested = false;

  constructor(private readonly sessions: BackgroundWorkHandoffRecoverySessionPort) {}

  async recover(queue: BackgroundWorkHandoffQueue): Promise<void> {
    if (this.abortRequested) {
      throw new DOMException('Background work handoff recovery was aborted', 'AbortError');
    }
    if (!this.activeRecovery) {
      const abortController = new AbortController();
      this.activeAbortController = abortController;
      this.activeRecovery = this.run(queue, abortController.signal)
        .catch((error: unknown) => {
          if (error instanceof BackgroundWorkHandoffRetryCapacityError) {
            this.capacityBlocked = true;
          }
          throw error;
        })
        .finally(() => {
          this.activeRecovery = null;
          if (this.activeAbortController === abortController) {
            this.activeAbortController = null;
          }
        });
    }
    await this.activeRecovery;
  }

  abort(): void {
    this.abortRequested = true;
    this.activeAbortController?.abort();
  }

  private async run(
    queue: BackgroundWorkHandoffQueue,
    signal: AbortSignal,
  ): Promise<void> {
    const recoverPending = async (): Promise<void> => {
      await this.sessions.recoverPendingBackgroundWorkHandoffs(
        BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE,
        async (record) => {
          const input = parseTurnRecordBackgroundWorkHandoffRecovery(record);
          if (input.jobs.length > 0) await queue.recoverHandoff(input);
        },
        signal,
      );
    };
    if (this.capacityBlocked) {
      await recoverPending();
      // The pending index cannot exceed this same batch size. A successful
      // drain therefore makes one later durable rescan safe; a failed drain
      // throws and leaves the latch in place.
      this.capacityBlocked = false;
      return;
    }
    if (this.evidenceBlocked) {
      await recoverPending();
      // Structural stream poison gets one quiet tick before a later full
      // enumeration can prove the source clean and reset the latch.
      this.evidenceBlocked = false;
      return;
    }
    if (!this.historicalSnapshotRecovered) {
      const enumerationState = { complete: false, evidenceOwnerSkipped: false };
      const corruptOwners = new Map<string, CorruptTurnRecordRecoveryEvidenceSkip>();
      const records = this.sessions.streamRecoverableBackgroundWorkTurnRecords(
        signal,
        (skip) => {
          if (skip.errno === TURN_RECORD_RECOVERY_CORRUPT_EVIDENCE_CODE) {
            if (!isCorruptTurnRecordRecoveryEvidenceSkip(skip)) {
              throw new TurnRecordRecoveryEvidenceError(
                'EBADMSG recovery owner is missing exact physical source evidence',
                { code: TURN_RECORD_RECOVERY_CORRUPT_EVIDENCE_CODE },
              );
            }
            if (skip.retired) return;
            corruptOwners.set(skip.ownerSessionId, skip);
          }
          enumerationState.evidenceOwnerSkipped = true;
        },
      );
      const recordsToHandOver = (async function* () {
        for await (const page of inPages(records)) {
          signal.throwIfAborted();
          const accepted = await acceptedByQueue(queue, page);
          for (const [index, record] of page.entries()) {
            if (accepted[index]) continue;
            signal.throwIfAborted();
            yield record;
          }
        }
        enumerationState.complete = true;
      })();
      try {
        await recoverHistoricalBackgroundWorkHandoffs(
          recordsToHandOver,
          async (record) => {
            const input = workerValidatedRecoveryInput(record);
            if (input.jobs.length > 0) await queue.recoverHandoff(input);
          },
          record => this.sessions.deferWorkerValidatedBackgroundWorkHandoffRecovery(record),
        );
        for (const skip of corruptOwners.values()) {
          signal.throwIfAborted();
          await this.sessions.quarantineCorruptBackgroundWorkHandoffRecoveryOwner(skip);
        }
      } catch (error) {
        if (isDeterministicRecoveryEvidenceError(error)) {
          this.evidenceBlocked = true;
        }
        throw error;
      } finally {
        // A complete snapshot need not be enumerated again. Capacity and stream
        // failures leave this false so the explicit latches govern one rescan.
        if (enumerationState.complete && !enumerationState.evidenceOwnerSkipped) {
          this.historicalSnapshotRecovered = true;
          this.evidenceBlocked = false;
        }
      }
    }
    await recoverPending();
  }
}

/** When the history breaks off, what was read before is still handed over. */
async function* inPages(records: AsyncIterable<TurnRecord>): AsyncGenerator<TurnRecord[]> {
  let page: TurnRecord[] = [];
  try {
    for await (const record of records) {
      page.push(record);
      if (page.length < BACKGROUND_WORK_HANDOFF_RECOVERY_BATCH_SIZE) continue;
      yield page;
      page = [];
    }
  } catch (error) {
    if (page.length > 0) yield page;
    throw error;
  }
  if (page.length > 0) yield page;
}

/**
 * Nearly all recorded turns were handed over long ago, and handing one over
 * again costs a write transaction. A page with a faulty record, or one that
 * could not be asked about, counts as new: the queue decides about each
 * handoff and names what is wrong with it.
 */
async function acceptedByQueue(
  queue: BackgroundWorkHandoffQueue,
  page: readonly TurnRecord[],
): Promise<readonly boolean[]> {
  try {
    return await queue.acceptedHandoffs(page.map(workerValidatedRecoveryInput));
  } catch (error) {
    log.warn('Handing over a page of recorded turns without knowing which are new', {
      turns: page.length,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return page.map(() => false);
  }
}

function workerValidatedRecoveryInput(record: TurnRecord): BackgroundWorkHandoffRecoveryInput {
  if (record.status !== 'completed' || !record.backgroundWorkHandoff) {
    throw new TurnRecordRecoveryEvidenceError(
      'Recovery worker returned a record without a completed handoff',
      { code: TURN_RECORD_RECOVERY_STRUCTURAL_EVIDENCE_CODE },
    );
  }
  // The recovery worker validates identity, payload, payload fingerprint, and
  // source-turn fingerprint before it removes old-fat content for IPC.
  const jobs = record.backgroundWorkHandoff.jobs as EnqueueBackgroundWorkInput[];
  const projection = record as TurnRecord & {
    recoveryOriginalManifestFingerprint?: unknown;
  };
  const originalManifestFingerprint = projection.recoveryOriginalManifestFingerprint;
  if (originalManifestFingerprint === undefined) return { jobs };
  if (typeof originalManifestFingerprint !== 'string'
    || !/^[a-f0-9]{64}$/u.test(originalManifestFingerprint)
    || jobs.some(job => job.kind === 'emotion_appraisal')) {
    throw new TurnRecordRecoveryEvidenceError(
      'Recovery worker returned an invalid original manifest proof',
      { code: TURN_RECORD_RECOVERY_STRUCTURAL_EVIDENCE_CODE },
    );
  }
  return { jobs, originalManifestFingerprint };
}

function isDeterministicRecoveryEvidenceError(error: unknown): boolean {
  if (error instanceof AggregateError) {
    return error.errors.some(candidate => isDeterministicRecoveryEvidenceError(candidate));
  }
  if (!isTurnRecordRecoveryEvidenceError(error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === TURN_RECORD_RECOVERY_STRUCTURAL_EVIDENCE_CODE;
}
