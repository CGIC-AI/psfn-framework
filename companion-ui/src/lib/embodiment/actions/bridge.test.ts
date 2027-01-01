import { describe, expect, it } from 'vitest';
import { ControllerBridge, type TextChannel } from './bridge.js';
import type { ActionResult } from './catalog.js';
import { LocalController } from './local.js';
import { bytesOf, parseFrame, PROTOCOL } from './messages.js';
import { FakePerformer } from './performer-fixture.js';
import { ActionScheduler } from './scheduler.js';

interface Frame { v: number; session: string; seq: number; kind: string; body: Record<string, unknown> }
const SESSION = 'takeSeat';

/** A controller at the other end of a wire that has no clock of its own. */
function dial(greet = true) {
  const body = new FakePerformer();
  const scheduler = new ActionScheduler(body, error => { throw error; });
  const heard: Frame[] = [];
  const wire = { code: null as number | null, reason: '', clock: 0, backlog: 0, seq: 0 };
  let receive: (data: unknown) => void = () => undefined;
  let hangUp = (): void => undefined;
  const channel: TextChannel = {
    send(text) { heard.push(JSON.parse(text) as Frame); },
    onMessage(listener) { receive = listener; },
    onClose(listener) { hangUp = listener; },
    close(code, reason) { Object.assign(wire, { code, reason }); },
    get backlog() { return wire.backlog; },
  };
  const results: ActionResult[] = [];
  const bridge = new ControllerBridge(scheduler, channel, { token: 'example-token', session: SESSION, now: () => wire.clock, onResult: result => { results.push(result); } });
  const raw = (data: unknown): void => { receive(data); };
  const say = (kind: string, content: object = {}, over: object = {}): void => {
    raw(JSON.stringify({ v: 1, session: SESSION, seq: wire.seq += 1, kind, body: content, ...over }));
  };
  const step = (count = 1): void => {
    for (let at = 0; at < count; at += 1) { wire.clock += 1000 / 60; scheduler.step(); bridge.tend(); }
  };
  const kinds = (): string[] => heard.map(({ kind, body: { id, status, reason } }) => [kind, id, status, reason].filter(Boolean).join(' '));
  if (greet) say('welcome');
  return { body, scheduler, bridge, heard, results, wire, raw, say, step, kinds, hangUp: () => { hangUp(); } };
}

const WAVE = { id: 'wave', action: 'gesture', name: 'wave', hand: 'right' };
const LINE = { id: 'line', action: 'say', text: 'A line.', mode: 'caption' };

