import { isRecord } from '../../shared/utils/types.js';

/** Document, `durable`, collection, row. */
const ROW_DEPTH = 4;

/**
 * Answers what `JSON.parse` answers for the joined pieces, but parses every row
 * of the snapshot by itself. The audit log only ever grows, and one call for
 * the whole document holds up the process that carries the model calls of the
 * fleet. Rows are found by their brackets alone: a later release may lay out
 * the file as it likes.
 */
export async function parseSnapshotDocument(pieces: AsyncIterable<string>): Promise<unknown> {
  const rows: unknown[] = [];
  // The document, with the number of a row in brackets where the row stood.
  let frame = '';
  let row = '';
  let depth = 0;
  let inText = false;
  let escaped = false;

  for await (const piece of pieces) {
    let taken = 0;
    for (let at = 0; at < piece.length; at += 1) {
      const character = piece[at];
      if (escaped) {
        escaped = false;
      } else if (inText) {
        if (character === '\\') escaped = true;
        else if (character === '"') inText = false;
      } else if (character === '"') {
        inText = true;
      } else if (character === '{' || character === '[') {
        depth += 1;
        if (depth === ROW_DEPTH) {
          frame += piece.slice(taken, at);
          taken = at;
        }
      } else if (character === '}' || character === ']') {
        if (depth === ROW_DEPTH) {
          frame += `[${rows.length}]`;
          rows.push(JSON.parse(row + piece.slice(taken, at + 1)));
          row = '';
          taken = at + 1;
        }
        depth -= 1;
      }
    }
    if (depth < ROW_DEPTH) frame += piece.slice(taken);
    else row += piece.slice(taken);
  }

  // A list this deep can only be the number of a row: every other one was cut out.
  const putRowsBack = (value: unknown, valueDepth: number): unknown => {
    if (Array.isArray(value)) {
      return valueDepth === ROW_DEPTH
        ? rows[value[0]]
        : value.map(member => putRowsBack(member, valueDepth + 1));
    }
    if (isRecord(value)) {
      for (const key of Object.keys(value)) value[key] = putRowsBack(value[key], valueDepth + 1);
    }
    return value;
  };
  // A text that ends inside a row leaves the frame open, and is refused here.
  return putRowsBack(JSON.parse(frame), 1);
}
