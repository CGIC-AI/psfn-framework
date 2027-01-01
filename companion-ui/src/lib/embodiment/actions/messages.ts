import { asObject } from '../json.js';
import { CLAIMS, hasKeys, isWord, type Abilities, type ActionResult, type Command } from './catalog.js';
import type { Cue } from './cues.js';
import type { ContactEvent } from './policy.js';
import type { SceneState } from './scheduler.js';

/*
 * Protocol version 1, after section 6.1 of the specification. Its JSON schema files were not supplied, so these are
 * our decisions: the exact fields of every body, that `ready` also names what the person shares, and that a wrong body
 * is answered with `problem` while a wrong envelope ends the session. Our own schemas for both directions are in
 * `packages/embodiment/contracts`, which also sees to it that they say the same as the types here.
 */
export const PROTOCOL = { version: 1, frameBytes: 16 * 1024 } as const;

/** What the person may share beyond what she can do and how it went. */
export const SHARES = ['text', 'contact'] as const;
type Share = typeof SHARES[number];

/** How a command went for a controller. Only there the person can also withhold her, and then the reason is `denied`. */
export type ControllerResult = ActionResult
  | { readonly id: string; readonly tick: number; readonly status: 'rejected'; readonly reason: 'denied' };

/** Close codes of the WebSocket protocol: broken rules, a limit or a deadline passed, a frame too large. */
export type CloseCode = 1002 | 1008 | 1009;

export type RuntimeMessage =
  | { readonly kind: 'hello'; readonly body: { /** Good for one session. */ readonly token: string } }
  | { readonly kind: 'ready'; readonly body: Ready }
  | { readonly kind: 'result'; readonly body: ControllerResult }
  | { readonly kind: 'state'; readonly body: SceneState }
  /** What the person wrote for the controller. */
  | { readonly kind: 'input'; readonly body: { readonly text: string } }
  | { readonly kind: 'contact'; readonly body: ContactEvent }
  /** `refSeq` is the message that could not be used: wrong, or not allowed by the person. */
  | { readonly kind: 'problem'; readonly body: { readonly refSeq: number; readonly reason: 'invalid' | 'denied' } };

/** What she can do here, sent first and again whenever it changes. Pairs of `contact` are over when it is no longer shared. */
export interface Ready {
  readonly capabilities: Abilities;
  readonly state: SceneState;
  readonly shares: readonly Share[];
}

/** One piece of a streamed line, still unchecked: whoever plays it ends the line when something is wrong. */
export interface SpeechChunk {
  /** Where it begins, in samples from the start of the line. */
  readonly offset: unknown;
  /** Mono, 16 bits, little endian, 24,000 a second, as base64. */
  readonly pcm: unknown;
  /** True for the last piece. */
  readonly final: unknown;
  readonly cues: unknown;
}

export type ControllerMessage =
  | { readonly kind: 'welcome' | 'getState' }
  /** Still unchecked; the scheduler reads it with `parseCommand`, as it does for everybody. */
  | { readonly kind: 'command'; readonly body: Readonly<Record<string, unknown>> }
  | { readonly kind: 'cancel'; readonly id: string }
  | { readonly kind: 'audio'; readonly id: string; readonly chunk: SpeechChunk }
  | { readonly kind: 'malformed' };

/** One piece of a streamed line, as it has to be. */
interface AudioPiece {
  readonly id: string;
  readonly offset: number;
  readonly pcm: string;
  readonly final: boolean;
  readonly cues: readonly Cue[];
}
type Nothing = Readonly<Record<never, never>>;
/** What a controller may say, for whoever writes one. */
export type ControllerRequest =
  | { readonly kind: 'welcome'; readonly body: Nothing }
  | { readonly kind: 'getState'; readonly body: Nothing }
  | { readonly kind: 'command'; readonly body: Command }
  | { readonly kind: 'cancel'; readonly body: { readonly id: string } }
  | { readonly kind: 'audio'; readonly body: AudioPiece };

/** A message as it goes over the connection. `seq` counts from 1, for each side on its own. */
export type Framed<Message> = Message extends { readonly kind: infer Kind; readonly body: infer Body }
  ? { readonly v: typeof PROTOCOL.version; readonly session: string; readonly seq: number; readonly kind: Kind; readonly body: Body } : never;

