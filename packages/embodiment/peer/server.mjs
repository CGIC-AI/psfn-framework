// The far end of a connection: waits for a page on this computer, lets in who knows the token, and keeps the protocol.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';

const LOOPBACK = ['127.0.0.1', '::1', 'localhost'];
const FRAME_BYTES = 16 * 1024;
const HANDSHAKE_MS = 5000;
const TOKEN_MS = 5 * 60_000;
/** Messages a second that the page may send. */
const RATE = 120;
/** Samples a second, and in one piece. */
const SOUND = { rate: 24_000, piece: 2400 };
/** Milliseconds of sound that are on the way before they are due. */
const LEAD_MS = 400;
const ENDS = ['rejected', 'succeeded', 'failed', 'cancelled'];
/** What each message of the page has to bring along. */
const BODIES = {
  hello: ['token'], ready: ['capabilities', 'state', 'shares'], result: ['id', 'tick', 'status'], state: ['tick', 'posture', 'active', 'anchors'],
  input: ['text'], contact: ['phase', 'source', 'region'], problem: ['refSeq', 'reason'],
};

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const digest = text => createHash('sha256').update(text).digest();

/** JSON.parse would silently keep the last of them. */
function repeatsKey(json) {
  const open = [];
  for (const [token, colon] of json.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/gu)) {
    if (token === '{') open.push(new Set());
    else if (token === '}') open.pop();
    else if (colon !== undefined) {
      const key = JSON.parse(token.slice(0, -colon.length));
      if (open.at(-1).has(key)) return true;
      open.at(-1).add(key);
    }
  }
  return false;
}

/** The body of a frame that is right in every respect, or null. */
function readFrame(text, session, seq) {
  let frame;
  try { frame = JSON.parse(text); } catch { return null; }
  const right = isObject(frame) && !repeatsKey(text) && Object.keys(frame).sort().join() === 'body,kind,seq,session,v'
    && frame.v === 1 && frame.seq === seq && typeof frame.session === 'string' && (session === null || frame.session === session)
    && Object.hasOwn(BODIES, frame.kind) && isObject(frame.body) && BODIES[frame.kind].every(key => Object.hasOwn(frame.body, key));
  return right ? frame : null;
}

/** One page that was let in. Emits `input`, `contact`, `ready` and `end`. */
class Session extends EventEmitter {
  /** What she can do, as the page said last. */
  ready = null;
  open = true;
  #send;
  #asked = new Map();
  #questions = [];
  #ids = 0;

