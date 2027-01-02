/** Where in the app something went wrong. */
export const PLACES = ['app', 'picture', 'sample', 'figure', 'world', 'room', 'sound', 'connection'] as const;
export type Place = typeof PLACES[number];
/** What kinds of errors browsers and the engine have. Any other counts as `Error`. */
const KINDS = [
  'Error', 'AbortError', 'ArchiveError', 'AvatarModelError', 'ConstraintError', 'DataCloneError', 'DataError', 'EncodingError', 'InvalidStateError', 'NetworkError', 'NotAllowedError',
  'NotFoundError', 'NotReadableError', 'NotSupportedError', 'OperationError', 'QuotaExceededError', 'RangeError', 'ReadOnlyError', 'ReferenceError', 'SecurityError', 'SyntaxError',
  'TimeoutError', 'TransactionInactiveError', 'TypeError', 'UnknownError', 'VersionError',
] as const;

/** `figure.AvatarModelError`: two words from closed lists, and never what the error says, because that may name a file of the person. */
export function codeOf(place: Place, error: unknown): string {
  const name = error instanceof Error || error instanceof DOMException ? error.name : 'Error';
  return `${place}.${KINDS.find(kind => kind === name) ?? 'Error'}`;
}
/** Whether something is such a code. */
export const isCode = (text: string): boolean => {
  const [place, kind, ...rest] = text.split('.');
  return rest.length === 0 && PLACES.some(one => one === place) && KINDS.some(one => one === kind);
};
