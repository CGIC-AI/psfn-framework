import type { SessionEntry } from '../../../core/session/types.js';
import type { PersonaPreamblePort } from '../../../core/identity/persona-preamble.js';
import { injectPromptRuntimeTokens } from '../../../core/identity/prompt-runtime.js';
import type { ExtractedFact, PurrMemory } from '../types.js';
import { parseFactsXml } from './parser.js';
import { bodyMovementLine } from '../../../core/session/body-movement.js';
import {
  buildExtractionEntryChunks,
  formatExtractionTranscript,
  mergeExtractedFactGroups,
  selectExtractionTranscript,
} from './chunk-compose.js';
import {
  buildExtractionNamingGuidance,
  type ExtractionParticipantNames,
} from './naming.js';
import { buildExperientialSelfDirectedExtractionGuidance } from './self-directed.js';

export const EXTRACTION_CHUNK_LLM_CONCURRENCY = 2;

export function formatExistingFactsSection(
  existing: readonly Pick<PurrMemory, 'type' | 'text'>[],
): string {
  return existing
    .map(m => `- [${m.type}] ${m.text}`)
    .join('\n') || '(none yet)';
}

export interface ExtractionChunkPromptContext {
  extractionPrompt: string;
  existingFacts: string;
  participantNames: ExtractionParticipantNames;
  characterName: string | undefined;
  experientialCompanionName: string | undefined;
  /** E6.1: soft persona framing prepended before the schema-bound task prompt. */
  personaPreamble: PersonaPreamblePort | null | undefined;
  /** Policy-eligible Automata Bus layer, already validated and bounded. */
  automataBusPrompt?: string;
}

export function renderExtractionChunkPrompt(
  chunkEntries: SessionEntry[],
  context: ExtractionChunkPromptContext,
): string {
  const companionName = context.participantNames.companionName ?? context.characterName;
  const renderedPrompt = injectPromptRuntimeTokens(context.extractionPrompt)
    .replace('{existing_facts}', context.existingFacts)
    .replace('{recent_messages}', formatExtractionTranscript(chunkEntries, {
      charName: companionName,
      userName: context.participantNames.userName,
    }));
  const namingGuidance = buildExtractionNamingGuidance(context.participantNames);
  const selfDirectedGuidance = context.experientialCompanionName
    ? buildExperientialSelfDirectedExtractionGuidance(context.experientialCompanionName)
    : undefined;
  // Configured extraction prompts may predate the subject-evidence contract.
  // Keep its source-bound attribution requirement on the runtime path too.
  const subjectAttributionGuidance = context.experientialCompanionName
    ? undefined
    : 'Conversational subject attribution: For each fact, include source_message_ids, '
      + 'source_speaker_name, and subject_name, including when the subject is the source speaker. '
      + 'Use the supporting transcript message IDs and the actual participant names. '
      + 'The person speaking or owning a DM is not automatically the subject of every fact. '
      + 'Never invent a subject_contact_id; omit it unless explicitly supplied with the transcript '
      + 'and bound to the named subject. Preserve named third-party facts with their subject_name '
      + 'and the speaker as source; contact resolution happens after extraction. '
      + 'Include durable companion preferences, commitments, and self-knowledge from assistant replies, '
      + 'using the companion name as source and subject where appropriate. For human facts, cite '
      + 'the human evidence as well as any companion paraphrase. These attribution requirements also apply to direct messages.';
  const bodyMovementGuidance = chunkEntries.some(entry => bodyMovementLine(entry) !== null)
    ? 'Lines marked [body movement] were not spoken. They record what '
      + `${companionName ?? 'the companion'} really did with the body that a screen can show, `
      + 'so words that refer to it are true, not imagined. A movement alone is no fact to extract.'
    : undefined;
  const taskPrompt = [
    renderedPrompt, bodyMovementGuidance, subjectAttributionGuidance, namingGuidance, selfDirectedGuidance,
  ]
    .filter((section): section is string => Boolean(section))
    .join('\n\n');
  if (context.automataBusPrompt) {
    // Stable public worker prompt order: inherited subsystem identity, bounded
    // Bus guidance/briefing, then the strict extraction task and schema.
    return [
      context.personaPreamble?.build('memory_extraction'),
      context.automataBusPrompt,
      taskPrompt,
    ].filter((section): section is string => Boolean(section)).join('\n\n');
  }
  // Preserve the pre-Bus prompt byte-for-byte when no eligible formation was
  // injected (including the latency-sensitive memory retrieval lane).
  return context.personaPreamble
    ? context.personaPreamble.prepend('memory_extraction', taskPrompt)
    : taskPrompt;
}

export function resolveExtractionChunkRequestId(
  requestId: string,
  chunkCount: number,
  index: number,
): string {
  return chunkCount > 1 ? `${requestId}:chunk:${index + 1}` : requestId;
}

export interface ExtractionLlmPassInput {
  recentEntries: SessionEntry[];
  useCompositionalExtraction: boolean;
  promptContext: ExtractionChunkPromptContext;
  requestId: string;
  /**
   * Completes one chunk's model call. Kept as a port so the durable work-spec
   * construction (preemptionProtected / welfareGrantJobId) stays on the
   * sanctioned welfare path in orchestrator.ts.
   */
  completeChunk: (prompt: string, chunkRequestId: string) => Promise<string>;
}

export interface ExtractionLlmPassResult {
  chunkCount: number;
  rawParsedFactCount: number;
  mergedParsedFacts: ExtractedFact[];
  crossChunkDeduplicatedCount: number;
}

export async function executeExtractionLlmPass(
  input: ExtractionLlmPassInput,
): Promise<ExtractionLlmPassResult> {
  const transcriptEntries = selectExtractionTranscript(input.recentEntries);
  const entryChunks = input.useCompositionalExtraction
    ? buildExtractionEntryChunks(transcriptEntries)
    : [transcriptEntries];
  const parsedFactGroups = await mapWithConcurrency(
    entryChunks,
    EXTRACTION_CHUNK_LLM_CONCURRENCY,
    async (chunkEntries, index): Promise<ExtractedFact[]> => {
      const prompt = renderExtractionChunkPrompt(chunkEntries, input.promptContext);
      const chunkRequestId = resolveExtractionChunkRequestId(
        input.requestId,
        entryChunks.length,
        index,
      );
      const content = await input.completeChunk(prompt, chunkRequestId);
      return parseFactsXml(content);
    },
  );
  const rawParsedFactCount = parsedFactGroups
    .reduce((total, group) => total + group.length, 0);
  const mergedParsedFacts = mergeExtractedFactGroups(parsedFactGroups);
  return {
    chunkCount: entryChunks.length,
    rawParsedFactCount,
    mergedParsedFacts,
    crossChunkDeduplicatedCount: Math.max(0, rawParsedFactCount - mergedParsedFacts.length),
  };
}

export async function mapWithConcurrency<T, U>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<U>,
): Promise<U[]> {
  const results = new Array<U>(items.length);
  let nextIndex = 0;
  let firstError: unknown;
  const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), items.length);

  async function worker(): Promise<void> {
    while (nextIndex < items.length && firstError === undefined) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        const item = items[index];
        if (item === undefined) continue;
        results[index] = await mapper(item, index);
      } catch (error) {
        firstError ??= error;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (firstError !== undefined) throw firstError;
  return results;
}
