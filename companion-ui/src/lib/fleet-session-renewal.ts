/**
 * What the open pages of one browser, the app and the Garden, tell each other about the session they
 * share. A renewal replaces it for all of them and closes every socket that the old one had opened.
 * So a page renews when it is time, not when it is opened, and not into a conversation on another page.
 */
const RENEWAL_KEY = 'psfn-fleet-session-renewal';
/** Held for as long as somebody talks on a page; the browser lets go of it when the page is gone. */
const CONVERSATION_LOCK = 'fleet-session-conversation';

interface Renewal {
  readonly renewedAtMs: number;
  readonly idleExpiresAtMs: number;
}

/** Only used where the browser keeps nothing for a page. */
let unkept: string | null = null;
let endConversation: (() => void) | null = null;

export function rememberRenewal(renewal: Renewal): void {
  const value = JSON.stringify(renewal);
  try {
    localStorage.setItem(RENEWAL_KEY, value);
  } catch {
    unkept = value;
  }
}

/** When the next renewal is due, and until when a conversation may put it off. Null while nothing is known. */
export function renewalTimes(): { readonly dueAtMs: number; readonly latestAtMs: number; readonly idleExpiresAtMs: number } | null {
  let kept = unkept;
  try {
    kept = localStorage.getItem(RENEWAL_KEY) ?? unkept;
  } catch { /* what this page remembers has to do */ }
  try {
    const { renewedAtMs, idleExpiresAtMs } = JSON.parse(kept ?? 'null') as Renewal;
    // A clock that was set back says nothing about the time that is left.
    if (!Number.isFinite(idleExpiresAtMs) || !(renewedAtMs <= Date.now())) return null;
    const lifeMs = idleExpiresAtMs - renewedAtMs;
    return { dueAtMs: renewedAtMs + Math.floor(lifeMs / 2), latestAtMs: renewedAtMs + Math.floor(lifeMs * 3 / 4), idleExpiresAtMs };
  } catch {
    return null;
  }
}

export function markConversation(underWay: boolean): void {
  if (underWay === (endConversation !== null)) return;
  if (!underWay) {
    endConversation?.();
    endConversation = null;
    return;
  }
  const ended = new Promise<void>((resolve) => { endConversation = resolve; });
  // Without locks a browser cannot renew either.
  void navigator.locks?.request(CONVERSATION_LOCK, { mode: 'shared' }, () => ended);
}

export async function conversationUnderWay(): Promise<boolean> {
  const { held = [] } = await navigator.locks?.query() ?? {};
  return held.some(({ name }) => name === CONVERSATION_LOCK);
}

/** `busy`: this page is not to be disturbed now, whatever it has marked. */
export async function renewalDue(busy = false): Promise<boolean> {
  const times = renewalTimes();
  // While nothing is known, the page with the conversation is the one that renews.
  if (!times) return busy || endConversation !== null || !await conversationUnderWay();
  if (Date.now() < times.dueAtMs) return false;
  return Date.now() >= times.latestAtMs || (!busy && !await conversationUnderWay());
}
