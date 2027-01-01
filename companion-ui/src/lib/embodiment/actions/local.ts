import type { ActionResult, Command, FailureReason, RefusalReason } from './catalog.js';
import { VIEWER } from './catalog.js';
import type { ActionScheduler } from './scheduler.js';

/** What a person can type or press. */
export const SHORTCUTS = ['Hello', 'Look here', 'Stop', 'Resume'] as const;
export type Shortcut = typeof SHORTCUTS[number];

/** How this figure greets. Names it does not have are left out. */
export interface Greeting { readonly gesture: string; readonly expression: string; readonly line: string }
const GREETING: Greeting = { gesture: 'wave', expression: 'joy', line: 'Hello! Nice to see you.' };

const NAMES: Readonly<Record<Command['action'], string>> = { lookAt: 'Looking', express: 'The expression', gesture: 'The gesture', say: 'Speaking', reach: 'Reaching' };
const WHY: Readonly<Record<RefusalReason | FailureReason, string>> = {
  unsupported: 'this figure cannot do that',
  busy: 'something else is still going on there',
  missingTarget: 'the target is not there',
  audioUnavailable: 'sound is not available',
  localStop: 'everything is stopped',
  blocked: 'something is in the way',
  unreachable: 'it is too far away',
  timeout: 'it took too long',
  streamError: 'the sound broke off',
};

/** The controller in the page: a few buttons or exact words, always there, without any service behind it. */
export class LocalController {
  /** `tell` shows a line of plain text to the person. */
  constructor(private readonly scheduler: ActionScheduler, private readonly tell: (line: string) => void, private readonly greeting = GREETING) {}

  /** False when the words are none of the shortcuts; the person then sees which there are. */
  enter(text: string): boolean {
    const shortcut = SHORTCUTS.find(one => one.toLowerCase() === text.trim().toLowerCase());
    switch (shortcut) {
      case 'Hello': this.perform(this.hello()); return true;
      case 'Look here': this.perform([{ id: 'look', action: 'lookAt', target: VIEWER, durationMs: 5000 }]); return true;
      case 'Stop': this.scheduler.stop(); return true;
      case 'Resume': this.scheduler.resume(); return true;
      case undefined: this.tell(`You can choose: ${SHORTCUTS.join(', ')}.`); return false;
    }
  }

  private hello(): Command[] {
    const { gesture, expression, line } = this.greeting;
    const { lookAt, expressions, gestures, say } = this.scheduler.abilities;
    const hands = gestures.find(({ name }) => name === gesture)?.hands ?? [];
    const hand = hands.includes('right') ? 'right' : hands[0];
    const commands: Command[] = [];
    if (lookAt.includes('viewer')) commands.push({ id: 'look', action: 'lookAt', target: VIEWER, durationMs: 3500 });
    if (hand) commands.push({ id: 'wave', action: 'gesture', name: gesture, hand });
    if (expressions.includes(expression)) commands.push({ id: 'smile', action: 'express', name: expression, weight: 0.4, durationMs: 3000 });
    if (say.includes('caption')) commands.push({ id: 'line', action: 'say', text: line, mode: 'caption' });
    return commands;
  }

  /** Each press is a session of its own, so the ids never run out. */
  private perform(commands: readonly Command[]): void {
    const session = this.scheduler.connect((result) => { this.complain(commands, result); });
    if (session.state().stopped) { this.tell('Everything is stopped. Choose Resume first.'); return; }
    if (commands.length === 0) this.tell('This figure has no greeting.');
    for (const command of commands) session.submit(command);
  }

  private complain(commands: readonly Command[], result: ActionResult): void {
    if (result.status !== 'rejected' && result.status !== 'failed') return;
    const { action } = commands.find(({ id }) => id === result.id)!;
    this.tell(`${NAMES[action]} did not work: ${WHY[result.reason]}.`);
  }
}
