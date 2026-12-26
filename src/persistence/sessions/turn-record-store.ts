import {
  TURN_RECORD_RECOVERY_STRUCTURAL_EVIDENCE_CODE,
  TurnRecordRecoveryEvidenceError,
} from '../../core/agent/background-work/recovery-contract.js';
import type { TurnRecord } from '../../shared/contracts/runtime.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import {
  createTurnRecordReadingProcess,
  TurnRecordCatchUp,
  type TurnRecordReading,
} from './turn-record-catch-up.js';
import {
  coverageOfAppendedLine,
  coversTurnRecordFiles,
  listTurnRecordFiles,
  readTurnRecordLine,
} from './turn-record-files.js';
import {
  canonicalTurnId,
  settleTurnRecordTexts,
  turnRecordRow,
  type OpenTurnRecordHandoff,
  type TurnRecordAnswer,
  type TurnRecordRow,
  type TurnRecordRows,
} from './turn-record-rows.js';
import {
  createTurnRecordSharedStore,
  resolveTurnRecordStaticPrompt,
  resolveTurnRecordToolDefinitions,
  resolveTurnRecordWirePayload,
  slimTurnRecordStaticPromptForAppend,
  slimTurnRecordToolDefinitionsForAppend,
  slimTurnRecordWirePayloadForAppend,
} from './turn-record-shared-store.js';
import type { TurnRecordIdentityLookup, TurnRecordStorePort } from './turn-record-store-port.js';
import {
  appendTurnRecordWithRotation,
  normalizeTurnRecord,
  TURN_RECORD_SEGMENT_MAX_BYTES,
  turnRecordsDir,
} from './turn-records.js';

const log = createComponentLogger('TurnRecords');

/** How often a question is asked again because the files moved on under it. */
const QUESTION_ATTEMPTS = 10;
const OPEN_HANDOFFS_PAGE = 100;

export interface TurnRecordStoreOptions {
  /** The database's copy of the files. A store without one writes the files and cannot be asked. */
  readonly rows?: TurnRecordRows;
  readonly reading?: TurnRecordReading;
  readonly segmentMaxBytes?: number;
  /** Runs under the channel's rotation lock immediately before the durable append. */
  readonly assertWritable?: (record: TurnRecord) => void;
}

