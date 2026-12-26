import { RESPONSE_CONTROL_TOOL_NAME } from '../../shared/agent-response-disposition.js';
import { parseToolObservationMetadata, type ToolObservationMetadata } from './tool-observation.js';
import { resolveSessionEntryTurnContext } from './turn-provenance.js';
import type { SessionEntry } from './types.js';

export const EMBODY_TOOL_NAME = 'embody';

/** Begins the sentence that tells her what she shows. The same sentence is kept with the movement. */
export const BODY_MOVEMENT_LEAD = 'You show ';

/** What a tool result says she did with her body. Null for every other tool, and for a movement that was refused. */
export function readBodyMovement(metadata: ToolObservationMetadata): string | null {
  return metadata.toolName === EMBODY_TOOL_NAME
    && metadata.isError === false
    && metadata.contextSummary?.startsWith(BODY_MOVEMENT_LEAD)
    ? metadata.contextSummary.slice(BODY_MOVEMENT_LEAD.length)
    : null;
}

/**
 * A movement as a line of hers, for readers that otherwise get only what was said. Without it "I just waved at you"
 * looks made up to them, and her own memory keeps it as a false claim. Null for every other entry.
 */
export function bodyMovementLine(entry: Pick<SessionEntry, 'role' | 'authorName' | 'metadata'>): string | null {
  // By name first: these readers must not start to depend on what other tools left behind.
  if (entry.role !== 'tool' || entry.authorName !== EMBODY_TOOL_NAME) return null;
  const metadata = parseToolObservationMetadata(entry.metadata);
  const movement = metadata && readBodyMovement(metadata);
  return movement ? `[body movement] ${movement}` : null;
}

/** The newest entries up to the limit. Her movements between them come along uncounted: none may push out a message. */
export function newestWithBodyMovements(entries: readonly SessionEntry[], limit: number): SessionEntry[] {
  let start = entries.length;
  let counted = 0;
  while (start > 0) {
    if (bodyMovementLine(entries[start - 1]!) === null) {
      if (counted === limit) break;
      counted += 1;
    }
    start -= 1;
  }
  return entries.slice(start);
}

/** One damaged row must not end the conversation, so it belongs to no turn. */
export function turnIdOf(entry: SessionEntry): string | null {
  try {
    return resolveSessionEntryTurnContext(entry).turnId;
  } catch {
    return null;
  }
}

/** The turns in which she moved and wrote nothing, on purpose. Words of hers in the same turn were an answer. */
export function turnsAnsweredByMovement(entries: readonly SessionEntry[]): ReadonlySet<string | null> {
  const moved = new Set<string | null>();
  const silent = new Set<string | null>();
  for (const entry of entries) {
    if (entry.role === 'assistant') {
      if (silent.size > 0) silent.delete(turnIdOf(entry));
    } else if (bodyMovementLine(entry) !== null) {
      moved.add(turnIdOf(entry));
    } else if (
      entry.role === 'tool'
      && entry.authorName === RESPONSE_CONTROL_TOOL_NAME
      && parseToolObservationMetadata(entry.metadata)?.isError === false
    ) {
      silent.add(turnIdOf(entry));
    }
  }
  silent.delete(null);
  return new Set([...silent].filter(turnId => moved.has(turnId)));
}
