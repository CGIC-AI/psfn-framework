// @vitest-environment node
import { expect, describe, it } from 'vitest';
import { advertise, LIMITS, type ActionResult, type Command } from './catalog.js';
import { FakePerformer } from './performer-fixture.js';
import { ActionScheduler, type ActionSession } from './scheduler.js';

type Draft<One = Command> = One extends Command ? Omit<One, 'id'> : never;
const WAVE: Draft = { action: 'gesture', name: 'wave', hand: 'right' };
const LINE: Draft = { action: 'say', text: 'A line.', mode: 'caption' };
const SPEECH: Draft = { action: 'say', text: 'A line.', mode: 'sound' };
const LOOK: Draft = { action: 'lookAt', target: 'viewer', durationMs: 500 };
const REACH: Draft = { action: 'reach', hand: 'right', target: 'shelf', durationMs: 500 };

const isEnd = ({ status }: ActionResult): boolean => status !== 'accepted' && status !== 'running';

function open() {
  const body = new FakePerformer();
  const errors: unknown[] = [];
  const scheduler = new ActionScheduler(body, error => { errors.push(error); });
  const results: ActionResult[] = [];
  const session = scheduler.connect(result => { results.push(result); });
  const step = (count = 1): void => { for (let at = 0; at < count; at += 1) scheduler.step(); };
  const ask = (id: string, draft: Draft | Record<string, unknown>): boolean => session.submit({ id, ...draft });
  /** What became of this command, in a word each. */
  const story = (id: string): string[] => results.filter(result => result.id === id).map(result => 'reason' in result ? `${result.status} ${result.reason}` : result.status);
  const endOf = (id: string): number => results.find(result => result.id === id && isEnd(result))!.tick;
  return { body, scheduler, session, results, errors, step, ask, story, endOf };
}

