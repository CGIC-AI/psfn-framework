// node --test peer.test.mjs   The controller at the far end, over real sockets, with a page that is played by the test.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { WebSocket } from 'ws';
import { direct } from './director.mjs';
import { makeLine, RATE, readLine } from './line.mjs';
import { openPeer } from './server.mjs';

const ORIGIN = 'http://127.0.0.1:18441';
const SESSION = `s${'0f'.repeat(16)}`;
const sessions = [];
// Any free port: the test never meets a server of somebody else.
const peer = await openPeer({ port: 0, origins: [ORIGIN], onSession(session) { sessions.push(session); } });
after(() => peer.close());

const CAN = {
  lookAt: ['viewer'], expressions: ['joy'], gestures: [{ name: 'wave', hands: ['right'] }], say: ['caption', 'sound'], reach: ['left', 'right'], sit: true, stand: true, moveTo: true, pickUp: ['right'], place: ['right'],
};
const ANCHORS = [{ id: 'benchSeat', kind: 'seat' }, { id: 'otherSeat', kind: 'seat' }, { id: 'benchFront', kind: 'approach' },
  { id: 'deskFront', kind: 'approach' }, { id: 'cup', kind: 'grip' }, { id: 'pad', kind: 'surface' }];

/** A page that answers each command as `answer` says: a reason, or nothing when it succeeds. */
async function page({ token = peer.issue(), origin = ORIGIN, capabilities = CAN, answer = () => undefined, hold = () => 5 } = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${peer.port}/`, { origin });
  const heard = [];
  let [sent, tick] = [0, 0];
  const say = (kind, body, over = {}) => { socket.send(JSON.stringify({ v: 1, session: SESSION, seq: sent += 1, kind, body, ...over })); };
  socket.on('message', (data) => {
    const { kind, body, seq } = JSON.parse(data.toString());
    heard.push({ kind, body, seq, at: performance.now() });
    if (kind === 'welcome') say('ready', { capabilities, state: { tick, posture: 'standing', active: [], anchors: ANCHORS }, shares: ['text'] });
    if (kind !== 'command') return;
    const result = (status, reason) => { say('result', { id: body.id, tick: tick += 1, status, ...(reason && { reason }) }); };
    result('accepted');
    setTimeout(() => {
      const reason = answer(body);
      result('running');
      result(reason ? 'failed' : 'succeeded', reason);
    }, hold(body)).unref();
  });
  const closed = new Promise((resolve) => { socket.on('close', code => resolve(code)); socket.on('error', () => resolve('refused')); });
  if (await Promise.race([once(socket, 'open').then(() => true), closed]) !== true) return { closed };
  say('hello', { token });
  return { socket, say, heard, closed, commands: () => heard.filter(({ kind }) => kind === 'command').map(({ body }) => body) };
}

async function until(holds) {
  for (let turn = 0; turn < 400; turn += 1) {
    if (holds()) return;
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  assert.fail(`Never true: ${holds}`);
}

test('the line in this folder is the one that the script makes, and its cues lie on its sound', () => {
  const [made, kept] = [makeLine(), readLine()];
  assert.equal(kept.text, made.text);
  assert.deepEqual(kept.cues, made.cues);
  assert.equal(kept.samples.length, made.samples.length);
  // Sines may differ in the last digit from one processor to the next.
  assert.ok(kept.samples.every((value, at) => Math.abs(value - made.samples[at]) <= 2));
  matches(kept);
  assert.ok(kept.samples.length / RATE > 2 && Math.max(...kept.samples) < 32_000);
});

/** Open lips lie on sound, and shut ones on silence. A person swallows some vowels, so `open` is how loud they have to be. */
function matches({ samples, cues }, open = 1500) {
  const loudness = (at) => Math.sqrt(samples.subarray(at - 240, at + 240).reduce((sum, value) => sum + value ** 2, 0) / 480);
  for (const { at, weight } of cues) {
    if (weight >= 0.3) assert.ok(loudness(at) > open, `silent at ${at}`);
    if (weight === 0) assert.ok(loudness(at) < 700, `not silent at ${at}`);
  }
}

test('the spoken line is heard where its cues say, and nowhere else', () => {
  const line = readLine('line.spoken');
  const { sounds, samples: length, rate } = JSON.parse(readFileSync(new URL('line.spoken.json', import.meta.url), 'utf8'));
  assert.deepEqual([line.samples.length, rate], [length, RATE]);
  matches(line, 1000);
  assert.ok(Math.max(...line.samples) < 32_000);
  // Every vowel has a cue between its beginning and its end, in the order of the sounds.
  const shapes = { ə: 'ou', əʊ: 'oh', ɪ: 'ih', ʊ: 'ou', i: 'ih', u: 'ou' };
  for (const { at, to, sound } of sounds) if (sound in shapes) assert.ok(line.cues.some(cue => cue.at >= at && cue.at < to && cue.vowel === shapes[sound]), `${sound} at ${at}`);
  const aside = (from, to) => Math.sqrt(line.samples.subarray(from, to).reduce((sum, value) => sum + value ** 2, 0) / (to - from));
  assert.ok(aside(15_000, 19_000) < 400, 'the pause between the sentences');
});

test('the spoken line goes out in pieces of 100 ms and arrives whole with its cues', async () => {
  const before = sessions.length;
  const call = await page({ capabilities: { ...CAN, sit: false, stand: false, moveTo: false, pickUp: [], place: [] }, hold: ({ mode }) => (mode === 'sound' ? 2600 : 5) });
  await until(() => sessions.length > before);
  const line = readLine('line.spoken');
  await direct(sessions.at(-1), { line, pauseMs: 1 });
  const pieces = call.heard.filter(({ kind }) => kind === 'audio').map(({ body }) => body);
  const sizes = pieces.map(({ pcm }) => Buffer.from(pcm, 'base64').length / 2);
  assert.ok(sizes.slice(0, -1).every(size => size === RATE / 10) && sizes.at(-1) > 0 && sizes.at(-1) <= RATE / 10, `${sizes}`);
  assert.deepEqual(pieces.map(({ offset }) => offset), sizes.map((_, at) => at * RATE / 10));
  assert.ok(Buffer.concat(pieces.map(({ pcm }) => Buffer.from(pcm, 'base64'))).equals(Buffer.from(line.samples.buffer)));
  assert.deepEqual(pieces.flatMap(({ cues }) => cues), line.cues);
  for (const { offset, cues } of pieces) for (const { at } of cues) assert.ok(at >= offset && at < offset + RATE / 10);
  assert.equal(call.commands().find(({ mode }) => mode === 'sound').text, "Hello! It's good to see you.");
  call.socket.close();
});

test('lets in only the right page with the right token, and each token once', async () => {
  for (const origin of [undefined, 'null', 'http://127.0.0.1:18442', 'https://127.0.0.1:18441', `${ORIGIN}.example`]) {
    assert.equal(await (await page({ origin: origin ?? '' })).closed, 'refused', `origin ${origin}`);
  }
  assert.equal(await (await page({ token: 'wrong' })).closed, 1008);
  const token = peer.issue();
  const first = await page({ token });
  await until(() => sessions.length === 1);
  assert.equal(await (await page({ token })).closed, 1008);
  const old = peer.issue();
  peer.issue();
  assert.equal(await (await page({ token: old })).closed, 1008);
  assert.equal(first.socket.readyState, WebSocket.OPEN);
  first.socket.close();
  await first.closed;
});

test('a token is over after its time', async () => {
  const brief = await openPeer({ port: 0, origins: [ORIGIN], tokenMs: 0, onSession: () => assert.fail('let in') });
  const socket = new WebSocket(`ws://127.0.0.1:${brief.port}/`, { origin: ORIGIN });
  await once(socket, 'open');
  socket.send(JSON.stringify({ v: 1, session: SESSION, seq: 1, kind: 'hello', body: { token: brief.issue() } }));
  assert.equal((await once(socket, 'close'))[0], 1008);
  await brief.close();
  await assert.rejects(openPeer({ port: 0, host: '0.0.0.0', origins: [] }));
});

