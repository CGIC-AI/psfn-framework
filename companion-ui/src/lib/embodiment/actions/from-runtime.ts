import { asObject } from '../json.js';
import { CLAIMS, hasKeys, isWord, LIMITS, VIEWER } from './catalog.js';
import { SHARES, unwrap, type Framed, type RuntimeMessage } from './messages.js';

/*
 * Her side of the conversation, read as strictly as she reads a controller. For a controller that is written in
 * TypeScript, and for whoever wants to be sure that she says only what the protocol has.
 */

type Json = Readonly<Record<string, unknown>>;
type Check = (value: unknown) => boolean;

const whole = (least: number): Check => value => Number.isSafeInteger(value) && (value as number) >= least;
const share: Check = value => typeof value === 'number' && value >= 0 && value <= 1;
const yesNo: Check = value => typeof value === 'boolean';
const one = (...words: readonly string[]): Check => value => words.includes(value as string);
/** A list in which nothing comes twice, by `key`. */
const list = (most: number, fits: Check, key: (one: unknown) => unknown = one => one): Check => value =>
  Array.isArray(value) && value.length <= most && value.every(fits) && new Set(value.map(key)).size === value.length;
const object = (fields: Readonly<Record<string, Check>>): Check => (value) => {
  const given = asObject(value);
  return given !== null && hasKeys(given, Object.keys(fields)) && Object.entries(fields).every(([key, fits]) => fits(given[key]));
};
const either = (...checks: readonly Check[]): Check => value => checks.some(fits => fits(value));
const named = (key: string) => (value: unknown): unknown => asObject(value)?.[key];

const hands = list(2, one('left', 'right'));
const abilities = object({
  lookAt: list(3, one(VIEWER, 'anchor', 'point')), expressions: list(LIMITS.names, isWord),
  gestures: list(LIMITS.names, object({ name: isWord, hands: list(3, one('left', 'right', 'both')) }), named('name')),
  say: list(2, one('caption', 'sound')), reach: hands, moveTo: yesNo, sit: yesNo, stand: yesNo, pickUp: hands, place: hands,
});
const held: Check = (value) => {
  const given: Json | null = asObject(value);
  return given !== null && Object.entries(given).every(([hand, id]) => (hand === 'left' || hand === 'right') && isWord(id));
};
const state = object({
  tick: whole(0), posture: one('standing', 'walking', 'changing', 'seated'), held, active: list(CLAIMS.length, isWord), claimed: list(CLAIMS.length, one(...CLAIMS)),
  stopped: yesNo, anchors: list(LIMITS.anchors, object({ id: value => isWord(value) && value !== VIEWER, kind: value => isWord(value) && value.length <= LIMITS.kind }), named('id')),
});
const result = (status: Check, reason?: Check): Check => object({ id: isWord, tick: whole(0), status, ...(reason && { reason }) });
const touch = { source: isWord, region: isWord, tick: whole(0), intensity: share };

const BODIES: { readonly [Kind in RuntimeMessage['kind']]: Check } = {
  hello: object({ token: value => typeof value === 'string' && /^[\x21-\x7E]{1,256}$/u.test(value) }),
  ready: object({ capabilities: abilities, state, shares: list(SHARES.length, one(...SHARES)) }),
  result: either(
    result(one('accepted', 'running', 'succeeded')),
    result(one('rejected'), one('unsupported', 'busy', 'missingTarget', 'audioUnavailable', 'localStop', 'denied')),
    result(one('failed'), one('unsupported', 'missingTarget', 'blocked', 'unreachable', 'timeout', 'audioUnavailable', 'streamError')),
    result(one('cancelled'), one('interrupted', 'localStop', 'disconnected')),
  ),
  state,
  input: object({ text: value => typeof value === 'string' && value.trim() !== '' && [...value].length <= LIMITS.textPoints }),
  contact: either(object({ phase: one('begin'), ...touch }), object({ phase: one('end'), ...touch, durationMs: whole(0) })),
  problem: object({ refSeq: whole(1), reason: one('invalid', 'denied') }),
};

/**
 * Reads what she has sent to a controller. `seq` is the number this frame must have, and `session` what the first one,
 * `hello`, has named; null while that is awaited. Null when anything in it is wrong.
 */
export function parseRuntimeFrame(data: unknown, session: string | null, seq: number): Framed<RuntimeMessage> | null {
  const frame = unwrap(data, session, seq);
  if (!frame.ok || typeof frame.kind !== 'string' || !Object.hasOwn(BODIES, frame.kind)) return null;
  // `hello` opens a session and never comes again.
  if ((frame.kind === 'hello') !== (seq === 1) || !BODIES[frame.kind as RuntimeMessage['kind']](frame.body)) return null;
  return JSON.parse(data as string) as Framed<RuntimeMessage>;
}
