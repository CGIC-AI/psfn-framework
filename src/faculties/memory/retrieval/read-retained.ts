/**
 * Read store pages until `limit` rows pass `isRetained` or the store runs out.
 * Filtering one bounded read instead would let removed rows use up the limit
 * and hide the rows behind them (psfn-framework-ik47b.4).
 */
export async function readRetained<Row>(input: {
  limit: number;
  readPage: (offset: number) => Row[] | Promise<Row[]>;
  rowId: (row: Row) => string;
  isRetained: (row: Row) => boolean | Promise<boolean>;
}): Promise<Row[]> {
  const retained: Row[] = [];
  const seen = new Set<string>();
  for (let offset = 0; ; offset += input.limit) {
    const page = await input.readPage(offset);
    const unseen = page.filter(row => !seen.has(input.rowId(row)));
    for (const row of unseen) {
      seen.add(input.rowId(row));
      if (await input.isRetained(row)) retained.push(row);
      if (retained.length >= input.limit) return retained;
    }
    // A short page is the last one. A page of known rows would repeat forever.
    if (page.length < input.limit || unseen.length === 0) return retained;
  }
}
