import type { ActionResult, Command, FailureReason, RefusalReason } from './catalog.js';
import { VIEWER } from './catalog.js';
import type { ActionScheduler, SceneState } from './scheduler.js';
import type { SpokenLine } from '../speech/line.js';
import type { StreamedSpeech } from '../speech/speech.js';

/** What a person can type or press. */
export const SHORTCUTS = ['Hello', 'Look here', 'Sit', 'Stand', 'Pick up cup', 'Set it down', 'Stop', 'Resume'] as const;
export type Shortcut = typeof SHORTCUTS[number];

/** How this figure greets. Names it does not have are left out. */
export interface Greeting {
  readonly gesture: string;
  readonly expression: string;
  readonly line: string;
  /** The same aloud, for when sound is on. Without it, or without sound, the line is only to read. */
  readonly spoken?: SpokenLine | undefined;
}
/** What plays a whole line; `StreamedSpeech` does. */
export type LinePlayer = Pick<StreamedSpeech, 'play'>;
const GREETING: Greeting = { gesture: 'wave', expression: 'joy', line: 'Hello! Nice to see you.' };

/** What she carries around at the press of a button, by the anchors of the room: where she stands for it, what she takes it by, and where she puts it. */
export interface Errand { readonly from: string; readonly grip: string; readonly surface: string }
const CUP: Errand = { from: 'deskFront', grip: 'cupGrip', surface: 'deskPad' };