export function createTurnRecordStore(
  sessionsDir: string,
  options: TurnRecordStoreOptions = {},
): TurnRecordStorePort {
  const sharedStore = createTurnRecordSharedStore(turnRecordsDir(sessionsDir));
  const catchUp = options.rows && new TurnRecordCatchUp(
    options.rows,
    options.reading ?? createTurnRecordReadingProcess(sessionsDir),
  );
  /** The last row of each channel that is still being written. */
  const writing = new Map<string, Promise<void>>();
  const seenCovered = new Set<string>();

  const database = (): TurnRecordRows => {
    if (!options.rows) throw new Error('Recorded turns are read from the companion database, and this store has none');
    return options.rows;
  };

  /**
   * Answers from the database once it holds the channels' files as they are.
   * That is compared for every answer, because other processes write here too;
   * it costs a listing and the files' sizes, and opens none of them.
   */
  const ask = async <T>(
    channelIds: readonly string[],
    question: () => Promise<TurnRecordAnswer<T>>,
    signal?: AbortSignal,
  ): Promise<readonly T[]> => {
    for (let attempt = 0; attempt < QUESTION_ATTEMPTS; attempt += 1) {
      await Promise.all(channelIds.map(channelId => writing.get(channelId)));
      signal?.throwIfAborted();
      const before = listTurnRecordFiles(sessionsDir, channelIds);
      const { covered, rows } = await question();
      const isBehind = (files: typeof before) => (channelId: string): boolean => !coversTurnRecordFiles(
        covered.filter(file => file.channelId === channelId),
        files.get(channelId)!,
      );
      let behind = channelIds.filter(isBehind(before));
      if (behind.length > 0) {
        // A turn recorded between the listing and the answer is in the answer.
        behind = behind.filter(isBehind(listTurnRecordFiles(sessionsDir, behind)));
      }
      if (behind.length === 0) {
        for (const channelId of channelIds) seenCovered.add(channelId);
        return rows;
      }
      if (!behind.some(channelId => writing.has(channelId))) await catchUp!.read(behind, signal);
    }
    throw new Error('Turn record files kept changing while the database was read');
  };

  return {
    appendTurnRecord: async (record, readChat) => {
      const { channelId } = record;
      // Content-address duplicated tool definitions (bead hgw3.3), captured
      // wire bodies (bead hgw3-80f6), and the session-stable static system
      // prompt prefix (bead auiu) before the rotation-aware append (bead
      // hgw3.4). Each projection touches an independent field, so ordering is
      // irrelevant.
      const slimmed = slimTurnRecordStaticPromptForAppend(
        slimTurnRecordWirePayloadForAppend(
          slimTurnRecordToolDefinitionsForAppend(normalizeTurnRecord(record, channelId), sharedStore),
          sharedStore,
        ),
        sharedStore,
      );
      const appended = appendTurnRecordWithRotation(
        sessionsDir,
        slimmed,
        options.segmentMaxBytes ?? TURN_RECORD_SEGMENT_MAX_BYTES,
        options.assertWritable,
      );
      const { rows } = options;
      const moved = coverageOfAppendedLine(appended);
      if (!rows || !moved) return;
      const place = {
        segment: appended.segment,
        offset: moved.from?.coveredBytes ?? 0,
        bytes: appended.line.length - 1,
      };
      const settle = (row: TurnRecordRow): TurnRecordRow => {
        const { channelId: chatChannelId, texts } = readChat();
        return settleTurnRecordTexts({ ...row, chatChannelId }, texts);
      };
      const writeRow = async (): Promise<void> => {
        try {
          const written = turnRecordRow(appended.record, place);
          const row = settle(written);
          if (!await rows.append({ channelId, segment: place.segment, ...moved, rows: [row] })) return;
          // Who took a message out of the chat in between did not find this row
          // yet, so its texts have to go from here.
          const now = settle(written);
          if (now.userText !== row.userText || now.assistantText !== row.assistantText) {
            await rows.forgetTexts(channelId, place);
          }
        } catch (error) {
          // The turn is on record. The next question finds the file longer
          // than what the database holds and has the rest read.
          log.warn('turn record row was not written; the next question has it read from the file', {
            channelId,
            turnId: record.turnId,
            error: toErrorMessage(error),
          });
        }
      };
      // One after the other: a row only counts right behind the one before it.
      const written = (writing.get(channelId) ?? Promise.resolve()).then(writeRow);
      writing.set(channelId, written);
      await written;
      if (writing.get(channelId) === written) writing.delete(channelId);
    },

    awaitCovered: async (channelIds, signal) => {
      const unknown = [...new Set(channelIds)].filter(channelId => !seenCovered.has(channelId));
      if (unknown.length > 0) await ask(unknown, () => database().coverage(unknown), signal);
    },

    lookupTurnRecordOwners: async (turnIdsByChannel, signal) => {
      const channelIds = [...turnIdsByChannel.keys()];
      const turns = [...turnIdsByChannel].flatMap(([channelId, turnIds]) => (
        [...new Set(turnIds.map(canonicalTurnId))].map(turnId => ({ channelId, turnId }))
      ));
      if (turns.length === 0) return new Map();
      const claims = await ask(channelIds, () => database().claims(channelIds, turns), signal);
      const lookup = (channelId: string, turnId: string): TurnRecordIdentityLookup<string> => {
        const said = claims.filter(claim => claim.channelId === channelId);
        const claim = said.find(({ turnId: named }) => named === turnId);
        // A line that does not say whose it is could be any turn's second one.
        if (said.some(({ turnId: named }) => named === null)
          || (claim && (claim.lines > 1 || claim.readable === 0))) return { kind: 'duplicated' };
        return claim ? { kind: 'unique', record: claim.logicalSessionId! } : { kind: 'missing' };
      };
      return new Map([...turnIdsByChannel].map(([channelId, turnIds]) => [
        channelId,
        new Map(turnIds.map(turnId => [turnId, lookup(channelId, canonicalTurnId(turnId))])),
      ]));
    },

    lookupTurnRecord: async (channelId, turnId, signal) => {
      const canonical = canonicalTurnId(turnId);
      const [line, second] = await ask(
        [channelId],
        () => database().linesOfTurn(channelId, canonical),
        signal,
      );
      if (!line) return { kind: 'missing' };
      const { record } = line;
      return second || line.turnId === null || record === null
        ? { kind: 'duplicated' }
        : { kind: 'unique', record: { ...line, record } };
    },

    assertNoFileMissing: (channelIds) => { assertNoFileMissing(sessionsDir, channelIds); },

    readTurnRecordsBackwards: (channelId, limit, before) => (
      ask([channelId], () => database().linesBackwards(channelId, limit, before))
    ),

    async *streamTurnRecordsForRecovery(channelIds, signal) {
      assertNoFileMissing(sessionsDir, channelIds);
      // Channels that only the database still knows were purged by a release
      // that does not know the rows. Asking about them too removes those.
      const all = [...new Set([...channelIds, ...await database().coveredChannelIds()])];
      let page: readonly OpenTurnRecordHandoff[];
      let after: OpenTurnRecordHandoff | undefined;
      do {
        page = await ask(all, () => database().openHandoffs(all, OPEN_HANDOFFS_PAGE, after), signal);
        for (const handoff of page) {
          signal?.throwIfAborted();
          yield projectTurnRecordRecoveryCandidate(handoff);
        }
        after = page.at(-1);
      } while (page.length === OPEN_HANDOFFS_PAGE);
    },

    readFullTurnRecord: async (channelId, { place, record }) => {
      const line = await readTurnRecordLine(sessionsDir, channelId, place);
      const full = normalizeTurnRecord(JSON.parse(line.toString('utf8')) as unknown, channelId);
      if (full.turnId !== record.turnId) {
        throw new Error(`Turn ${record.turnId} is no longer where the database says; its file was rewritten`);
      }
      // Fail closed: a dangling ref is a loud error (hgw3.3).
      return resolveTurnRecordStaticPrompt(
        resolveTurnRecordWirePayload(resolveTurnRecordToolDefinitions(full, sharedStore), sharedStore),
        sharedStore,
      );
    },
  };
}

