/** How long to wait before looking again whether the other side reads. */
const CONGESTED_MS = 20;

/**
 * Pieces of a reply on their way to another process, joined for each pass of the
 * event loop, and for as long as the other side does not read what it was sent.
 * A connection that holds too many messages is closed, and a reply's pieces do
 * come at once: after any pause of the provider or of this process, and when
 * they were held back until the reply was complete.
 */
export function joinPieces(
  send: (text: string) => void,
  congested: () => boolean = () => false,
): { add(text: string): void; flush(): void } {
  let waiting = '';
  const flush = (): void => {
    const text = waiting;
    waiting = '';
    if (text) send(text);
  };
  const pass = (): void => {
    if (waiting && congested()) setTimeout(pass, CONGESTED_MS);
    else flush();
  };
  return {
    add(text) {
      if (!waiting) setImmediate(pass);
      waiting += text;
    },
    flush,
  };
}
