import { expect, it } from 'vitest';
import { ActionScheduler, LocalController, type Performer } from '@cgic/psfn-embodiment/actions';
import { listenIn } from './listen-in.js';
import { parseSettings } from './settings.js';
import { outcome, title } from './words.js';

/** Somebody who can look at the viewer and nothing else. */
const BODY = {
  abilities: { lookAt: ['viewer'], expressions: [], gestures: [], say: [], reach: [], moveTo: false, sit: false, stand: true, pickUp: [], place: [] },
  anchors: [], posture: 'standing', seat: null, held: {}, look: () => undefined, seeing: () => true,
} as unknown as Performer;

it('writes words as a person would', () => {
  expect(['quiet-joy', 'head_shake', 'deskFront'].map(title)).toEqual(['Quiet joy', 'Head shake', 'Desk front']);
});

it('hears what the buttons ask for, and how each of it ended', () => {
  const scheduler = new ActionScheduler(BODY);
  const lines: string[] = [];
  const local = new LocalController(listenIn(scheduler, (result, command) => { const line = outcome(result, command); if (line) lines.push(line); }), () => undefined);
  local.enter('look here');
  scheduler.step();
  scheduler.step();
  local.enter('Stop');
  scheduler.step();
  expect(lines).toEqual(['Look at you: ended early, because everything is stopped.']);
  expect(scheduler.connect(() => undefined).state().stopped).toBe(true);
});

it('does not repeat names of things that a program has sent', () => {
  expect(outcome({ id: 'secret', tick: 1, status: 'succeeded' }, undefined)).toBe('A request of the controller: done.');
});

it('takes what it does not know in the settings for nothing', () => {
  expect(parseSettings({ theme: 'pink', still: 'yes', approved: [1, 'wss://a.example/'], shot: 'face' })).toMatchObject({ theme: 'system', still: false, approved: ['wss://a.example/'], shot: 'face' });
  expect(parseSettings('broken').theme).toBe('system');
});