function assertNoFileMissing(sessionsDir: string, channelIds: readonly string[]): void {
  for (const [channelId, files] of listTurnRecordFiles(sessionsDir, channelIds)) {
    if (files.every((file, index) => file.segment === index + 1)) continue;
    throw new TurnRecordRecoveryEvidenceError(
      `Turn record files are missing for ${channelId}: `
      + `found ${String(files.length)} through number ${String(files.at(-1)?.segment)}`,
      { code: TURN_RECORD_RECOVERY_STRUCTURAL_EVIDENCE_CODE },
    );
  }
}

/** The identity-only TurnRecord shape that startup replay and its bounded retry index need. */
function projectTurnRecordRecoveryCandidate(
  { record, repairedHandoff, originalFingerprint }: OpenTurnRecordHandoff,
): TurnRecord {
  return {
    schemaVersion: record.schemaVersion,
    turnId: record.turnId,
    requestId: record.requestId,
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    channelId: record.channelId,
    channelType: record.channelType,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    status: record.status,
    userMessage: { role: 'user', content: '', timestamp: record.userMessage.timestamp },
    toolCalls: [],
    extractedMemoryIds: [],
    concernDeltaRefs: [],
    contactDeltaRefs: [],
    versionPointers: record.versionPointers,
    provenanceRefs: [],
    backgroundWorkHandoff: repairedHandoff ?? record.backgroundWorkHandoff,
    ...(originalFingerprint ? { recoveryOriginalManifestFingerprint: originalFingerprint } : {}),
  };
}
