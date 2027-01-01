// What the example controller does with her: it asks for one thing after the other, each only when the one before has ended.
import { setTimeout as wait } from 'node:timers/promises';

const TRIES = 4;
/** After these another try can help. After the others she cannot, or the person has decided. */
const AGAIN = ['blocked', 'unreachable', 'timeout', 'busy'];

/**
 * Directs her until the plan is done or the connection ends. `line` is the recorded line, `tell` hears one plain line
 * for each outcome, and `pauseMs` is how long it waits before it tries something again.
 */
export async function direct(session, { line, tell = () => undefined, pauseMs = 1500 }) {
  /** True from the moment the person wants no more until what was going on has ended. */
  let enough = false;
  const ask = async (action, fields) => {
    if (enough) return { status: 'cancelled', reason: 'interrupted' };
    const result = await session.ask(action, fields);
    tell([action, result.status, result.reason].filter(Boolean).join(' '));
    return result;
  };
  const explain = text => ask('say', { text, mode: 'caption' });
  const went = ({ status }) => status === 'succeeded';

  /** Tries the targets in turn until one works, and says so when something is in the way. */
  async function insist(action, attempts) {
    for (let turn = 0; turn < TRIES && session.open && !enough; turn += 1) {
      // Asked anew each time: what she can do may have changed.
      const targets = attempts();
      if (!session.can(action) || targets.length === 0) return false;
      const result = await ask(action, targets[turn % targets.length]);
      if (went(result)) return true;
      if (!AGAIN.includes(result.reason)) return false;
      if (turn === 0) await explain('Something is in the way. I will try again.');
      await wait(pauseMs);
    }
    return false;
  }

  async function greet() {
    const { expressions, gestures } = session.ready.capabilities;
    const wave = gestures.find(({ name }) => name === 'wave');
    const together = [];
    if (session.can('lookAt')) together.push(ask('lookAt', { target: 'viewer', durationMs: 4000 }));
    if (expressions.includes('joy')) together.push(ask('express', { name: 'joy', weight: 0.4, durationMs: 3000 }));
    if (wave) together.push(ask('gesture', { name: 'wave', hand: wave.hands.includes('right') ? 'right' : wave.hands[0] }));
    if (session.can('say')) together.push(session.say(line).then((result) => { tell(['line', result.status, result.reason].filter(Boolean).join(' ')); }));
    await Promise.all(together);
  }

  const sit = () => insist('sit', () => session.places('seat').map(target => ({ target })));
  const reach = () => insist('reach', () => ['grip', 'surface', 'object'].flatMap(kind => session.places(kind))
    .flatMap(target => session.ready.capabilities.reach.map(hand => ({ hand, target, durationMs: 500 }))));

  /** Nobody tells which way leads to the thing, so she goes one after the other until it is within reach. */
  async function carry() {
    for (const approach of session.can('moveTo') ? session.places('approach') : []) {
      if (!went(await ask('moveTo', { target: approach }))) continue;
      for (const target of session.places('grip')) {
        const [hand] = session.ready.capabilities.pickUp;
        if (!went(await ask('pickUp', { hand, target }))) continue;
        for (const surface of session.places('surface')) if (went(await ask('place', { hand, target: surface }))) return true;
        return false;
      }
    }
    return false;
  }

  const WORDS = { hello: greet, sit, stand: () => ask('stand'), reach, carry };
  let busy = true;
  session.on('input', ({ text }) => {
    const word = text.trim().toLowerCase();
    if (word === 'stop') {
      enough = busy;
      session.drop();
      return;
    }
    const what = WORDS[word];
    if (busy || !what) { void explain(busy ? 'One moment, please.' : `You can write: ${[...Object.keys(WORDS), 'stop'].join(', ')}.`); return; }
    busy = true;
    void what().finally(() => { busy = enough = false; });
  });
  session.on('contact', ({ phase }) => { if (phase === 'begin' && session.can('lookAt')) void ask('lookAt', { target: 'viewer', durationMs: 1500 }); });

  await greet();
  if (session.can('sit') && await sit()) {
    await wait(pauseMs);
    if (session.can('stand')) await ask('stand');
  }
  if (session.can('pickUp')) await carry();
  else if (session.can('reach')) await reach();
  busy = enough = false;
}