export type ParsedFrame =
  | { readonly ok: true; readonly message: ControllerMessage }
  | { readonly ok: false; readonly code: CloseCode };

const KINDS = ['welcome', 'command', 'cancel', 'getState', 'audio'] as const;
const encoder = new TextEncoder();
export const bytesOf = (text: string): number => encoder.encode(text).length;

export const encodeFrame = (session: string, seq: number, { kind, body }: RuntimeMessage): string =>
  JSON.stringify({ v: PROTOCOL.version, session, seq, kind, body });

/** As long as the longest word of the protocol. */
const LONGEST = 'x'.repeat(64);
/** Bytes for what may still change in a state, such as its posture. */
const SPARE = 512;

/**
 * What of her abilities can be told in one frame, whatever else it has to say: the last names of expressions and
 * gestures are left out until it fits. Null when it does not even fit without any.
 */
export function fitAbilities({ capabilities, state, shares }: Ready): Abilities | null {
  const largest = { ...state, tick: Number.MAX_SAFE_INTEGER, active: CLAIMS.map(() => LONGEST), claimed: CLAIMS };
  const room = PROTOCOL.frameBytes - SPARE;
  const expressions = [...capabilities.expressions];
  const gestures = [...capabilities.gestures];
  const fitted = { ...capabilities, expressions, gestures };
  while (bytesOf(encodeFrame(LONGEST, Number.MAX_SAFE_INTEGER, { kind: 'ready', body: { capabilities: fitted, state: largest, shares } })) > room) {
    const [expression, gesture] = [expressions.at(-1), gestures.at(-1)?.name];
    if (expression === undefined && gesture === undefined) return null;
    if (gesture === undefined || (expression !== undefined && expression > gesture)) expressions.pop();
    else gestures.pop();
  }
  return fitted;
}

/** JSON.parse would silently keep the last of them. The text has to be valid JSON. */
function repeatsKey(json: string): boolean {
  const open: Set<string>[] = [];
  for (const [token, colon] of json.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/gu)) {
    if (token === '{') open.push(new Set());
    else if (token === '}') open.pop();
    else if (colon !== undefined) {
      const key = JSON.parse(token.slice(0, -colon.length)) as string;
      const keys = open.at(-1)!;
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

function parseBody(kind: typeof KINDS[number], body: Readonly<Record<string, unknown>>): ControllerMessage {
  switch (kind) {
    case 'command': return { kind, body };
    case 'cancel': return hasKeys(body, ['id']) && isWord(body.id) ? { kind, id: body.id } : { kind: 'malformed' };
    case 'audio': {
      const { id, ...chunk } = body;
      return hasKeys(body, ['id', 'offset', 'pcm', 'final', 'cues']) && isWord(id) ? { kind, id, chunk: chunk as unknown as SpeechChunk } : { kind: 'malformed' };
    }
    case 'welcome':
    case 'getState': return hasKeys(body, []) ? { kind } : { kind: 'malformed' };
  }
}

/** Takes the envelope off a frame that must have this number, and come from this session if there is one yet. */
export function unwrap(data: unknown, session: string | null, seq: number):
  | { readonly ok: true; readonly session: string; readonly kind: unknown; readonly body: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly code: CloseCode } {
  const broken = { ok: false, code: 1002 } as const;
  if (typeof data !== 'string') return broken;
  if (data.length > PROTOCOL.frameBytes || bytesOf(data) > PROTOCOL.frameBytes) return { ok: false, code: 1009 };
  let value: unknown;
  try { value = JSON.parse(data); } catch { return broken; }
  const frame = asObject(value);
  if (!frame || repeatsKey(data) || !hasKeys(frame, ['v', 'session', 'seq', 'kind', 'body'])) return broken;
  const body = asObject(frame.body);
  if (frame.v !== PROTOCOL.version || !isWord(frame.session) || (session !== null && frame.session !== session) || frame.seq !== seq || !body) return broken;
  return { ok: true, session: frame.session, kind: frame.kind, body };
}

/** Reads what a controller sent. `seq` is the number this frame must have. */
export function parseFrame(data: unknown, session: string, seq: number): ParsedFrame {
  const frame = unwrap(data, session, seq);
  if (!frame.ok) return frame;
  const kind = KINDS.find(one => one === frame.kind);
  return kind ? { ok: true, message: parseBody(kind, frame.body) } : { ok: false, code: 1002 };
}