describe('the controller bridge', () => {
  it('greets, tells what she can do, and replays the same conversation word for word', () => {
    const talk = (): ReturnType<typeof dial> => {
      const call = dial();
      const { say, step, body } = call;
      say('command', WAVE); say('command', LINE); say('command', { ...WAVE, id: 'second' });
      step(5);
      say('getState');
      say('cancel', { id: 'line' });
      body.playing = false;
      step();
      say('command', { ...LINE, id: 'next' });
      step(80);
      return call;
    };
    const { heard, kinds } = talk();
    expect(heard[0]).toEqual({ v: 1, session: SESSION, seq: 1, kind: 'hello', body: { token: 'example-token' } });
    expect(heard[1]).toMatchObject({ kind: 'ready', body: { capabilities: { expressions: ['joy', 'surprise'] }, state: { posture: 'standing', active: [], anchors: [{ id: 'shelf' }] } } });
    expect(kinds().slice(2)).toEqual([
      'result wave accepted', 'result line accepted', 'result second rejected busy', 'result wave running', 'result line running',
      'state', 'result line cancelled interrupted', 'result wave succeeded', 'result next accepted', 'result next running', 'result next succeeded',
    ]);
    expect(heard.find(({ kind }) => kind === 'state')!.body).toEqual({
      tick: 5, posture: 'standing', active: ['wave', 'line'], claimed: ['voice', 'rightArm'], stopped: false, anchors: [{ id: 'shelf', kind: 'surface' }],
    });
    expect(heard.map(({ seq }) => seq)).toEqual(heard.map((_, at) => at + 1));
    expect(talk().heard).toEqual(heard);
  });

  it('answers what cannot be used with the number of the message, and goes on', () => {
    const { say, step, heard, kinds, wire, body } = dial();
    say('command', WAVE); say('command', WAVE); say('cancel', { id: 'nobody' }); say('command', { ...LINE, loud: true }); say('getState', { now: 1 });
    say('command', { id: 'walk', action: 'moveTo', target: 'shelf' });
    step();
    expect(heard.filter(({ kind }) => kind === 'problem').map(one => one.body)).toEqual([3, 4, 5, 6].map(refSeq => ({ refSeq, reason: 'invalid' })));
    expect(kinds()).toContain('result walk rejected unsupported');
    expect(body.begun).toBe(1);
    expect(wire.code).toBeNull();
  });

  it.each<[string, (call: ReturnType<typeof dial>) => void, number]>([
    ['a gap in the numbers', ({ say }) => { say('getState', {}, { seq: 4 }); }, 1002],
    ['a repeated number', ({ say }) => { say('getState', {}, { seq: 2 }); }, 1002],
    ['another version', ({ say }) => { say('getState', {}, { v: 2 }); }, 1002],
    ['another session', ({ say }) => { say('getState', {}, { session: 'other' }); }, 1002],
    ['one key too many', ({ say }) => { say('getState', {}, { more: 1 }); }, 1002],
    ['a message of the wrong direction', ({ say }) => { say('result'); }, 1002],
    ['a second welcome', ({ say }) => { say('welcome'); }, 1002],
    ['a body that is no object', ({ say }) => { say('getState', [] as object); }, 1002],
    ['no JSON', ({ raw }) => { raw('{'); }, 1002],
    ['no text', ({ raw }) => { raw(new ArrayBuffer(4)); }, 1002],
    ['a key that comes twice', ({ raw }) => { raw(`{"v":1,"session":"${SESSION}","seq":3,"kind":"cancel","body":{"id":"x","\\u0069d":"line"}}`); }, 1002],
    ['a frame too large in bytes, not in characters', ({ say }) => { say('command', { ...LINE, text: '\u00e9'.repeat(8200) }); }, 1009],
  ])('hangs up on %s, and takes back what was under way', (_, offend, code) => {
    const call = dial();
    call.say('command', LINE);
    call.step();
    offend(call);
    expect(call.wire.code).toBe(code);
    expect(call.wire.reason).not.toContain('example-token');
    expect(call.bridge.phase).toBe('closed');
    expect(call.body.going.size).toBe(0);
    call.say('command', WAVE);
    call.step();
    expect(call.body.begun).toBe(1);
    expect(call.results.at(-1)).toMatchObject({ id: 'line', status: 'cancelled', reason: 'disconnected' });
  });

  it('ends a greeting that goes wrong or takes longer than five seconds', () => {
    const rude = dial(false);
    rude.say('command', WAVE);
    expect(rude.wire.code).toBe(1002);
    const mute = dial(false);
    mute.step(299);
    expect(mute.wire.code).toBeNull();
    mute.step(2);
    expect(mute.wire.code).toBe(1008);
  });

  it('takes 30 messages a second and hangs up on a flood', () => {
    const calm = dial(false);
    calm.say('welcome');
    for (let at = 0; at < 120; at += 1) { calm.wire.clock += 34; calm.say('getState'); }
    expect(calm.wire.code).toBeNull();
    const flood = dial();
    for (let at = 0; at < 29; at += 1) flood.say('getState');
    expect(flood.wire.code).toBeNull();
    flood.say('getState');
    expect(flood.wire.code).toBe(1008);
  });

  it('waits while the line is full, answers many questions once, and hangs up rather than lose a result', () => {
    const { wire, say, step, heard, bridge } = dial();
    wire.backlog = 100_000;
    say('getState'); say('command', LINE); say('getState');
    step();
    expect(heard).toHaveLength(2);
    wire.backlog = 0;
    bridge.tend();
    expect(heard.slice(2).map(({ seq, kind }) => `${seq} ${kind}`)).toEqual(['3 state', '4 result', '5 result']);
    wire.backlog = 100_000;
    for (let at = 0; at < 130 && wire.code === null; at += 1) { step(4); say('command', { ...WAVE, id: `w${at}` }); }
    step();
    expect(wire.code).toBe(1008);
    const stuck = dial();
    stuck.wire.backlog = 256 * 1024;
    stuck.say('getState');
    expect(stuck.wire.code).toBe(1008);
  });

  it('lets her fall silent when the controller is lost in the middle of a line, and starts clean with the next', () => {
    const { body, scheduler, bridge, heard, results, say, step, hangUp } = dial();
    const local: ActionResult[] = [];
    scheduler.connect(result => { local.push(result); }).submit({ id: 'mine', action: 'lookAt', target: 'viewer', durationMs: 100 });
    say('command', { ...LINE, mode: 'sound' });
    step();
    const before = heard.length;
    hangUp();
    expect([...body.going.keys()]).toEqual(['gaze']);
    step(60);
    expect(results.at(-1)).toMatchObject({ id: 'line', status: 'cancelled', reason: 'disconnected' });
    expect(heard).toHaveLength(before);
    expect(bridge.phase).toBe('closed');
    expect(local.at(-1)!.status).toBe('succeeded');
    const state = scheduler.connect(() => undefined).state();
    expect(state).toMatchObject({ active: [], claimed: [] });
  });

  it('says so when she can do something else than before, within one frame at most', () => {
    const { body, bridge, heard, say, step } = dial();
    const long = (at: number): string => `${String(at).padStart(2, '0')}${'x'.repeat(62)}`;
    const names = Array.from({ length: 90 }, (_, at) => long(at));
    body.abilities = { ...body.abilities, expressions: names, gestures: names.map(name => ({ name, hands: ['left', 'right', 'both'] })) };
    body.anchors = names.map(id => ({ id, kind: id }));
    for (const [at, command] of [WAVE, LINE, { action: 'lookAt', target: 'viewer', durationMs: 500 }, { action: 'express', name: names[0], weight: 1, durationMs: 500 },
      { action: 'reach', hand: 'left', target: names[0], durationMs: 500 }, { action: 'gesture', name: names[0], hand: 'right' }].entries()) {
      say('command', { ...command, id: long(at) });
    }
    step();
    bridge.announce();
    const ready = heard.at(-1)!;
    expect(ready.kind).toBe('ready');
    expect((ready.body.state as { active: string[] }).active).toHaveLength(5);
    expect(bytesOf(JSON.stringify(ready))).toBeLessThan(PROTOCOL.frameBytes);
  });

  it('makes no difference between a button in the page and a program far away', () => {
    const end = (remote: boolean): string[] => {
      const { body, scheduler, results, say, step } = dial();
      const own: ActionResult[] = [];
      const session = scheduler.connect(result => { own.push(result); });
      const ask = (command: object): void => { if (remote) say('command', command); else session.submit(command); };
      ask(WAVE); ask(LINE); ask({ ...WAVE, id: 'busy' }); ask({ id: 'reach', action: 'reach', hand: 'left', target: 'shelf', durationMs: 300 });
      body.distance = 'unreachable';
      step(100);
      scheduler.stop();
      step();
      return (remote ? results : own).map(result => JSON.stringify(result));
    };
    expect(end(true)).toEqual(end(false));
    expect(end(true)).toHaveLength(9);
  });
});

