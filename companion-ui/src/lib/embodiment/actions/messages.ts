import { asObject } from '../json.js';
import { hasKeys, isWord, type Abilities, type ActionResult } from './catalog.js';
import type { SceneState } from './scheduler.js';

/*
 * Protocol version 1, after section 6.1 of the specification. Its JSON schema files were not supplied, so these are
 * our decisions: the exact fields of `hello`, `welcome`, `ready`, `state` and `problem`; that a wrong body is answered
 * with `problem` while a wrong envelope ends the session; and that `audio`, `input` and `contact` do not exist yet.
 */
export const PROTOCOL = { version: 1, frameBytes: 16 * 1024 } as const;

/** Close codes of the WebSocket protocol: broken rules, a limit or a deadline passed, a frame too large. */
export type CloseCode = 1002 | 1008 | 1009;

export type RuntimeMessage =
  | { readonly kind: 'hello'; readonly body: { /** Good for one session. */ readonly token: string } }
  | { readonly kind: 'ready'; readonly body: { readonly capabilities: Abilities; readonly state: SceneState } }
  | { readonly kind: 'result'; readonly body: ActionResult }
  | { readonly kind: 'state'; readonly body: SceneState }
  /** `refSeq` is the message that could not be used. */
  | { readonly kind: 'problem'; readonly body: { readonly refSeq: number; readonly reason: 'invalid' } };

export type ControllerMessage =
  | { readonly kind: 'welcome' | 'getState' }
  /** Still unchecked; the scheduler reads it with `parseCommand`, as it does for everybody. */
  | { readonly kind: 'command'; readonly body: Readonly<Record<string, unknown>> }
  | { readonly kind: 'cancel'; readonly id: string }
  | { readonly kind: 'malformed' };

export type ParsedFrame =
  | { readonly ok: true; readonly message: ControllerMessage }
  | { readonly ok: false; readonly code: CloseCode };

const KINDS = ['welcome', 'command', 'cancel', 'getState'] as const;
const encoder = new TextEncoder();
export const bytesOf = (text: string): number => encoder.encode(text).length;

export const encodeFrame = (session: string, seq: number, { kind, body }: RuntimeMessage): string =>
  JSON.stringify({ v: PROTOCOL.version, session, seq, kind, body });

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
    case 'welcome':
    case 'getState': return hasKeys(body, []) ? { kind } : { kind: 'malformed' };
  }
}

/** Reads what a controller sent. `seq` is the number this frame must have. */
export function parseFrame(data: unknown, session: string, seq: number): ParsedFrame {
  const broken = { ok: false, code: 1002 } as const;
  if (typeof data !== 'string') return broken;
  if (data.length > PROTOCOL.frameBytes || bytesOf(data) > PROTOCOL.frameBytes) return { ok: false, code: 1009 };
  let value: unknown;
  try { value = JSON.parse(data); } catch { return broken; }
  const frame = asObject(value);
  if (!frame || repeatsKey(data) || !hasKeys(frame, ['v', 'session', 'seq', 'kind', 'body'])) return broken;
  const kind = KINDS.find(one => one === frame.kind);
  const body = asObject(frame.body);
  if (frame.v !== PROTOCOL.version || frame.session !== session || frame.seq !== seq || !kind || !body) return broken;
  return { ok: true, message: parseBody(kind, body) };
}
