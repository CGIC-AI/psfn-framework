// node peer.mjs --port 18455 --origin http://127.0.0.1:18441   A controller on this computer for a page on this computer.
import { parseArgs } from 'node:util';
import { direct } from './director.mjs';
import { readLine } from './line.mjs';
import { openPeer } from './server.mjs';

const { values: { port, origin = [], pause } } = parseArgs({ options: {
  port: { type: 'string' }, origin: { type: 'string', multiple: true }, pause: { type: 'string', default: '1500' },
} });
if (port === undefined || origin.length === 0) {
  console.error('Say where to listen and which page may connect: node peer.mjs --port 18455 --origin http://127.0.0.1:18441');
  process.exit(2);
}
const line = readLine('line.spoken');
const peer = await openPeer({
  port: Number(port), origins: origin,
  onSession(session) {
    console.log('connected');
    session.on('end', () => {
      console.log('disconnected');
      console.log(`token ${peer.issue()}`);
    });
    direct(session, { line, pauseMs: Number(pause), tell: console.log }).then(
      () => { if (session.open) console.log('done'); },
      () => { console.log('gave up'); },
    );
  },
});
console.log(`address ws://127.0.0.1:${peer.port}/`);
console.log(`token ${peer.issue()}`);
