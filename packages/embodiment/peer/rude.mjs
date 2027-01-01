// node rude.mjs --port 18455 --origin http://127.0.0.1:18441   A controller that misbehaves, for tests of the page.
// The token says how. Prints with which code the page hung up.
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { WebSocketServer } from 'ws';

const sound = (offset, more) => ({ id: 'line', offset, pcm: Buffer.alloc(4800, 9).toString('base64'), final: false, cues: [], ...more });
const many = (count, act) => { for (let turn = 0; turn < count; turn += 1) act(turn); };

/** What it does as soon as the page is ready and a line is under way. `silent` and `hasteful` never get that far. */
const WAYS = {
  garbage: ({ raw }) => { raw('{"v":1,'); },
  binary: ({ raw }) => { raw(Buffer.from([1, 2, 3])); },
  gap: ({ say }) => { say('getState', {}, { seq: 9 }); },
  repeat: ({ say }) => { say('getState', {}, { seq: 2 }); },
  version: ({ say }) => { say('getState', {}, { v: 2 }); },
  session: ({ say }) => { say('getState', {}, { session: 'other' }); },
  direction: ({ say }) => { say('hello', { token: 'x' }); },
  double: ({ raw, session }) => { raw(`{"v":1,"session":"${session}","seq":3,"kind":"getState","body":{},"kind":"getState"}`); },
  large: ({ say }) => { say('command', { id: 'big', action: 'say', text: 'x'.repeat(17_000), mode: 'caption' }); },
  flood: ({ say }) => { many(40, () => { say('getState', {}); }); },
  loud: ({ say }) => { many(25, (turn) => { say('audio', sound(turn * 2400)); }); },
  hole: ({ say }) => { say('audio', sound(0)); say('audio', sound(4800)); },
  hasty: ({ say }) => { many(12, (turn) => { say('audio', sound(turn * 2400)); }); },
  stall: ({ say }) => { many(3, (turn) => { say('audio', sound(turn * 2400)); }); },
  late: ({ say }) => {
    many(5, (turn) => { say('audio', sound(turn * 2400)); });
    setTimeout(() => {
      say('cancel', { id: 'line' });
      say('command', { id: 'next', action: 'say', text: 'Another line.', mode: 'sound' });
      many(3, (turn) => { say('audio', sound((5 + turn) * 2400)); });
    }, 300);
  },
};

/** `where` is a port, or an HTTP server. `tell` hears each code and each reason as a line. */
export function openRude(where, origin, tell) {
  const sockets = new WebSocketServer({
    ...(typeof where === 'number' ? { host: '127.0.0.1', port: where } : { server: where }), perMessageDeflate: false, verifyClient: request => request.origin === origin,
  });
  sockets.on('connection', (socket) => { misbehave(socket, tell); });
  return sockets;
}

function misbehave(socket, tell) {
  let [session, sent, way, begun] = ['', 0, '', false];
  const raw = (data) => { socket.send(data); };
  const say = (kind, body, over = {}) => { raw(JSON.stringify({ v: 1, session, seq: sent += 1, kind, body, ...over })); };
  socket.on('message', (data) => {
    const { kind, body, session: id } = JSON.parse(data.toString());
    if (kind === 'hello') {
      [session, way] = [id, body.token];
      if (way === 'hasteful') say('command', { id: 'line', action: 'say', text: 'A line.', mode: 'caption' });
      else if (way !== 'silent') say('welcome', {});
    } else if (kind === 'ready' && !begun) {
      begun = true;
      say('command', { id: 'line', action: 'say', text: 'A line.', mode: 'sound' });
    } else if (kind === 'result' && body.id === 'line' && body.status === 'accepted') WAYS[way]({ raw, say, session });
    else if (kind === 'problem') tell(`${way} problem ${body.reason}`);
    else if (kind === 'result' && body.reason) tell(`${way} ${body.id} ${body.status} ${body.reason}`);
  });
  socket.on('close', (code) => { tell(`${way} ${code}`); });
  socket.on('error', () => undefined);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values: { port, origin } } = parseArgs({ options: { port: { type: 'string' }, origin: { type: 'string' } } });
  const sockets = openRude(Number(port), origin, console.log);
  sockets.on('listening', () => { console.log(`address ws://127.0.0.1:${sockets.address().port}/`); });
}
