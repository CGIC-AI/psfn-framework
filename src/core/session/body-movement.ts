import { parseToolObservationMetadata, type ToolObservationMetadata } from './tool-observation.js';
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
