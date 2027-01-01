import { clamp } from '../ease.js';
import { isWord } from './catalog.js';

/*
 * Who may direct her from outside the page, and what they may learn. The address rules follow section 6.4 of the
 * specification, the contact rules section 5.4.
 */

/** What the person lets a controller do and know. Each can be taken back at any time. */
export interface Permissions {
  /** Direct her. */
  readonly commands: boolean;
  /** Get what the person writes to it. */
  readonly text: boolean;
  /** Hear where she is touched. */
  readonly contact: boolean;
}

/** Why an address cannot be used: no address of a socket, not encrypted, not on the list, or a page that must not connect at all. */
export type AddressRefusal = 'invalid' | 'insecure' | 'unlisted' | 'page';

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
const parse = (address: string): URL | null => (URL.canParse(address) ? new URL(address) : null);
const isLocal = (url: URL): boolean => LOOPBACK.includes(url.hostname);

/**
 * Where to connect to. `wss` goes only to an address in `allowed`; `ws` only from a page on this computer to this
 * computer. `page` is the origin of the page; one without a proper origin, as in some packaged apps, connects nowhere.
 */
export function checkAddress(address: string, page: string, allowed: readonly string[]): URL | AddressRefusal {
  const from = parse(page);
  if (!from || !(from.protocol === 'https:' || (from.protocol === 'http:' && isLocal(from)))) return 'page';
  const url = parse(address);
  // Whatever an address carries besides the place ends up in logs, so a token must not be in there.
  if (!url || !/^wss?:$/u.test(url.protocol) || url.username || url.password || url.search || url.hash || /[?#]/u.test(address)) return 'invalid';
  if (url.protocol === 'ws:') return isLocal(url) && isLocal(from) ? url : 'insecure';
  return allowed.some(one => parse(one)?.href === url.href) ? url : 'unlisted';
}

/** The person touches her right now: with what, such as `userRight`, where, and how firmly from 0 to 1. */
export interface Touch { readonly source: string; readonly region: string; readonly intensity: number }

/** `intensity` is that of the first step in `begin` and the highest in `end`. It only says which of two was firmer. */
export type ContactEvent = { readonly source: string; readonly region: string; readonly tick: number; readonly intensity: number } & (
  | { readonly phase: 'begin' }
  | { readonly phase: 'end'; readonly durationMs: number }
);

const MOST_CONTACTS = 16;
/** Steps in a row that make a contact, and that end it. */
const BEGINS = 2;
const ENDS = 3;

interface Pair { readonly source: string; readonly region: string; readonly first: number; readonly initial: number; last: number; peak: number; begun: boolean }

/** Makes single contacts out of what touches her in each step. Every `begin` gets its `end`, unless everything is forgotten. */
export class ContactLog {
  private readonly pairs = new Map<string, Pair>();
  private step = 0;

  /** Call it once a step. */
  advance(touches: readonly Touch[], tick: () => number): readonly ContactEvent[] {
    this.step += 1;
    const events: ContactEvent[] = [];
    for (const { source, region, intensity } of touches) {
      if (!isWord(source) || !isWord(region)) continue;
      const key = `${source} ${region}`;
      const firm = clamp(intensity || 0, 0, 1);
      const pair = this.pairs.get(key) ?? { source, region, first: this.step, initial: firm, last: this.step, peak: 0, begun: false };
      pair.last = this.step;
      pair.peak = Math.max(pair.peak, firm);
      this.pairs.set(key, pair);
    }
    for (const [key, pair] of this.pairs) {
      const { source, region, first, last, initial } = pair;
      const gone = this.step - last;
      if (!pair.begun) {
        if (gone > 0) this.pairs.delete(key);
        else if (last - first + 1 >= BEGINS && this.active < MOST_CONTACTS) {
          pair.begun = true;
          events.push({ phase: 'begin', source, region, tick: tick(), intensity: initial });
        }
      } else if (gone >= ENDS) {
        this.pairs.delete(key);
        events.push(ended(pair, tick()));
      }
    }
    return events;
  }

  /** Nothing can touch her for now: ends at once whatever was told of. */
  flush(tick: () => number): readonly ContactEvent[] {
    const begun = [...this.pairs.values()].filter(pair => pair.begun);
    this.pairs.clear();
    return begun.map(pair => ended(pair, tick()));
  }

  /** Nobody may hear of them any more. */
  forget(): void { this.pairs.clear(); }

  private get active(): number { return [...this.pairs.values()].filter(({ begun }) => begun).length; }
}

const ended = ({ source, region, first, last, peak }: Pair, tick: number): ContactEvent =>
  ({ phase: 'end', source, region, tick, intensity: peak, durationMs: Math.round((last - first + 1) * 1000 / 60) });