  constructor(send) { super(); this.#send = send; }

  /** True when the page offers this action. */
  can(action) {
    const offer = this.ready.capabilities[action];
    return Array.isArray(offer) ? offer.length > 0 : isObject(offer) || offer === true;
  }

  /** Places of this kind that she can go to, sit on or take. */
  places(kind) { return this.ready.state.anchors.filter(anchor => anchor.kind === kind).map(({ id }) => id); }

  /** Asks for an action and waits until it has ended. Never rejects: a lost connection is an outcome too. */
  ask(action, { accepted, ...fields } = {}) {
    const id = `c${this.#ids += 1}`;
    if (!this.open) return Promise.resolve({ id, status: 'cancelled', reason: 'disconnected' });
    return new Promise((done) => {
      this.#asked.set(id, { done, accepted, seq: this.#send('command', { id, action, ...fields }) });
    });
  }

  /** Says a recorded line, with its sound where that is on, and otherwise as text. */
  say({ text, samples, cues }) {
    if (!this.ready.capabilities.say?.includes('sound')) return this.ask('say', { text, mode: 'caption' });
    return this.ask('say', { text, mode: 'sound', accepted: id => this.#stream(id, samples, cues) });
  }

  cancel(id) { this.#send('cancel', { id }); }

  /** Takes back everything that has not ended yet. Each of them still ends with a result. */
  drop() { for (const id of this.#asked.keys()) this.cancel(id); }

  state() {
    if (!this.open) return Promise.resolve(null);
    return new Promise((answer) => { this.#questions.push(answer); this.#send('getState', {}); });
  }

  /** Each piece shortly before it is due, by a clock that never goes back. */
  #stream(id, samples, cues) {
    const began = performance.now();
    const next = (offset) => {
      if (!this.#asked.has(id)) return;
      const end = Math.min(offset + SOUND.piece, samples.length);
      const part = samples.subarray(offset, end);
      this.#send('audio', {
        id, offset, pcm: Buffer.from(part.buffer, part.byteOffset, part.byteLength).toString('base64'), final: end === samples.length,
        cues: cues.filter(({ at }) => at >= offset && at < end),
      });
      if (end < samples.length) setTimeout(next, Math.max(0, began + end / SOUND.rate * 1000 - LEAD_MS - performance.now()), end);
    };
    next(0);
  }

  hear({ kind, body }) {
    switch (kind) {
      case 'ready': this.ready = body; this.emit('ready'); break;
      case 'result': {
        const one = this.#asked.get(body.id);
        if (body.status === 'accepted') one?.accepted?.(body.id);
        if (one && ENDS.includes(body.status)) { this.#asked.delete(body.id); one.done(body); }
        break;
      }
      case 'state':
        for (const answer of this.#questions.splice(0)) answer(body);
        break;
      case 'problem':
        // A command that was no command gets no result.
        for (const [id, { seq, done }] of this.#asked) if (seq === body.refSeq) { this.#asked.delete(id); done({ id, status: 'rejected', reason: body.reason }); }
        break;
      default: this.emit(kind, body);
    }
  }

  end() {
    this.open = false;
    for (const answer of this.#questions.splice(0)) answer(null);
    for (const [id, { done }] of this.#asked) done({ id, status: 'cancelled', reason: 'disconnected' });
    this.#asked.clear();
    this.emit('end');
  }
}

/**
 * Listens on this computer only. `origins` are the pages that may connect. `onSession` gets each page that was let in.
 * `server` is an HTTP server of your own to use instead of a port; it has to listen on this computer as well.
 */
export async function openPeer({ port, host = '127.0.0.1', origins, server, onSession, tokenMs = TOKEN_MS }) {
  if (!LOOPBACK.includes(host)) throw new Error('This controller only listens on this computer.');
  let token = null;
  const sockets = new WebSocketServer({
    ...(server ? { server } : { port, host }), maxPayload: FRAME_BYTES, perMessageDeflate: false,
    verifyClient: ({ origin }) => origins.includes(origin),
  });
  /** True once, for the token that was given out last. */
  const admits = (given) => {
    const right = token !== null && typeof given === 'string' && performance.now() < token.until && timingSafeEqual(digest(given), token.digest);
    if (right) token = null;
    return right;
  };
  sockets.on('connection', (socket) => {
    let [session, id, heard, sent] = [null, null, 0, 0];
    const arrivals = [];
    const greeting = setTimeout(() => { socket.close(1008, 'no greeting'); }, HANDSHAKE_MS);
    const send = (kind, body) => {
      socket.send(JSON.stringify({ v: 1, session: id, seq: sent += 1, kind, body }));
      return sent;
    };
    socket.on('message', (data, binary) => {
      if (socket.readyState !== socket.OPEN) return;
      const now = performance.now();
      while (arrivals.length > 0 && now - arrivals[0] >= 1000) arrivals.shift();
      if (arrivals.push(now) > RATE) { socket.close(1008, 'limit exceeded'); return; }
      const frame = binary ? null : readFrame(data.toString(), id, heard += 1);
      if (!frame) { socket.close(1002, 'protocol error'); return; }
      if (id === null) {
        if (frame.kind !== 'hello' || !/^[A-Za-z][0-9a-f]{32,}$/u.test(frame.session)) { socket.close(1002, 'protocol error'); return; }
        if (!admits(frame.body.token)) { socket.close(1008, 'not admitted'); return; }
        id = frame.session;
        send('welcome', {});
      } else if (frame.kind === 'hello' || (session === null && frame.kind !== 'ready')) socket.close(1002, 'protocol error');
      else if (session === null) {
        clearTimeout(greeting);
        session = new Session(send);
        session.hear(frame);
        onSession(session);
      } else session.hear(frame);
    });
    socket.on('close', () => {
      clearTimeout(greeting);
      session?.end();
    });
    // What goes wrong in a frame closes the socket; there is nothing to add.
    socket.on('error', () => undefined);
  });
  if (!server) await new Promise((resolve, reject) => { sockets.once('listening', resolve); sockets.once('error', reject); });
  return {
    get port() { return (server ?? sockets).address().port; },
    /** A new token. It works once, for five minutes, and the one before no longer does. */
    issue() {
      const fresh = randomBytes(16).toString('hex');
      token = { digest: digest(fresh), until: performance.now() + tokenMs };
      return fresh;
    },
    async close() {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise((resolve) => { sockets.close(resolve); });
    },
  };
}