describe('the action scheduler', () => {
  it('lets her speak, look and wave at once, and refuses a second action of the same arm', () => {
    const { body, ask, step, story } = open();
    ask('line', LINE); ask('look', LOOK); ask('wave', WAVE); ask('again', WAVE); ask('both', { action: 'gesture', name: 'celebrate', hand: 'both' });
    ask('other', { ...REACH, hand: 'left' });
    step();
    expect([...body.going.keys()].sort()).toEqual(['gaze', 'left', 'right', 'voice']);
    for (const id of ['again', 'both']) expect(story(id)).toEqual(['rejected busy']);
    body.playing = false;
    step();
    expect(story('wave')).toEqual(['accepted', 'running', 'succeeded']);
    ask('now', WAVE);
    step(200);
    for (const id of ['line', 'look', 'other', 'now']) expect(story(id)).toEqual(['accepted', 'running', 'succeeded']);
    expect(body.going.size).toBe(0);
  });

  it('claims all parts of an action or none', () => {
    const { ask, session } = open();
    ask('wave', WAVE); ask('both', { action: 'gesture', name: 'celebrate', hand: 'both' });
    expect(session.state().claimed).toEqual(['rightArm']);
  });

  it('counts a hold from the moment she has arrived, and a caption by what there is to read', () => {
    const { body, ask, step, endOf } = open();
    ask('look', LOOK); ask('line', { ...LINE, text: '\u{1F408}'.repeat(50) }); ask('reach', REACH);
    body.distance = 0.021;
    step(10);
    body.distance = 0.02;
    step(200);
    // The first step is the one that starts them.
    expect(endOf('look')).toBe(1 + 24 + 30);
    expect(endOf('line')).toBe(1 + 180);
    expect(endOf('reach')).toBe(11 + 30);
  });

  it('leaves the shortest caption for 1.2 s and the longest for 12 s', () => {
    const { ask, step, endOf } = open();
    ask('short', { ...LINE, text: '\u{1F408}' });
    step(100);
    ask('long', { ...LINE, text: '\u{1F408}'.repeat(1000) });
    step(800);
    expect(endOf('short')).toBe(1 + 1.2 * 60);
    expect(endOf('long')).toBe(101 + 12 * 60);
  });

  it('begins a hold anew when the hand drifts off', () => {
    const { body, ask, step, endOf } = open();
    ask('reach', REACH);
    step(20);
    body.distance = 0.03;
    step();
    body.distance = 0.01;
    step(100);
    expect(endOf('reach')).toBe(22 + 30);
  });

  it('gives up at the deadline, and at once when the body knows that it cannot be', () => {
    const { body, scheduler, ask, step, story, endOf } = open();
    body.distance = Number.NaN;
    ask('far', REACH); ask('endless', { ...WAVE, hand: 'left' }); ask('silent', SPEECH);
    step(65 * 60 - 1);
    expect(story('far')).toEqual(['accepted', 'running', 'failed timeout']);
    expect(endOf('far')).toBe(3.5 * 60);
    expect(endOf('endless')).toBe(10 * 60);
    expect(story('silent')).toEqual(['accepted']);
    step();
    expect(story('silent')).toEqual(['accepted', 'failed timeout']);
    expect(scheduler.timeouts).toEqual([
      { action: 'reach', phase: 'running', count: 1 }, { action: 'gesture', phase: 'running', count: 1 }, { action: 'say', phase: 'waiting', count: 1 },
    ]);
    body.distance = 'unreachable';
    ask('never', REACH);
    step();
    expect(story('never')).toEqual(['accepted', 'failed unreachable']);
    expect(body.going.size).toBe(0);
  });

  it('refuses with a reason what cannot be, and stays silent about what is no new command', () => {
    const { body, ask, step, story, results } = open();
    body.abilities = { ...body.abilities, sit: false };
    expect(ask('sit', { action: 'sit', target: 'stool' })).toBe(true);
    ask('word', { ...WAVE, name: 'backflip' }); ask('gone', { ...REACH, target: 'moon' }); ask('person', { ...REACH, target: 'viewer' });
    body.abilities = { ...body.abilities, say: ['caption'] };
    ask('mute', SPEECH); ask('fine', LOOK);
    step();
    expect(['sit', 'word', 'gone', 'person', 'mute'].map(id => story(id)[0])).toEqual(
      ['rejected unsupported', 'rejected unsupported', 'rejected missingTarget', 'rejected missingTarget', 'rejected audioUnavailable']);
    const before = results.length;
    for (const id of ['fine', 'sit']) expect(ask(id, WAVE)).toBe(false);
    for (const wrong of [{ ...LOOK, durationMs: Number.NaN }, { ...LOOK, durationMs: 1.5 }, { ...LOOK, more: 1 }, { ...LOOK, target: { x: 0, y: Infinity, z: 0 } },
      { ...WAVE, hand: 'third' }, { ...LINE, text: ' ' }, { action: 'express', name: 'joy', weight: 1.1, durationMs: 500 }, { action: 'lookAt' }]) expect(ask('wrong', wrong)).toBe(false);
    expect(ask('x'.repeat(65), LOOK)).toBe(false);
    step();
    expect(results.length).toBe(before);
    expect(ask('wrong', WAVE)).toBe(true);
  });

  it('goes only to the kind of anchor that an action is for', () => {
    const { ask, step, story } = open();
    const wrong = [{ action: 'moveTo', target: 'stool' }, { action: 'sit', target: 'door' }, { action: 'pickUp', hand: 'left', target: 'shelf' }, { action: 'place', hand: 'left', target: 'handle' }];
    wrong.forEach((draft, at) => { expect(ask(`w${at}`, draft)).toBe(true); });
    step();
    for (const at of wrong.keys()) expect(story(`w${at}`)).toEqual(['rejected missingTarget']);
    for (const malformed of [{ action: 'moveTo', target: { x: 0, y: 0, z: 0 } }, { action: 'stand', target: 'door' }, { action: 'pickUp', target: 'handle' }]) expect(ask('m', malformed)).toBe(false);
  });

  it('claims her feet for a walk, and both arms too for a seat, for as long as it takes', () => {
    const { body, ask, step, story, session, endOf } = open();
    ask('walk', { action: 'moveTo', target: 'door' });
    ask('wave', WAVE); ask('sit', { action: 'sit', target: 'stool' }); ask('take', { action: 'pickUp', hand: 'left', target: 'handle' });
    step();
    expect(body.going.get('base')).toEqual({ to: 'approach', target: 'door' });
    expect(session.state().claimed).toEqual(['base', 'rightArm']);
    expect(['sit', 'take'].map(id => story(id)[0])).toEqual(['rejected busy', 'rejected busy']);
    step(15 * 60);
    expect(story('walk').at(-1)).toBe('failed timeout');
    expect(endOf('walk')).toBe(15 * 60);
    for (const [id, draft, seconds] of [['s', { action: 'sit', target: 'stool' }, 20], ['u', { action: 'stand' }, 6], ['p', { action: 'pickUp', hand: 'left', target: 'handle' }, 5]] as const) {
      const from = session.state().tick;
      ask(id, draft);
      expect(session.state().claimed).toEqual(id === 'p' ? ['base', 'leftArm'] : ['base', 'leftArm', 'rightArm']);
      step(seconds * 60);
      expect(story(id).at(-1)).toBe('failed timeout');
      expect(endOf(id) - from).toBe(seconds * 60);
    }
    for (const why of ['blocked', 'unreachable', 'missingTarget'] as const) {
      body.way = why;
      ask(why, { action: 'moveTo', target: 'door' });
      step();
      expect(story(why)).toEqual(['accepted', `failed ${why}`]);
    }
    expect(body.going.size).toBe(0);
  });

  it('wants her to stand before she goes anywhere, and takes the seat she already has for a success', () => {
    const { body, ask, step, story } = open();
    Object.assign(body, { posture: 'seated', seat: 'stool', way: false });
    body.anchors.push({ id: 'chair', kind: 'seat' });
    ask('walk', { action: 'moveTo', target: 'door' }); ask('other', { action: 'sit', target: 'chair' }); ask('same', { action: 'sit', target: 'stool' });
    step();
    expect(['walk', 'other', 'same'].map(id => story(id).at(-1))).toEqual(['rejected busy', 'rejected busy', 'succeeded']);
    ask('up', { action: 'stand' });
    step();
    expect(story('up').at(-1)).toBe('succeeded');
    // Asked while she stands, and sat down by somebody else before it starts.
    body.posture = 'standing';
    ask('late', { action: 'moveTo', target: 'door' });
    body.posture = 'seated';
    step();
    expect(story('late')).toEqual(['accepted', 'failed blocked']);
  });

  it('keeps the arm that carries something, and her where she is, until it is put down', () => {
    const { body, ask, step, story, session } = open();
    ask('take', { action: 'pickUp', hand: 'right', target: 'handle' });
    step();
    expect(body.going.get('right')).toBe('pickUp handle');
    Object.assign(body, { held: { right: 'cup' }, work: false });
    step();
    expect(story('take').at(-1)).toBe('succeeded');
    expect(session.state().held).toEqual({ right: 'cup' });
    ask('wave', WAVE); ask('reach', REACH); ask('walk', { action: 'moveTo', target: 'door' }); ask('sit', { action: 'sit', target: 'stool' });
    ask('left', { ...WAVE, hand: 'left' }); ask('wrong', { action: 'place', hand: 'left', target: 'shelf' });
    step();
    expect(['wave', 'reach', 'walk', 'sit', 'left', 'wrong'].map(id => story(id)[0])).toEqual([...Array.from({ length: 4 }, () => 'rejected busy'), 'accepted', 'rejected busy']);
    ask('down', { action: 'place', hand: 'right', target: 'shelf' });
    step();
    expect(story('down').at(-1)).toBe('succeeded');
  });

  it('counts a look only while she sees what she looks at', () => {
    const { body, ask, step, story, endOf } = open();
    ask('look', { ...LOOK, target: 'shelf' });
    body.sight = false;
    step(10);
    body.sight = true;
    step(100);
    expect(endOf('look')).toBe(11 + 24 + 30);
    body.sight = 'unreachable';
    ask('behind', { ...LOOK, target: 'shelf' });
    step();
    expect(story('behind')).toEqual(['accepted', 'failed unreachable']);
  });

  it('looks for the target again before it starts', () => {
    const { body, ask, step, story } = open();
    ask('reach', REACH);
    body.anchors = [];
    step();
    expect(story('reach')).toEqual(['accepted', 'failed missingTarget']);
    expect(body.begun).toBe(0);
  });

  it('cancels before it asks whether the action succeeded, and only once', () => {
    const { body, session, ask, step, story } = open();
    ask('wave', WAVE);
    step();
    body.playing = false;
    expect([session.cancel('wave'), session.cancel('wave'), session.cancel('nobody')]).toEqual([true, false, false]);
    ask('early', LOOK);
    session.cancel('early');
    step();
    expect(story('wave')).toEqual(['accepted', 'running', 'cancelled interrupted']);
    expect(story('early')).toEqual(['accepted', 'cancelled interrupted']);
    expect(body.going.size).toBe(0);
  });

  it('leaves an arm to the person who takes it, and everything else alone', () => {
    const { body, scheduler, ask, step, story } = open();
    ask('wave', WAVE); ask('line', LINE);
    step();
    scheduler.grab(['rightArm']);
    ask('again', WAVE); ask('left', { ...WAVE, hand: 'left' });
    step();
    expect(story('wave').at(-1)).toBe('cancelled interrupted');
    expect(story('again')).toEqual(['rejected busy']);
    expect([...body.going.keys()].sort()).toEqual(['left', 'voice']);
    scheduler.grab();
    step();
    expect(body.going.size).toBe(0);
    scheduler.letGo();
    ask('later', WAVE);
    step();
    expect(story('later')).toEqual(['accepted', 'running']);
  });

  it('stops hard: everybody at once, and nothing more until the person resumes', () => {
    const { body, scheduler, ask, step, story } = open();
    const other: ActionResult[] = [];
    scheduler.connect(result => { other.push(result); }).submit({ id: 'wave', ...WAVE });
    ask('line', LINE);
    step();
    scheduler.stop();
    expect(body.going.size).toBe(0);
    ask('no', LOOK);
    step();
    expect(story('line').at(-1)).toBe('cancelled localStop');
    expect(other.at(-1)).toMatchObject({ status: 'cancelled', reason: 'localStop' });
    expect(story('no')).toEqual(['rejected localStop']);
    scheduler.resume();
    ask('yes', LOOK);
    step();
    expect(story('yes')).toEqual(['accepted', 'running']);
  });

  it('leaves her body to the person who edits, while her face and voice go on', () => {
    const { scheduler, body, ask, step, story, session } = open();
    const joy = { action: 'express', name: 'joy', weight: 1, durationMs: 5000 };
    ask('line', LINE); ask('look', LOOK); ask('wave', WAVE); ask('joy', joy);
    step();
    scheduler.edit(true);
    step();
    for (const id of ['look', 'wave']) expect(story(id).at(-1)).toBe('cancelled interrupted');
    for (const id of ['line', 'joy']) expect(story(id).at(-1)).toBe('running');
    expect(body.going.has('right')).toBe(false);
    ask('reach', REACH); ask('walk', { action: 'stand' });
    step();
    for (const id of ['reach', 'walk']) expect(story(id)).toEqual(['rejected busy']);
    scheduler.edit(false);
    ask('again', WAVE);
    step();
    expect(story('again')).toEqual(['accepted', 'running']);
    expect(session.state().claimed).toContain('rightArm');
  });

  it('speaks with the sound of the host and shuts her mouth when interrupted', () => {
    const { body, session, ask, step, story } = open();
    ask('line', SPEECH);
    step();
    expect(story('line')).toEqual(['accepted']);
    body.cues!.add([{ at: 0, vowel: 'aa', weight: 1 }]);
    body.speech = { phase: 'playing', sample: 0 };
    step();
    expect(story('line')).toEqual(['accepted', 'running']);
    expect(body.mouths).toEqual([{ aa: 1, ih: 0, ou: 0, ee: 0, oh: 0 }]);
    session.cancel('line');
    expect(body.mouths.at(-1)).toBeNull();
    expect(body.cues!.at(0).aa).toBe(0);
    ask('next', SPEECH);
    step();
    body.speech = { phase: 'ended' };
    step();
    expect(story('next').at(-1)).toBe('succeeded');
    ask('broken', SPEECH);
    body.speech = { phase: 'failed', reason: 'streamError' };
    step();
    expect(story('broken')).toEqual(['accepted', 'failed streamError']);
  });

  it('reports after the step, so an answer to a result starts with the next one', () => {
    const body = new FakePerformer();
    const errors: unknown[] = [];
    const scheduler = new ActionScheduler(body, error => { errors.push(error); });
    const seen: string[] = [];
    const session: ActionSession = scheduler.connect((result) => {
      seen.push(`${result.id} ${result.status} ${result.tick}`);
      if (result.id === 'first' && result.status === 'succeeded') session.submit({ id: 'second', ...WAVE });
      if (result.status === 'accepted') scheduler.step();
    });
    body.playing = false;
    session.submit({ id: 'first', ...WAVE });
    expect(seen).toEqual([]);
    scheduler.step();
    expect(seen).toEqual(['first accepted 0', 'first running 1', 'first succeeded 1']);
    scheduler.step();
    expect(seen.slice(3)).toEqual(['second accepted 1', 'second running 2', 'second succeeded 2']);
    // A step inside a step is a mistake of the listener and harms nobody else.
    expect(errors).toHaveLength(2);
  });

  it('ends a command also when the body breaks', () => {
    const { body, errors, ask, step, story } = open();
    ask('wave', WAVE);
    body.gesturing = () => { throw new Error('broken'); };
    step();
    expect(story('wave')).toEqual(['accepted', 'failed unsupported']);
    expect(errors).toHaveLength(1);
    expect(body.going.size).toBe(0);
  });

  it('takes 4096 ids a session', () => {
    const { session, ask, step, story } = open();
    for (let at = 0; at < 4096; at += 1) { ask(`c${at}`, LOOK); session.cancel(`c${at}`); }
    ask('more', LOOK);
    step();
    expect(story('more')).toEqual(['rejected busy']);
  });

  it('advertises only names that the protocol can carry, in the same order every time', () => {
    const names = Array.from({ length: 100 }, (_, at) => `n${at}`);
    const able = advertise({ ...new FakePerformer().abilities, expressions: ['b', 'a', 'a', 'ho hum', '', ...names] });
    expect(able.expressions).toHaveLength(LIMITS.names);
    expect(able.expressions.slice(0, 3)).toEqual(['a', 'b', 'n0']);
  });

  it.each([1, 2, 3, 4, 5])('keeps its promises through thousands of random steps (%i)', (seed) => {
    let state = seed;
    // Mulberry32: the same seed makes the same run.
    const random = (): number => {
      state = state + 0x6d2b79f5 | 0;
      let t = Math.imul(state ^ state >>> 15, 1 | state);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 2 ** 32;
    };
    const pick = <Value>(values: readonly Value[]): Value => values[Math.floor(random() * values.length)]!;
    const body = new FakePerformer();
    const scheduler = new ActionScheduler(body, error => { throw error; });
    const drafts: readonly Draft[] = [WAVE, { ...WAVE, hand: 'left' }, { action: 'gesture', name: 'celebrate', hand: 'both' }, LINE, SPEECH, LOOK,
      { action: 'express', name: 'joy', weight: 1, durationMs: 200 }, REACH, { ...REACH, hand: 'left', target: { x: 0, y: 1, z: 0 } },
      { action: 'moveTo', target: 'door' }, { action: 'sit', target: 'stool' }, { action: 'stand' }, { action: 'pickUp', hand: 'left', target: 'handle' }, { action: 'place', hand: 'right', target: 'shelf' }];
    const stories = new Map<string, ActionResult[]>();
    let sessions = 0;
    const join = (): { name: string; session: ActionSession } => {
      const name = `s${sessions += 1}`;
      return {
        name, session: scheduler.connect((result) => {
          const key = `${name}/${result.id}`;
          stories.set(key, [...stories.get(key) ?? [], result]);
        }),
      };
    };
    const open = [join(), join()];
    let asked = 0;
    for (let tick = 0; tick < 6000; tick += 1) {
      const { name, session } = pick(open);
      const chance = random();
      if (chance < 0.12) {
        const id = `c${asked += 1}`;
        session.submit({ id, ...pick(drafts) });
        stories.set(`${name}/${id}`, []);
        if (random() < 0.1) expect(session.submit({ id, ...pick(drafts) })).toBe(false);
      } else if (chance < 0.15) session.cancel(pick(session.state().active) ?? 'nobody');
      else if (chance < 0.16) scheduler.grab([pick(['base', 'gaze', 'voice', 'leftArm', 'rightArm'] as const)]);
      else if (chance < 0.18) scheduler.letGo();
      else if (chance < 0.184) scheduler.stop();
      else if (chance < 0.2) scheduler.resume();
      else if (chance < 0.203) { session.close(); open.splice(open.findIndex(one => one.session === session), 1, join()); }
      body.playing = random() < 0.97;
      body.distance = pick([0, 0, 0, 0.01, 0.5]);
      if (random() < 0.01) body.distance = 'blocked';
      for (const part of ['way', 'work', 'sight'] as const) body[part] = pick([true, true, true, true, part === 'sight', random() < 0.1 ? 'blocked' : true]);
      if (random() < 0.02) Object.assign(body, pick([{ posture: 'standing', seat: null }, { posture: 'seated', seat: 'stool' }]));
      if (random() < 0.02) body.held = pick([{}, {}, { right: 'cup' }]);
      body.speech = pick([{ phase: 'waiting' }, { phase: 'playing', sample: tick }, { phase: 'playing', sample: tick }, { phase: random() < 0.1 ? 'ended' : 'waiting' }] as const);
      scheduler.step();
      expect(body.mistakes).toEqual([]);
    }
    for (const { session } of open) session.close();
    scheduler.step();
    expect(body.going.size).toBe(0);
    expect(stories.size).toBeGreaterThan(500);
    const ends = new Set<string>();
    for (const story of stories.values()) {
      const words = story.map(({ status }) => status);
      expect(story.filter(isEnd)).toHaveLength(1);
      expect(isEnd(story.at(-1)!)).toBe(true);
      if (words.length > 1) expect(words[0]).toBe('accepted');
      if (words.length > 2) expect(words[1]).toBe('running');
      expect(words.length).toBeLessThanOrEqual(3);
      expect(story.every(({ tick }, at) => at === 0 || tick >= story[at - 1]!.tick)).toBe(true);
      ends.add(words.at(-1)!);
    }
    expect([...ends].sort()).toEqual(['cancelled', 'failed', 'rejected', 'succeeded']);
  });
});