describe('the controller in the page', () => {
  function page() {
    const body = new FakePerformer();
    const lines: string[] = [];
    const scheduler = new ActionScheduler(body);
    return { body, lines, scheduler, controller: new LocalController(scheduler, line => { lines.push(line); }) };
  }

  it('greets with eyes, hand, face and a line, and can do so again and again', () => {
    const { body, lines, scheduler, controller } = page();
    for (let round = 0; round < 2; round += 1) {
      body.playing = true;
      expect(controller.enter(' hello ')).toBe(true);
      scheduler.step();
      expect(Object.fromEntries(body.going)).toEqual({ gaze: 'viewer', right: 'wave', face: 'joy', voice: 'Hello! Nice to see you.' });
      body.playing = false;
      for (let at = 0; at < 300; at += 1) scheduler.step();
      expect(body.going.size).toBe(0);
    }
    expect(lines).toEqual([]);
    body.abilities = { ...body.abilities, gestures: [], expressions: [] };
    controller.enter('Hello');
    scheduler.step();
    expect([...body.going.keys()]).toEqual(['gaze', 'voice']);
    controller.enter('Look here');
    scheduler.step();
    expect(lines).toEqual(['Looking did not work: something else is still going on there.']);
  });

  it('stops at a word, stays stopped until told otherwise, and says what it understands', () => {
    const { body, lines, scheduler, controller } = page();
    controller.enter('Hello');
    scheduler.step();
    controller.enter('Stop');
    expect(body.going.size).toBe(0);
    controller.enter('Look here');
    expect(controller.enter('Hello there')).toBe(false);
    expect(lines).toEqual(['Everything is stopped. Choose Resume first.', 'You can choose: Hello, Look here, Stop, Resume.']);
    controller.enter('Resume');
    controller.enter('Look here');
    scheduler.step();
    expect([...body.going.keys()]).toEqual(['gaze']);
  });
});

it('finds a repeated key at any depth, and takes the same key in different objects', () => {
  const frame = (body: string): unknown => parseFrame(`{"v":1,"session":"s","seq":1,"kind":"command","body":${body}}`, 's', 1);
  expect(frame('{"id":"a:{\\"","target":{"id":1},"list":[{"id":1},{"id":2}]}')).toMatchObject({ ok: true });
  expect(frame('{"a":[{"b":{"c":1,"d":{},"c" :2}}]}')).toEqual({ ok: false, code: 1002 });
});