const NAMES: Readonly<Record<Command['action'], string>> = {
  lookAt: 'Looking', express: 'The expression', gesture: 'The gesture', say: 'Speaking', reach: 'Reaching',
  moveTo: 'Walking there', sit: 'Sitting down', stand: 'Standing up', pickUp: 'Picking that up', place: 'Putting that down',
};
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
  /** What she has been asked for while she gets up, for as soon as she stands. Null while she is not getting up at this controller's word. */
  private after: { task: (() => void) | null } | null = null;

  /** `tell` shows a line of plain text to the person. `player` gives what plays her sound right now, or null while it is off. */
  constructor(
    private readonly scheduler: ActionScheduler, private readonly tell: (line: string) => void, private readonly greeting = GREETING, private readonly errand = CUP,
    private readonly player: () => LinePlayer | null = () => null,
  ) {}

  /** The shortcuts that mean something for this figure in this room. */
  get choices(): readonly Shortcut[] {
    const { sit, stand, pickUp, place } = this.scheduler.abilities;
    const known = this.scene.anchors.map(({ id }) => id);
    const { from, grip, surface } = this.errand;
    const offered: Partial<Record<Shortcut, boolean>> = {
      Sit: sit && this.seat !== undefined, Stand: stand,
      'Pick up cup': pickUp.length > 0 && known.includes(from) && known.includes(grip),
      'Set it down': place.length > 0 && known.includes(surface),
    };
    return SHORTCUTS.filter(one => offered[one] ?? true);
  }

  /** No language is understood here, only these very words. False for any others, and the person then sees which there are. */
  enter(text: string): boolean {
    const words = SHORTCUTS.find(one => one.toLowerCase() === text.trim().toLowerCase());
    // Without a cup in the room these words mean nothing. Of a missing seat she says so.
    const shortcut = (words === 'Pick up cup' || words === 'Set it down') && !this.choices.includes(words) ? undefined : words;
    if (shortcut !== undefined && this.after) this.after.task = null;
    switch (shortcut) {
      case 'Hello': this.greet(); return true;
      case 'Look here': this.perform([{ id: 'look', action: 'lookAt', target: VIEWER, durationMs: 5000 }]); return true;
      case 'Sit': this.sit(); return true;
      case 'Stand': this.stand(); return true;
      case 'Pick up cup': this.pickUp(); return true;
      case 'Set it down': this.setDown(); return true;
      case 'Stop': this.scheduler.stop(); return true;
      case 'Resume': this.scheduler.resume(); return true;
      case undefined: this.tell(`You can choose: ${this.choices.join(', ')}.`); return false;
    }
  }

  private get scene(): SceneState { return this.scheduler.connect(() => undefined).state(); }
  /** The seat the room names first. */
  private get seat(): string | undefined { return this.scene.anchors.find(({ kind }) => kind === 'seat')?.id; }

  private sit(): void {
    const { seat } = this;
    if (seat !== undefined) this.perform([{ id: 'sit', action: 'sit', target: seat }]); else this.tell('There is nothing to sit on.');
  }

  /** One more thing can wait for the end of this. It is done only if she gets there, and the newest word takes its place. */
  private stand(): void {
    const after: LocalController['after'] = { task: null };
    // At once, and not for a second word that will be refused while she is getting up already.
    if (!this.after && !this.scene.stopped) this.after = after;
    this.perform([{ id: 'stand', action: 'stand' }], undefined, ({ status }) => {
      if (status === 'accepted' || status === 'running') return;
      if (this.after === after) this.after = null;
      if (status === 'succeeded') after.task?.();
      else if (after.task && status === 'cancelled') this.tell('She did not get up, so the cup stays where it is.');
    });
  }

  /** Goes there first, from wherever she is, and takes it with the right hand if she has the choice. */
  private pickUp(): void {
    const { posture, held } = this.scene;
    const { from, grip } = this.errand;
    if (held.left ?? held.right) { this.tell('She has something in her hand already.'); return; }
    if (this.after) { this.after.task = () => { this.pickUp(); }; return; }
    const { pickUp } = this.scheduler.abilities;
    this.inOrder([
      ...(posture === 'seated' ? [{ id: 'stand', action: 'stand' } as const] : []),
      { id: 'go', action: 'moveTo', target: from },
      { id: 'take', action: 'pickUp', hand: pickUp.includes('right') ? 'right' : pickUp[0] ?? 'right', target: grip },
    ]);
  }

  private setDown(): void {
    const { held } = this.scene;
    const hand = held.right ? 'right' : held.left ? 'left' : null;
    if (hand) this.perform([{ id: 'down', action: 'place', hand, target: this.errand.surface }]); else this.tell('There is nothing in her hands.');
  }

  /** Aloud where that can be heard. The sound is handed over as soon as the line has its turn. */
  private greet(): void {
    const { spoken } = this.greeting;
    const player = spoken && this.scheduler.abilities.say.includes('sound') ? this.player() : null;
    this.perform(this.hello(player ? spoken : undefined), undefined, ({ id, status }) => { if (spoken && player && id === 'line' && status === 'accepted') player.play(spoken.text, spoken); });
  }

  private hello(spoken?: SpokenLine): Command[] {
    const { gesture, expression, line } = this.greeting;
    const { lookAt, expressions, gestures, say } = this.scheduler.abilities;
    const hands = gestures.find(({ name }) => name === gesture)?.hands ?? [];
    const { held } = this.scene;
    const { kept } = this.scheduler;
    // The hand that carries something stays where it is, and so does one that the person holds or has pinned.
    const arms = { left: !held.left && !kept.includes('leftArm'), right: !held.right && !kept.includes('rightArm') };
    const free = hands.filter(one => (one === 'left' || arms.right) && (one === 'right' || arms.left));
    const hand = free.includes('right') ? 'right' : free[0];
    const commands: Command[] = [];
    if (lookAt.includes('viewer')) commands.push({ id: 'look', action: 'lookAt', target: VIEWER, durationMs: 3500 });
    if (hand) commands.push({ id: 'wave', action: 'gesture', name: gesture, hand });
    if (expressions.includes(expression)) commands.push({ id: 'smile', action: 'express', name: expression, weight: 0.4, durationMs: 3000 });
    if (spoken) commands.push({ id: 'line', action: 'say', text: spoken.text, mode: 'sound' });
    else if (say.includes('caption')) commands.push({ id: 'line', action: 'say', text: line, mode: 'caption' });
    return commands;
  }

  /** Each press is a session of its own, so the ids never run out. */
  private perform(commands: readonly Command[], then?: () => void, hear?: (result: ActionResult) => void): void {
    const session = this.scheduler.connect((result) => {
      hear?.(result);
      this.complain(commands, result);
      if (result.status === 'succeeded') then?.();
    });
    if (session.state().stopped) { this.tell('Everything is stopped. Choose Resume first.'); return; }
    if (commands.length === 0) this.tell('This figure has no greeting.');
    for (const command of commands) session.submit(command);
  }

  /** Each one only when the one before has worked. */
  private inOrder([first, ...rest]: readonly Command[]): void {
    if (first) this.perform([first], () => { this.inOrder(rest); });
  }

  private complain(commands: readonly Command[], result: ActionResult): void {
    if (result.status !== 'rejected' && result.status !== 'failed') return;
    const { action } = commands.find(({ id }) => id === result.id)!;
    this.tell(`${NAMES[action]} did not work: ${WHY[result.reason]}.`);
  }
}