for (const [name, offend, code] of [
  ['a gap', ({ say }) => say('state', { tick: 1, posture: 'standing', active: [], anchors: [] }, { seq: 9 }), 1002],
  ['a message of the wrong direction', ({ say }) => say('command', { id: 'x' }), 1002],
  ['a second hello', ({ say }) => say('hello', { token: 'x' }), 1002],
  ['another session', ({ say }) => say('input', { text: 'hi' }, { session: 's1' }), 1002],
  ['a key that comes twice', ({ socket }) => socket.send(`{"v":1,"session":"${SESSION}","seq":3,"kind":"input","body":{"text":"a","text":"b"}}`), 1002],
  ['something binary', ({ socket }) => socket.send(Buffer.from([1])), 1002],
  ['a frame that is too large', ({ say }) => say('input', { text: 'x'.repeat(17_000) }), 1009],
  ['a flood', ({ say }) => { for (let at = 0; at < 130; at += 1) say('input', { text: 'hi' }); }, 1008],
]) {
  test(`hangs up on ${name}, and whoever waits for an outcome hears of it`, async () => {
    const before = sessions.length;
    const call = await page({ hold: () => 60_000 });
    await until(() => sessions.length > before);
    const waiting = sessions.at(-1).ask('stand');
    await until(() => call.commands().length === 1);
    offend(call);
    assert.equal(await call.closed, code);
    assert.deepEqual({ ...await waiting, id: '' }, { id: '', status: 'cancelled', reason: 'disconnected' });
    assert.equal((await sessions.at(-1).ask('stand')).reason, 'disconnected');
  });
}

