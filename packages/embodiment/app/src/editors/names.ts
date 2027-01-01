/** The name that somebody has typed, as files can have it. Empty when nothing of it is left. */
export function idOf(name: string): string {
  const plain = name.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9_-]+/gu, '-').replace(/^[^A-Za-z]+|-+$/gu, '').slice(0, 60);
  // That is the person who watches, and nothing else may be called so.
  return plain === 'viewer' ? 'viewer-1' : plain;
}

/** This name, or the next one like it that nobody has. */
export function freeId(name: string, taken: (id: string) => boolean): string {
  const id = idOf(name) || 'unnamed';
  if (!taken(id)) return id;
  let number = 2;
  const stem = id.replace(/-\d+$/u, '');
  while (taken(`${stem}-${number}`)) number += 1;
  return `${stem}-${number}`;
}
