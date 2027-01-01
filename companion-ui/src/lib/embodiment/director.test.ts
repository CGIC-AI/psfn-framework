import { describe, expect, it } from 'vitest';
import type { EmbodimentActionPayload } from './protocol.js';
import { Director, type MotionInfo, type Reaction } from './director.js';

const STEP = 1 / 60;
const LIBRARY: readonly MotionInfo[] = [
  { id: 'idle-1', kind: 'idle', loop: true, duration: 8 },
  { id: 'talking-1', kind: 'talking', loop: true, duration: 6 },
  { id: 'talking-2', kind: 'talking', loop: true, duration: 8 },
  { id: 'listening-1', kind: 'listening', loop: true, duration: 8 },
  { id: 'thinking-1', kind: 'thinking', loop: true, duration: 3 },
  { id: 'gesture-wave', kind: 'gesture', gesture: 'wave', loop: false, duration: 3 },
  { id: 'mood-joy', kind: 'mood', expression: 'joy', loop: false, duration: 5 },
  { id: 'mood-anger', kind: 'mood', expression: 'anger', loop: false, duration: 3 },
];
const DANCE: MotionInfo = { id: 'dance', kind: 'gesture', gesture: 'celebrate', loop: true, duration: 4 };

/** Chance that always picks the first of several. */
const FIRST = () => 0;

function director(motions = LIBRARY, random = FIRST): Director {
  const result = new Director(random);
  for (const motion of motions) result.addMotion(motion);
  result.advance(0);
  return result;
}

let serial = 0;
function action(fields: Partial<EmbodimentActionPayload> = {}): EmbodimentActionPayload {
  serial += 1;
  return {
    id: `action-${serial}`, provenance: 'chosen', expression: 'neutral', intensity: 0.5, holdMs: 2000,
    timestamp: '2026-01-01T00:00:00.000Z', ...fields,
  };
}

function run(subject: Director, seconds: number, each?: () => void): void {
  for (let time = 0; time < seconds - STEP / 2; time += STEP) {
    subject.advance(STEP);
    expect(subject.layers.reduce((sum, layer) => sum + layer.weight, 0)).toBeCloseTo(1, 9);
    each?.();
  }
}

const main = (subject: Director) => subject.layers.at(-1)?.motion.id;

