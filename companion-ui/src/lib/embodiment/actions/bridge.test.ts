// @vitest-environment node
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { ControllerBridge, type BridgeOptions, type TextChannel } from './bridge.js';
import type { ActionName, ActionResult, Command } from './catalog.js';
import type { CueTrack } from './cues.js';
import { LocalController } from './local.js';
import { bytesOf, parseFrame, PROTOCOL, type ControllerResult, type SpeechChunk } from './messages.js';
import { FakePerformer } from './performer-fixture.js';
import type { Touch } from './policy.js';
import { ActionScheduler } from './scheduler.js';
import { StreamedSpeech } from '../speech/speech.js';

interface Frame { v: number; session: string; seq: number; kind: string; body: Record<string, unknown> }
const SESSION = 'takeSeat';

/** A controller at the other end of a wire that has no clock of its own. */
function dial(greet = true, more: Partial<BridgeOptions> = {}) {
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
  const results: ControllerResult[] = [];
  const bridge = new ControllerBridge(scheduler, channel, { speech: () => ({ receive: () => true }), ...more, token: 'example-token', session: SESSION, now: () => wire.clock, onResult: result => { results.push(result); } });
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
    expect(heard[1]).toMatchObject({ kind: 'ready', body: { capabilities: { expressions: ['joy', 'surprise'] }, state: { posture: 'standing', active: [] } } });
    expect(kinds().slice(2)).toEqual([
      'result wave accepted', 'result line accepted', 'result second rejected busy', 'result wave running', 'result line running',
      'state', 'result line cancelled interrupted', 'result wave succeeded', 'result next accepted', 'result next running', 'result next succeeded',
    ]);
    expect(heard.find(({ kind }) => kind === 'state')!.body).toMatchObject({
      tick: 5, posture: 'standing', active: ['wave', 'line'], claimed: ['voice', 'rightArm'], stopped: false, anchors: new FakePerformer().anchors,
    });
    expect(heard.map(({ seq }) => seq)).toEqual(heard.map((_, at) => at + 1));
    expect(talk().heard).toEqual(heard);
  });

  it('answers what cannot be used with the number of the message, and goes on', () => {
    const { say, step, heard, kinds, wire, body } = dial();
    say('command', WAVE); say('command', WAVE); say('cancel', { id: 'nobody' }); say('command', { ...LINE, loud: true }); say('getState', { now: 1 });
    say('command', { id: 'juggle', action: 'juggle', balls: 3 });
    step();
    expect(heard.filter(({ kind }) => kind === 'problem').map(one => one.body)).toEqual([3, 4, 5, 6].map(refSeq => ({ refSeq, reason: 'invalid' })));
    expect(kinds()).toContain('result juggle rejected unsupported');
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
    expect(bridge.ending).toBe('limit exceeded');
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
    body.anchors = Array.from({ length: 127 }, (_, at) => ({ id: at === 0 ? long(0) : `a${String(at).padStart(3, '0')}${'x'.repeat(60)}`, kind: 'approach' }));
    bridge.announce();
    for (const [at, command] of [WAVE, LINE, { action: 'lookAt', target: 'viewer', durationMs: 500 }, { action: 'express', name: names[0], weight: 1, durationMs: 500 },
      { action: 'reach', hand: 'left', target: names[0], durationMs: 500 }, { action: 'gesture', name: names[0], hand: 'right' }].entries()) {
      say('command', { ...command, id: long(at) });
    }
    step();
    bridge.announce();
    const ready = heard.at(-1)!;
    expect(ready.kind).toBe('ready');
    expect((ready.body.state as { active: string[] }).active).toHaveLength(5);
    expect((ready.body.state as { anchors: unknown[] }).anchors).toHaveLength(127);
    expect(bytesOf(JSON.stringify(ready))).toBeLessThan(PROTOCOL.frameBytes);
  });

  it('tells by itself when she can do something else, and only then', () => {
    const { body, heard, say, step } = dial();
    const ready = (): Frame[] => heard.filter(({ kind }) => kind === 'ready');
    say('command', WAVE);
    step(60);
    expect(ready()).toHaveLength(1);
    body.abilities = { ...body.abilities, say: ['caption'] };
    step(16);
    expect(ready()).toHaveLength(2);
    expect(ready()[1]!.body).toMatchObject({ capabilities: { say: ['caption'] }, state: { active: ['wave'] } });
    body.anchors = [];
    step(16);
    expect(ready()[2]!.body).toMatchObject({ state: { anchors: [] } });
    expect(heard.map(({ seq }) => seq)).toEqual(heard.map((_, at) => at + 1));
  });

  it('leaves out the last names when they are too many for a frame, and takes no command for those', () => {
    const { body, bridge, heard, kinds, say, step, wire } = dial();
    const name = (at: number): string => `${String(at).padStart(2, '0')}${'x'.repeat(62)}`;
    const names = Array.from({ length: 48 }, (_, at) => name(at));
    const hands = ['left', 'right', 'both'] as const;
    const wide = (count: number): 'viewer'[] => Array.from({ length: count }, () => 'viewer');
    body.abilities = { ...body.abilities, expressions: names, gestures: names.map(one => ({ name: one, hands })) };
    const everywhere = Array.from({ length: 127 }, (_, at) => ({ id: `${String(at).padStart(3, '0')}${'x'.repeat(61)}`, kind: 'k'.repeat(16) }));
    body.anchors = everywhere;
    bridge.announce();
    const { capabilities, state } = heard.at(-1)!.body as { capabilities: typeof body.abilities; state: { anchors: unknown[] } };
    const [told, moves] = [capabilities.expressions, capabilities.gestures.map(one => one.name)];
    expect(state.anchors).toEqual(everywhere);
    // The same names stay in both lists, and no more than necessary are gone.
    expect(Math.abs(told.length - moves.length)).toBeLessThanOrEqual(1);
    expect(told).toEqual(names.slice(0, told.length));
    expect(told.length).toBeLessThan(48);
    expect(bytesOf(JSON.stringify(heard.at(-1)))).toBeGreaterThan(PROTOCOL.frameBytes - 1500);
    for (const [id, one] of [['known', told[0]], ['left-out', names[47]]] as const) say('command', { id, action: 'express', name: one, weight: 1, durationMs: 100 });
    step();
    expect(kinds().filter(line => /known|left-out|problem/u.test(line))).toEqual(['result known accepted', 'result left-out rejected unsupported', 'result known running']);
    body.anchors = [];
    body.abilities = { ...body.abilities, lookAt: wide(2000) };
    step(16);
    expect(wire).toMatchObject({ code: 1009 });
  });

  it('tells at any moment of every anchor that a room can have', () => {
    const { body, heard, say, step } = dial();
    body.anchors = Array.from({ length: 127 }, (_, at) => ({ id: `${String(at).padStart(3, '0')}${'x'.repeat(61)}`, kind: 'k'.repeat(16) }));
    step(16);
    say('getState');
    step();
    for (const kind of ['ready', 'state']) {
      const last = heard.filter(frame => frame.kind === kind).at(-1)!;
      expect((last.body.state as { anchors: unknown[] } | undefined ?? last.body as { anchors: unknown[] }).anchors).toEqual(body.anchors);
      expect(bytesOf(JSON.stringify(last))).toBeLessThan(PROTOCOL.frameBytes);
    }
    say('command', { id: 'last', action: 'reach', hand: 'left', target: body.anchors.at(-1)!.id, durationMs: 100 });
    step();
    expect(heard.at(-1)!.body).toMatchObject({ id: 'last', status: 'running' });
  });

  it('has to wait while the person edits, and is told so; stopping, pausing and hanging up work as ever', () => {
    const { scheduler, bridge, say, step, kinds } = dial();
    say('command', WAVE); say('command', LINE);
    step();
    scheduler.edit(true);
    say('command', { ...LINE, id: 'during' });
    step();
    expect(kinds().slice(-3)).toEqual(['result wave cancelled interrupted', 'result line cancelled interrupted', 'result during rejected busy']);
    scheduler.stop();
    say('command', { ...LINE, id: 'stopped' });
    step();
    expect(kinds().at(-1)).toBe('result stopped rejected localStop');
    scheduler.resume();
    scheduler.edit(false);
    say('command', { ...LINE, id: 'after' });
    step();
    expect(kinds().at(-1)).toBe('result after running');
    scheduler.edit(true);
    bridge.close();
    expect(bridge.phase).toBe('closed');
  });

  it('hears by itself that she has stopped, and that she takes commands again', () => {
    const { scheduler, heard, step } = dial();
    const stopped = (): unknown[] => heard.filter(({ kind }) => kind === 'ready').map(({ body }) => (body.state as { stopped: boolean }).stopped);
    scheduler.suspend(true);
    step(16);
    scheduler.suspend(false);
    step(16);
    expect(stopped()).toEqual([false, true, false]);
  });

  it('hands every command on as it came, also one it has never heard of', () => {
    const { scheduler, say, step, kinds } = dial();
    const asked: unknown[] = [];
    const { connect } = scheduler;
    scheduler.connect = (tell) => {
      const session = connect.call(scheduler, tell);
      return { ...session, submit(command) { asked.push(command); return true; } };
    };
    const other = new ControllerBridge(scheduler, { send: () => undefined, onClose: () => undefined, close: () => undefined, onMessage: (listener) => {
      listener(JSON.stringify({ v: 1, session: 's', seq: 1, kind: 'welcome', body: {} }));
      listener(JSON.stringify({ v: 1, session: 's', seq: 2, kind: 'command', body: { id: 'a', action: 'juggle', target: 'ball', hand: 'left' } }));
    } }, { token: 't', session: 's', now: () => 0 });
    expect(other.phase).toBe('ready');
    expect(asked).toEqual([{ id: 'a', action: 'juggle', target: 'ball', hand: 'left' }]);
    say('command', { id: 'juggle', action: 'juggle' });
    step();
    expect(kinds()).toContain('result juggle rejected unsupported');
  });

  it('takes 4096 ids in a session and is busy for every one after', () => {
    const { say, step, results, wire } = dial();
    for (let at = 0; at <= 4096; at += 1) {
      wire.clock += 40;
      say('command', { ...LINE, id: `n${at}`, mode: 'sound' });
      say('cancel', { id: `n${at}` });
      wire.clock += 40;
      if (at % 64 === 0 || at >= 4095) step();
    }
    expect(wire.code).toBeNull();
    expect(results.at(-1)).toMatchObject({ id: 'n4096', status: 'rejected', reason: 'busy' });
    expect(results.filter(({ status }) => status === 'accepted')).toHaveLength(4096);
  });

  it('passes sound on to the line it belongs to and to no other', () => {
    const played: SpeechChunk[] = [];
    let open = true;
    const call = dial(true, { speech: () => ({ receive(chunk) { played.push(chunk); return open; } }) });
    const { say, step, heard } = call;
    const sound = { offset: 0, pcm: 'AAA=', final: false, cues: [] };
    const problems = (): unknown[] => heard.filter(({ kind }) => kind === 'problem').map(({ body }) => body);
    say('audio', { id: 'line', ...sound });
    say('command', { ...LINE, mode: 'sound' }); say('command', WAVE);
    step();
    expect(played).toEqual([]);
    say('audio', { id: 'line', ...sound });
    expect(played).toEqual([sound]);
    say('audio', { id: 'wave', ...sound }); say('audio', { ...sound }); say('audio', { id: 'line', ...sound, rate: 48_000 });
    expect(problems()).toEqual([2, 6, 7, 8].map(refSeq => ({ refSeq, reason: 'invalid' })));
    open = false;
    say('audio', { id: 'line', ...sound });
    open = true;
    say('cancel', { id: 'line' });
    say('audio', { id: 'line', ...sound });
    expect(problems().slice(4)).toEqual([9, 11].map(refSeq => ({ refSeq, reason: 'invalid' })));
    expect(played).toHaveLength(2);
    const muted = dial(true, { speech: () => null });
    muted.say('command', { ...LINE, mode: 'sound' });
    muted.step();
    muted.say('audio', { id: 'line', ...sound });
    expect(muted.kinds()).toContain('problem invalid');
  });

  it('counts sound for itself: 20 pieces a second, beside 30 other messages', () => {
    const { say, wire } = dial();
    const sound = { id: 'line', offset: 0, pcm: 'AAA=', final: false, cues: [] };
    for (let at = 0; at < 20; at += 1) say('audio', sound);
    for (let at = 0; at < 29; at += 1) say('getState');
    expect(wire.code).toBeNull();
    say('audio', sound);
    expect(wire.code).toBe(1008);
  });

  it('hands on what the person writes only with their consent', () => {
    const shy = dial();
    expect(shy.bridge.tell('Hello')).toBe(false);
    expect(shy.heard.at(-1)!.body.shares).toEqual([]);
    shy.bridge.allow('text', true);
    expect(shy.heard.at(-1)).toMatchObject({ kind: 'ready', body: { shares: ['text'] } });
    expect(shy.bridge.tell(' ')).toBe(false);
    expect(shy.bridge.tell('x'.repeat(1001))).toBe(false);
    expect(shy.bridge.tell('Hello')).toBe(true);
    expect(shy.heard.at(-1)).toMatchObject({ kind: 'input', body: { text: 'Hello' } });
    shy.wire.backlog = 100_000;
    expect(shy.bridge.tell('A secret')).toBe(true);
    shy.bridge.allow('text', false);
    shy.wire.backlog = 0;
    shy.step();
    expect(JSON.stringify(shy.heard)).not.toContain('A secret');
    expect(shy.bridge.tell('More')).toBe(false);
    expect(dial(false, { allows: { commands: true, text: true, contact: true } }).bridge.tell('Too early')).toBe(false);
  });

  it('tells of touches only while the person shares them, and never asks otherwise', () => {
    const touches: Touch[] = [{ source: 'userRight', region: 'hand', intensity: 0.4 }];
    let asked = 0;
    const call = dial(true, { touches: () => { asked += 1; return touches; } });
    call.step(10);
    expect(asked).toBe(0);
    call.bridge.allow('contact', true);
    call.step(10);
    touches.length = 0;
    call.step(10);
    const contacts = (): unknown[] => call.heard.filter(({ kind }) => kind === 'contact').map(({ body }) => body);
    expect(contacts()).toMatchObject([{ phase: 'begin', tick: 12, intensity: 0.4 }, { phase: 'end', source: 'userRight', region: 'hand', tick: 23, durationMs: 167 }]);
    touches.push({ source: 'userLeft', region: 'head', intensity: 1 });
    call.step(5);
    call.bridge.allow('contact', false);
    call.step(10);
    expect(contacts()).toHaveLength(3);
    expect(call.heard.at(-1)).toMatchObject({ kind: 'ready', body: { shares: [] } });
  });

  it('ends every touch at once while nothing can touch her, and stays silent then', () => {
    let touches: Touch[] | null = [{ source: 'user', region: 'head', intensity: 0.5 }];
    const { heard, step } = dial(true, { allows: { commands: true, text: false, contact: true }, touches: () => touches });
    const told = (): unknown[] => heard.filter(({ kind }) => kind === 'contact').map(({ body }) => body.phase);
    step(3);
    expect(told()).toEqual(['begin']);
    touches = null;
    step();
    expect(told()).toEqual(['begin', 'end']);
    step(10);
    expect(told()).toHaveLength(2);
  });

  it('lets the person take her back, ends what was under way, and refuses the rest as denied', () => {
    const call = dial();
    call.say('command', WAVE); call.say('command', LINE);
    call.step();
    call.bridge.allow('commands', false);
    expect(call.body.going.size).toBe(0);
    call.say('command', { ...LINE, id: 'more' }); call.say('command', { ...LINE, id: 'more' }); call.say('command', { id: 'bad' });
    call.say('audio', { id: 'line', offset: 0, pcm: '', final: true, cues: [] });
    call.step();
    expect(call.kinds().slice(-6)).toEqual([
      'problem invalid', 'problem invalid', 'problem denied', 'result wave cancelled interrupted', 'result line cancelled interrupted', 'result more rejected denied',
    ]);
    call.bridge.allow('commands', true);
    call.say('command', { ...LINE, id: 'again' });
    call.step();
    expect(call.kinds()).toContain('result again accepted');
  });

  it('writes nothing to the console, and keeps no token', () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(name => vi.spyOn(console, name).mockImplementation(() => undefined));
    const clock = { now: 0, get heard() { return this.now; }, running: true, open: () => ({ play: () => undefined, stop: () => undefined }) };
    const voice = new StreamedSpeech(clock);
    const call = dial(true, { allows: { commands: true, text: true, contact: true }, touches: () => [{ source: 'user', region: 'head', intensity: 1 }], speech: () => voice });
    Object.assign(call.body, { startSound: (text: string, cues: CueTrack) => { voice.start(text, cues); }, sound: () => voice.state(), stopSound: () => { voice.stop(); } });
    call.say('command', { ...LINE, mode: 'sound' }); call.say('command', { id: 7 }); call.bridge.tell('Private');
    call.step();
    const pcm = btoa('\0'.repeat(4800));
    for (let piece = 0; piece < 3; piece += 1) call.say('audio', { id: 'line', offset: piece * 2400, pcm, final: false, cues: [] });
    for (let at = 0; at < 5; at += 1) { clock.now += 1 / 60; call.step(); }
    expect(call.kinds()).toContain('result line running');
    call.say('audio', { id: 'line', offset: 1, pcm, final: false, cues: [] });
    call.step(2);
    expect(call.kinds()).toContain('result line failed streamError');
    expect(inspect(call.bridge, { depth: 3 })).not.toContain('example-token');
    call.raw('{');
    call.step(5);
    for (const spy of spies) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore(); }
  });

  it('does everything that there is for the page and for a program far away', () => {
    const every: { readonly [Name in ActionName]: Omit<Command & { readonly action: Name }, 'id' | 'action'> } = {
      lookAt: { target: 'viewer', durationMs: 100 }, express: { name: 'joy', weight: 1, durationMs: 100 }, gesture: { name: 'wave', hand: 'left' },
      say: { text: 'A line.', mode: 'caption' }, reach: { hand: 'left', target: 'shelf', durationMs: 100 }, moveTo: { target: 'door' },
      sit: { target: 'stool' }, stand: {}, pickUp: { hand: 'right', target: 'handle' }, place: { hand: 'right', target: 'shelf' },
    };
    const { body, scheduler, say, step, kinds } = dial();
    body.playing = body.way = body.work = false;
    const own: string[] = [];
    const session = scheduler.connect(({ id, status }) => { own.push(`${id} ${status}`); });
    for (const [action, fields] of Object.entries(every)) {
      session.submit({ id: action, action, ...fields });
      step(150);
      say('command', { id: action, action, ...fields });
      step(150);
      for (const status of ['accepted', 'running', 'succeeded']) {
        expect(own, action).toContain(`${action} ${status}`);
        expect(kinds(), action).toContain(`result ${action} ${status}`);
      }
    }
    expect(body.mistakes).toEqual([]);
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

  it('greets aloud where sound is on and somebody has recorded the line, and otherwise with the line to read', () => {
    const body = new FakePerformer();
    const scheduler = new ActionScheduler(body);
    const spoken = { text: 'Hello, aloud.', samples: new Int16Array(100), cues: [] };
    const play = vi.fn(() => true);
    let player: { play: typeof play } | null = { play };
    const controller = new LocalController(scheduler, () => undefined, { gesture: 'wave', expression: 'joy', line: 'Hello.', spoken }, undefined, () => player);
    const said = (): unknown => { controller.enter('Hello'); scheduler.step(); const line = body.going.get('voice'); scheduler.stop(); scheduler.resume(); scheduler.step(); return line; };
    expect(said()).toBe('Hello, aloud.');
    expect(play.mock.calls).toEqual([['Hello, aloud.', spoken]]);
    player = null;
    expect(said()).toBe('Hello.');
    player = { play };
    body.abilities = { ...body.abilities, say: ['caption'] };
    expect(said()).toBe('Hello.');
    expect(play).toHaveBeenCalledOnce();
  });

  it('greets with the hand that carries nothing, and with none when both do', () => {
    const { body, scheduler, controller } = page();
    const arms = (): unknown[] => {
      controller.enter('Hello');
      scheduler.step();
      const moving = [body.going.get('left'), body.going.get('right')];
      scheduler.stop();
      scheduler.resume();
      return moving;
    };
    body.held = { right: 'cup' };
    expect(arms()).toEqual(['wave', undefined]);
    body.held = { left: 'cup' };
    expect(arms()).toEqual([undefined, 'wave']);
    body.held = { left: 'cup', right: 'plate' };
    expect(arms()).toEqual([undefined, undefined]);
  });

  it('stops at a word, stays stopped until told otherwise, and says what it understands', () => {
    const { body, lines, scheduler, controller } = page();
    controller.enter('Hello');
    scheduler.step();
    controller.enter('Stop');
    expect(body.going.size).toBe(0);
    controller.enter('Look here');
    expect(controller.enter('Hello there')).toBe(false);
    expect(lines).toEqual(['Everything is stopped. Choose Resume first.', 'You can choose: Hello, Look here, Sit, Stand, Stop, Resume.']);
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
