import { clamp } from '../ease.js';
import { ticksFor, type Command, type FailureReason } from './catalog.js';
import { CueTrack } from './cues.js';
import type { Destination, Doing, Performer } from './performer.js';

export type Progress = 'waiting' | 'running' | 'succeeded' | FailureReason;

/** One action under way. `advance` is called once a step, the first time in the step that starts it, with the ticks that have passed. */
export interface Run {
  advance: (passed: number) => Progress;
  stop: () => void;
}

/** Eyes and face are given this long to arrive, as the body does not say when they have; only then the hold begins. */
const SETTLE = ticksFor(400);
/** A hand is there within this many metres. */
const ON_TARGET = 0.02;

/** Done after this many steps in a row in which `there` held. */
function held(ticks: number, there: () => boolean, stop: () => void): Run {
  let since = -1;
  return {
    advance(passed) {
      since = there() ? since + passed : -1;
      return since >= ticks ? 'succeeded' : 'running';
    },
    stop,
  };
}
/** Done when the body says so. */
function watched(doing: () => Doing, stop: () => void): Run {
  return {
    advance() {
      const state = doing();
      return typeof state === 'string' ? state : state ? 'running' : 'succeeded';
    },
    stop,
  };
}
const always = (): boolean => true;

/** How long a line can be read: 60 ms for each character, within bounds. */
const captionMs = (text: string): number => clamp(60 * [...text].length, 1200, 12_000);

/** Starts the action on the body. */
export function begin(command: Command, body: Performer): Run {
  switch (command.action) {
    case 'lookAt': {
      body.look(command.target);
      let seen: Doing = true;
      const hold = held(SETTLE + ticksFor(command.durationMs), () => seen === true, () => { body.look(null); });
      return {
        advance(passed) {
          seen = body.seeing();
          return typeof seen === 'string' ? seen : hold.advance(passed);
        },
        stop: hold.stop,
      };
    }
    case 'express':
      body.express(command.name, command.weight);
      return held(SETTLE + ticksFor(command.durationMs), always, () => { body.express(null, 0); });
    case 'gesture': {
      const { hand } = command;
      body.gesture(command.name, hand);
      return watched(() => body.gesturing(hand), () => { body.dropGesture(hand); });
    }
    case 'moveTo': return travel({ to: 'approach', target: command.target }, body);
    case 'sit': return travel({ to: 'seat', target: command.target }, body);
    case 'stand': return travel({ to: 'standing' }, body);
    case 'pickUp':
    case 'place': {
      const { hand } = command;
      body.handle(hand, command.action, command.target);
      return watched(() => body.handling(hand), () => { body.dropTask(hand); });
    }
    case 'reach': {
      const { hand } = command;
      body.reach(hand, command.target);
      let gap: ReturnType<Performer['gap']> = Infinity;
      const hold = held(ticksFor(command.durationMs), () => typeof gap === 'number' && gap <= ON_TARGET, () => { body.reach(hand, null); });
      return {
        advance(passed) {
          gap = body.gap(hand);
          return typeof gap === 'number' ? hold.advance(passed) : gap;
        },
        stop: hold.stop,
      };
    }
    case 'say':
      if (command.mode === 'sound') return speak(command.text, body);
      body.caption(command.text);
      return held(ticksFor(captionMs(command.text)), always, () => { body.caption(null); });
  }
}

function travel(to: Destination, body: Performer): Run {
  body.go(to);
  return watched(() => body.travelling(), () => { body.stay(); });
}

function speak(text: string, body: Performer): Run {
  const cues = new CueTrack();
  let shaped = false;
  body.startSound(text, cues);
  return {
    advance() {
      const sound = body.sound();
      switch (sound.phase) {
        case 'waiting': return 'waiting';
        case 'playing':
          if (cues.spoken) { shaped = true; body.mouth(cues.at(sound.sample)); }
          return 'running';
        case 'ended': return 'succeeded';
        case 'failed': return sound.reason;
      }
    },
    stop() {
      cues.release();
      try { body.stopSound(); } finally { if (shaped) body.mouth(null); }
    },
  };
}