test('does one thing after the other, tries again what was blocked, and uses nothing that was not offered', async () => {
  const before = sessions.length;
  let blocked = 2;
  let at = '';
  const answer = ({ action, target }) => {
    if (action === 'moveTo') at = target;
    if (action === 'pickUp') return at === 'deskFront' ? undefined : 'unreachable';
    return action === 'sit' && (blocked -= 1) >= 0 ? 'blocked' : undefined;
  };
  const call = await page({ answer, hold: ({ mode }) => (mode === 'sound' ? 2800 : 5) });
  await until(() => sessions.length > before);
  const said = [];
  await direct(sessions.at(-1), { line: readLine(), pauseMs: 20, tell: (words) => { said.push(words); } });
  assert.deepEqual(said.slice(4).filter(words => !words.startsWith('say')), [
    'sit failed blocked', 'sit failed blocked', 'sit succeeded', 'stand succeeded',
    'moveTo succeeded', 'pickUp failed unreachable', 'moveTo succeeded', 'pickUp succeeded', 'place succeeded',
  ]);
  assert.deepEqual(call.commands().filter(({ action }) => action === 'sit').map(({ target }) => target), ['benchSeat', 'otherSeat', 'benchSeat']);
  const ids = call.commands().map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length);

  // The line came in order, whole, and neither too fast nor too late.
  const pieces = call.heard.filter(({ kind }) => kind === 'audio');
  const { samples, cues } = readLine();
  const sound = Buffer.concat(pieces.map(({ body }) => Buffer.from(body.pcm, 'base64')));
  assert.ok(sound.equals(Buffer.from(samples.buffer)));
  assert.deepEqual(pieces.flatMap(({ body }) => body.cues), cues);
  assert.deepEqual(pieces.map(({ body }) => body.final), pieces.map((_, at) => at === pieces.length - 1));
  for (const { at, body } of pieces) {
    const ahead = body.offset / RATE - (at - pieces[0].at) / 1000;
    assert.ok(ahead > 0.1 && ahead < 0.6 || body.offset < 0.4 * RATE, `${ahead} s ahead`);
  }
  call.socket.close();

  const plain = await page({ capabilities: { lookAt: [], expressions: [], gestures: [], say: ['caption'], reach: ['left'] }, answer: ({ action }) => (action === 'reach' ? 'unreachable' : undefined) });
  await until(() => sessions.length > before + 1);
  await direct(sessions.at(-1), { line: readLine(), pauseMs: 1 });
  assert.deepEqual(plain.commands().map(({ action, mode }) => mode ?? action), ['caption', 'reach', 'caption', 'reach', 'reach', 'reach']);
  plain.say('input', { text: 'Dance' });
  await until(() => plain.commands().length === 7);
  plain.socket.close();
  await plain.closed;
});
