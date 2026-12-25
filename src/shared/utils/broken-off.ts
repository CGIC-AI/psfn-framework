/** What somebody had said when they were interrupted. It shows, unless a sentence had just ended. */
export function markBrokenOff(text: string): string {
  const said = text.trimEnd();
  return /[\p{L}\p{N},;:]$/u.test(said) ? `${said} —` : said;
}
