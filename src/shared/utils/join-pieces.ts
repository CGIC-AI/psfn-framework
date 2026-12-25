/**
 * Pieces of a reply on their way to another process, joined for each pass of the
 * event loop. The other side closes a connection that sends more messages at once
 * than it holds, and a reply's pieces do come at once: after any pause of the
 * provider or of this process, and when they were held back until the reply was
 * complete.
 */
export function joinPieces(send: (text: string) => void): { add(text: string): void; flush(): void } {
  let waiting = '';
  const flush = (): void => {
    const text = waiting;
    waiting = '';
    if (text) send(text);
  };
  return {
    add(text) {
      if (!waiting) setImmediate(flush);
      waiting += text;
    },
    flush,
  };
}