describe('director', () => {
  it('stands idle at once and follows the conversation without hurry', () => {
    const subject = director();
    expect(subject.layers).toMatchObject([{ motion: { id: 'idle-1' }, weight: 1 }]);
    subject.setTurn('listening');
    run(subject, 0.45);
    expect(subject.layers.map(layer => layer.motion.id)).toEqual(['idle-1', 'listening-1']);
    expect(subject.layers[1]!.weight).toBeGreaterThan(0.3);
    expect(subject.layers[1]!.weight).toBeLessThan(0.7);
    run(subject, 0.5);
    expect(subject.layers).toMatchObject([{ motion: { id: 'listening-1' }, weight: 1 }]);
  });

  it('tells which loop she idles in, also while she does something else, and begins again with it', () => {
    const two: MotionInfo = { id: 'idle-2', kind: 'idle', loop: true, duration: 8 };
    const subject = director([...LIBRARY, two]);
    expect(subject.idle).toBe('idle-1');
    subject.setTurn('talking');
    run(subject, 2);
    expect([main(subject), subject.idle]).toEqual(['talking-1', 'idle-1']);

    const next = director([...LIBRARY, two]);
    expect(next.settle('idle-2')).toBe(true);
    // At once: whoever opens a world does not see her change into it.
    expect(next.layers).toMatchObject([{ motion: { id: 'idle-2' }, weight: 1 }]);
    run(next, 3);
    expect([main(next), next.idle]).toEqual(['idle-2', 'idle-2']);
    for (const none of ['gone', 'talking-1', 'gesture-wave']) expect(next.settle(none)).toBe(false);
    expect(next.idle).toBe('idle-2');

    // Also where her package says how often each of them gets its turn.
    const weighed = new Director(FIRST, { idle: { 'idle-1': 0, 'idle-2': 1 }, gestures: [] });
    for (const motion of [...LIBRARY, two]) weighed.addMotion(motion);
    weighed.advance(0);
    expect([main(weighed), weighed.idle]).toEqual(['idle-2', 'idle-2']);
  });

  it('never jumps when a cross-fade is interrupted half way', () => {
    const subject = director();
    subject.setTurn('talking');
    run(subject, 0.2);
    const before = new Map(subject.layers.map(layer => [layer.motion.id, layer.weight]));
    subject.setTurn('thinking');
    subject.advance(0);
    for (const [id, weight] of before) {
      expect(subject.layers.find(layer => layer.motion.id === id)?.weight).toBeCloseTo(weight, 9);
    }
    let last = new Map(subject.layers.map(layer => [`${layer.motion.id}/${layer.slot}`, layer.weight]));
    run(subject, 0.5, () => {
      for (const layer of subject.layers) {
        expect(Math.abs(layer.weight - (last.get(`${layer.motion.id}/${layer.slot}`) ?? 0))).toBeLessThan(0.07);
      }
      last = new Map(subject.layers.map(layer => [`${layer.motion.id}/${layer.slot}`, layer.weight]));
    });
    expect(main(subject)).toBe('thinking-1');
  });

  it.each([1, 3, 10])('stays bounded when the state flickers every %i frames', (frames) => {
    const subject = director();
    for (let change = 0; change < 300; change += 1) {
      subject.setTurn((['talking', 'idle', 'thinking', 'listening'] as const)[change % 4]!);
      run(subject, STEP * frames);
      expect(subject.layers.length).toBeLessThanOrEqual(5);
    }
  });

  it('changes the variant only after two complete loops, where the loop closes', () => {
    const subject = director();
    subject.setTurn('talking');
    subject.advance(0);
    expect(main(subject)).toBe('talking-1');
    run(subject, 11.9);
    expect(main(subject)).toBe('talking-1');
    run(subject, 0.2);
    expect(main(subject)).toBe('talking-2');
    run(subject, 16.1);
    expect(main(subject)).toBe('talking-1');
  });

  it('starts the next visit to a state with another variant, and keeps a single one looping', () => {
    const subject = director();
    subject.setTurn('talking'); run(subject, 1);
    subject.setTurn('idle'); run(subject, 40);
    expect(subject.layers).toMatchObject([{ motion: { id: 'idle-1' }, slot: 0 }]);
    subject.setTurn('talking'); run(subject, 1);
    expect(main(subject)).toBe('talking-2');
  });

  it('plays a gesture once, uninterrupted by the conversation, and returns to it before its last pose could freeze', () => {
    const subject = director();
    expect(subject.act(action({ gesture: 'wave' }))).toBe(true);
    run(subject, 1);
    subject.setTurn('talking');
    run(subject, 1.6);
    expect(main(subject)).toBe('gesture-wave');
    run(subject, 0.4);
    expect(main(subject)).toBe('talking-1');
    expect(subject.layers[0]).toMatchObject({ motion: { id: 'gesture-wave' }, time: expect.closeTo(3, 5) });
    expect(subject.layers[0]!.weight).toBeLessThan(0.55);
    run(subject, 0.4);
    expect(subject.layers).toHaveLength(1);
  });

  it('chooses among several takes of a gesture, and never the same one twice in a row', () => {
    const takes = [1, 2, 3].map((take): MotionInfo => ({ id: `wave-${take}`, kind: 'gesture', gesture: 'wave', loop: false, duration: 3 }));
    let seed = 7;
    const subject = director([LIBRARY[0]!, ...takes], () => (seed = seed * 16_807 % 2_147_483_647) / 2_147_483_647);
    const played = Array.from({ length: 40 }, () => {
      subject.act(action({ gesture: 'wave' }));
      run(subject, 0.1);
      return main(subject);
    });
    expect(new Set(played).size).toBe(3);
    played.forEach((take, index) => { expect(take).not.toBe(played[index - 1]); });
  });

  it('plays the motion she names: once, or for as long as she holds it', () => {
    const twirl: MotionInfo = { id: 'twirl', kind: 'gesture', gesture: 'celebrate', loop: false, duration: 3 };
    const subject = director([...LIBRARY, DANCE, twirl]);
    subject.act(action({ motion: 'twirl', holdMs: 9000 }));
    run(subject, 1);
    expect(main(subject)).toBe('twirl');
    run(subject, 3);
    expect(main(subject)).toBe('idle-1');
    subject.act(action({ motion: 'dance', holdMs: 9000, keepMs: 60_000 }));
    run(subject, 58);
    expect(main(subject)).toBe('dance');
    subject.setTurn('talking');
    run(subject, 3);
    expect(main(subject)).toBe('talking-1');
    subject.act(action({ motion: 'cartwheel' }));
    run(subject, 0.5);
    expect(main(subject)).toBe('talking-1');
  });

  it('does something small now and then while nothing else happens', () => {
    const fidgets = ['shift', 'stretch', 'look-around'].map((id): MotionInfo => ({ id, kind: 'idle', loop: false, duration: 4 }));
    const subject = director([...LIBRARY, ...fidgets], Math.random);
    const begun: string[] = [];
    const watch = () => { const id = main(subject)!; if (id !== begun.at(-1)) begun.push(id); };
    run(subject, 300, watch);
    const small = begun.filter(id => id !== 'idle-1');
    // A quiet time of 9 to 24 s, and about 4 s for the movement itself.
    expect(small.length).toBeGreaterThanOrEqual(10);
    expect(small.length).toBeLessThanOrEqual(24);
    small.forEach((id, index) => { expect(id).not.toBe(small[index - 1]); });

    subject.setTurn('listening');
    run(subject, 5);
    begun.length = 0;
    run(subject, 120, watch);
    expect(begun).toEqual(['listening-1']);
    subject.setTurn('idle');
    subject.act(action({ pose: 'idle', holdMs: 9000, keepMs: 600_000 }));
    run(subject, 5);
    begun.length = 0;
    run(subject, 120, watch);
    expect(begun).toEqual(['idle-1']);
  });

  it('acts out a feeling with the whole body only when the action says so', () => {
    const face = director();
    face.act(action({ expression: 'joy', intensity: 1 }));
    run(face, 0.5);
    expect(main(face)).toBe('idle-1');
    expect(face.moods.weight('joy')).toBe(1);
    const body = director();
    body.act(action({ expression: 'joy', intensity: 0.9, pose: 'mood', holdMs: 500 }));
    run(body, 4);
    expect(main(body)).toBe('mood-joy');
    expect(body.moods.weight('joy')).toBe(0.9);
    run(body, 1.5);
    expect(main(body)).toBe('idle-1');
    expect(body.moods.weights().size).toBe(0);
  });

  it('plays the gesture first when an action asks for a gesture and the mood pose', () => {
    const subject = director();
    subject.act(action({ gesture: 'wave', expression: 'joy', pose: 'mood', intensity: 0.5, holdMs: 9000 }));
    run(subject, 2.7);
    expect(main(subject)).toBe('gesture-wave');
    run(subject, 0.3);
    expect(main(subject)).toBe('mood-joy');
    run(subject, 5.2);
    expect(main(subject)).toBe('idle-1');
  });

  it('replaces one action by the next, and ignores a second delivery of either', () => {
    const subject = director();
    const chosen = action({ expression: 'joy' });
    const automatic = action({ provenance: 'automatic', expression: 'anger', pose: 'mood' });
    expect(subject.act(chosen)).toBe(true);
    run(subject, 0.5);
    expect(subject.act(automatic)).toBe(true);
    run(subject, 0.5);
    expect(main(subject)).toBe('mood-anger');
    expect([...subject.moods.weights().keys()]).toEqual(['anger']);
    expect([subject.act(chosen), subject.act(automatic)]).toEqual([false, false]);
  });

  it('holds a face, her ears and her tail for as long as she wants to', () => {
    const subject = director();
    subject.act(action({ expression: 'love', intensity: 1, ears: 'droop', tail: 'curl', holdMs: 30_000, keepMs: 90_000 }));
    run(subject, 89);
    expect(subject.moods.weights()).toEqual(new Map([['love', 1]]));
    expect(subject.wish).toEqual({ ears: 'droop', tail: 'curl', twitches: 0 });
    run(subject, 2);
    expect(subject.moods.weights().size).toBe(0);
    expect(subject.wish).toEqual({ ears: null, tail: null, twitches: 0 });
  });

  it('ends a hold on time, also when nobody has seen the greater part of it', () => {
    const subject = director([...LIBRARY, DANCE]);
    subject.act(action({ motion: 'dance', expression: 'love', intensity: 1, tail: 'wag', holdMs: 30_000, keepMs: 300_000 }));
    run(subject, 30);
    subject.skip(210);
    run(subject, 59);
    expect(main(subject)).toBe('dance');
    expect(subject.moods.weights()).toEqual(new Map([['love', 1]]));
    subject.skip(1);
    run(subject, 1);
    expect(main(subject)).toBe('idle-1');
    expect(subject.moods.weights().size).toBe(0);
    expect(subject.wish.tail).toBeNull();
  });

  it('finishes blending out of a held gesture even when the first pictures back are slow', () => {
    const subject = director([...LIBRARY, DANCE]);
    subject.act(action({ motion: 'dance', holdMs: 5000 }));
    run(subject, 2);
    expect(subject.layers).toMatchObject([{ motion: { id: 'dance' }, weight: 1 }]);
    subject.skip(3.1);
    subject.advance(0); // The first frame after resuming starts the return to idle.
    // The companion simulates at most 100 ms of each 300 ms frame.
    for (let frame = 0; frame < 4; frame++) {
      subject.skip(0.2);
      subject.advance(0.1);
    }
    expect(subject.layers).toMatchObject([{ motion: { id: 'idle-1' }, weight: 1 }]);
  });

  it('does not finish a motion that was over while nobody saw her', () => {
    const subject = director();
    subject.act(action({ expression: 'joy', pose: 'mood', holdMs: 6000 }));
    run(subject, 1);
    expect(main(subject)).toBe('mood-joy');
    subject.skip(5);
    run(subject, STEP);
    expect(main(subject)).toBe('idle-1');
  });

  it('does not begin what waited its turn when that would be over as well by the time somebody sees her again', () => {
    const subject = director();
    subject.act(action({ gesture: 'nod' }));
    subject.act(action({ gesture: 'head_shake' }));
    subject.act(action({ gesture: 'wave', expression: 'joy', pose: 'mood', holdMs: 30_000, keepMs: 600_000 }));
    run(subject, 0.5);
    expect([main(subject), subject.headGesture?.gesture]).toEqual(['gesture-wave', 'nod']);
    subject.skip(60);
    run(subject, STEP);
    expect([main(subject), subject.headGesture]).toEqual(['idle-1', null]);
  });

  it.each([
    ['every picture comes a little late', STEP, 0.002],
    ['only one picture a second is drawn', 0.1, 0.9],
    ['somebody looks away for a moment', STEP, 0, 1],
  ])('still takes a posture after a gesture when %s', (_case, drawn, late, away = 0) => {
    const subject = director();
    subject.act(action({ gesture: 'wave', expression: 'joy', pose: 'mood', holdMs: 30_000 }));
    subject.skip(away);
    const seen = new Set<string | undefined>();
    for (let time = 0; time < 12; time += drawn + late) {
      subject.skip(late);
      subject.advance(drawn);
      seen.add(main(subject));
    }
    expect([...seen]).toEqual(['gesture-wave', 'mood-joy', 'idle-1']);
  });

  it('dances as soon as the dance has arrived, for what is left of the hold', () => {
    const subject = director();
    subject.act(action({ motion: 'dance', holdMs: 9000 }));
    run(subject, 4);
    expect(main(subject)).toBe('idle-1');
    subject.addMotion(DANCE);
    run(subject, 1);
    expect(main(subject)).toBe('dance');
    run(subject, 3.9);
    expect(main(subject)).toBe('dance');
    run(subject, 0.2);
    expect(main(subject)).toBe('idle-1');
  });

  it('counts a twitch once, also when a connection that came back brings the action again', () => {
    const subject = director();
    const twitch = action({ ears: 'twitch' });
    subject.act(twitch);
    subject.act(action());
    expect(subject.act(twitch)).toBe(false);
    expect(subject.wish).toEqual({ ears: null, tail: null, twitches: 1 });
  });

  // The relay tells an old light again under its old id, just before what she holds.
  it('goes on with what she holds when it hears again of a light from the beginning of a long evening', () => {
    const subject = director([...LIBRARY, DANCE]);
    const light = action({ light: 'evening', holdMs: 500 });
    subject.act(light);
    for (let count = 0; count < 1000; count += 1) subject.act(action({ provenance: 'automatic' }));
    subject.act(action({ motion: 'dance', holdMs: 30_000, keepMs: 300_000 }));
    run(subject, 2);
    expect(subject.act(light)).toBe(false);
    run(subject, 3);
    expect(main(subject)).toBe('dance');
  });

  it('keeps how she feels on her face, more lightly, and returns to it from what she chose', () => {
    const subject = director();
    subject.act(action({ provenance: 'automatic', expression: 'sadness', intensity: 0.8, holdMs: 500 }));
    run(subject, 1.1);
    expect(subject.moods.weights()).toEqual(new Map([['sadness', 0.4]]));
    subject.act(action({ expression: 'joy', intensity: 1, holdMs: 1000 }));
    run(subject, 0.9);
    expect(subject.moods.weights()).toEqual(new Map([['joy', 1]]));
    run(subject, 0.7);
    expect(subject.moods.weights()).toEqual(new Map([['sadness', 0.4]]));
  });

  it('answers a touch, unless she is doing something she chose herself', () => {
    const subject = director();
    const reaction: Reaction = { expression: 'joy', intensity: 0.9, pose: 'mood', gaze: 'partner', holdMs: 1000 };
    expect(subject.react(reaction)).toBe(true);
    run(subject, 0.5);
    expect(main(subject)).toBe('mood-joy');
    expect(subject.gaze).toBe('partner');
    subject.act(action({ expression: 'anger', holdMs: 1000 }));
    expect(subject.react(reaction)).toBe(false);
    run(subject, 0.9);
    expect(subject.moods.weights()).toEqual(new Map([['anger', 0.5]]));
    run(subject, 0.2);
    expect(subject.react(reaction)).toBe(true);
  });

  it('cross-fades a gesture into itself when it is asked for again', () => {
    const subject = director();
    subject.act(action({ gesture: 'wave' }));
    run(subject, 1);
    subject.act(action({ gesture: 'wave' }));
    run(subject, 0.2);
    expect(subject.layers.map(({ motion, slot }) => `${motion.id}/${slot}`)).toEqual(['gesture-wave/0', 'gesture-wave/1']);
  });

  it('holds an asked-for pose and gaze for as long as the action lasts', () => {
    const subject = director();
    subject.setTurn('talking');
    subject.act(action({ pose: 'thinking', gaze: 'up', holdMs: 1000 }));
    run(subject, 0.5);
    expect(subject.state).toBe('thinking');
    expect(subject.gaze).toBe('up');
    expect(main(subject)).toBe('thinking-1');
    run(subject, 1);
    expect(subject.gaze).toBeNull();
    expect(main(subject)).toBe('talking-1');
  });

  it('nods and shakes with the head alone, so that her hands go on with what they do', () => {
    const subject = director([...LIBRARY, { id: 'gesture-head_shake', kind: 'gesture', gesture: 'head_shake', loop: false, duration: 2 }]);
    subject.act(action({ gesture: 'head_shake' }));
    run(subject, 0.7);
    expect(subject.headGesture?.gesture).toBe('head_shake');
    expect(subject.headGesture?.progress).toBeCloseTo(0.5, 1);
    expect(main(subject)).toBe('idle-1');
    run(subject, 0.8);
    expect(subject.headGesture).toBeNull();
    // The whole body, only by its name.
    subject.act(action({ motion: 'gesture-head_shake' }));
    run(subject, 0.7);
    expect(main(subject)).toBe('gesture-head_shake');
    expect(subject.headGesture).toBeNull();
  });

  it('breaks a gesture off from wherever it is, and says when she is back', () => {
    const subject = director();
    expect(subject.gestures).toEqual(['nod', 'head_shake', 'wave']);
    expect(subject.gesture).toBe('none');
    subject.act(action({ gesture: 'wave' }));
    run(subject, 1);
    expect(subject.gesture).toBe('playing');
    subject.dropGesture();
    expect(main(subject)).toBe('idle-1');
    expect(subject.layers[0]!.weight).toBe(1);
    run(subject, 0.6);
    expect(subject.gesture).toBe('playing');
    run(subject, 0.15);
    expect(subject.gesture).toBe('none');
    subject.act(action({ gesture: 'nod' }));
    run(subject, 0.3);
    expect([subject.gesture, subject.headShare]).toEqual(['playing', 1]);
    subject.dropGesture();
    let before = 1;
    run(subject, 0.13, () => { expect(before - subject.headShare).toBeLessThan(0.25); before = subject.headShare; });
    run(subject, 0.05);
    expect([subject.gesture, subject.headGesture]).toEqual(['none', null]);
  });

  it('knows that a gesture is over that ended while nobody drew her', () => {
    const subject = director();
    subject.act(action({ gesture: 'wave' }));
    subject.skip(2);
    expect(subject.gesture).toBe('playing');
    subject.skip(2);
    expect(subject.gesture).toBe('over');
  });

  it('tells a gesture that she finished from one that something cut short', () => {
    const subject = director();
    for (const gesture of ['wave', 'nod'] as const) {
      subject.act(action({ gesture, holdMs: 500 }));
      run(subject, 4);
      expect(subject.gesture).toBe('over');
      subject.act(action({ gesture }));
      run(subject, 0.5);
      subject.advance(STEP, true);
      expect(subject.gesture).toBe('none');
      subject.advance(0);
    }
    subject.act(action({ gesture: 'wave' }));
    run(subject, 1);
    subject.act(action({ expression: 'joy', pose: 'mood' }));
    run(subject, 2);
    expect(subject.gesture).toBe('none');
  });

  it('finishes one gesture of the head before the next, because the head is at rest only between them', () => {
    const subject = new Director();
    subject.act(action({ id: 'first', gesture: 'head_shake' }));
    subject.advance(0.5);
    subject.act(action({ id: 'second', gesture: 'nod' }));
    subject.act(action({ id: 'third', gesture: 'head_shake' }));
    expect(subject.headGesture).toEqual({ gesture: 'head_shake', progress: 0.5 / 1.4 });
    subject.advance(0.9);
    expect(subject.headGesture).toEqual({ gesture: 'head_shake', progress: 0 });
    subject.advance(1.4);
    expect(subject.headGesture).toBeNull();
  });

  it('uses motions that arrive later and works without any', () => {
    const subject = director([]);
    subject.setTurn('talking');
    run(new Director(), 0);
    subject.advance(1);
    expect(subject.layers).toEqual([]);
    subject.addMotion(LIBRARY[0]!);
    subject.advance(0);
    expect(main(subject)).toBe('idle-1');
    subject.addMotion(LIBRARY[1]!);
    subject.advance(0);
    expect(main(subject)).toBe('talking-1');
  });

  it('hands over to a real motion when the stand-in is dropped', () => {
    const subject = director([{ id: 'standing', kind: 'idle', loop: true, duration: 4 }]);
    run(subject, 1);
    subject.addMotion(LIBRARY[0]!);
    subject.dropMotion('standing');
    run(subject, 0.5);
    expect(subject.layers.map(layer => layer.motion.id)).toEqual(['standing', 'idle-1']);
    run(subject, 0.5);
    expect(subject.layers).toMatchObject([{ motion: { id: 'idle-1' }, weight: 1 }]);
  });

  it('can hold one still pose while the face keeps changing', () => {
    const subject = director();
    subject.act(action({ expression: 'joy', intensity: 1, gesture: 'wave', gaze: 'down', holdMs: 1000 }));
    for (let step = 0; step < 30; step += 1) subject.advance(STEP, true);
    expect(subject.layers).toMatchObject([{ motion: { id: 'idle-1' }, time: 0, weight: 1 }]);
    expect(subject.moods.weight('joy')).toBeCloseTo(1, 5);
    expect(subject.gaze).toBe('down');
    for (let step = 0; step < 100; step += 1) subject.advance(STEP, true);
    expect(subject.moods.weight('joy')).toBe(0);
    expect(subject.gaze).toBeNull();
  });
});
