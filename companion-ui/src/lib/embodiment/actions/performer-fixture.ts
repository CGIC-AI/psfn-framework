import type { Abilities, GestureHand, Hand, Target } from './catalog.js';
import type { CueTrack } from './cues.js';
import type { Performer, SoundState } from './performer.js';

/** A body that only keeps books, for tests. It objects when something is started twice or ended without a beginning. */
export class FakePerformer implements Performer {
  abilities: Abilities = {
    lookAt: ['viewer', 'anchor', 'point'],
    expressions: ['joy', 'surprise'],
    gestures: [{ name: 'wave', hands: ['left', 'right'] }, { name: 'celebrate', hands: ['both'] }],
    say: ['caption', 'sound'],
    reach: ['left', 'right'],
  };
  anchors = [{ id: 'shelf', kind: 'surface' }];
  readonly posture = 'standing';
  /** What goes on, by the part of her that does it. */
  readonly going = new Map<string, unknown>();
  readonly mistakes: string[] = [];
  readonly mouths: (Readonly<Record<string, number>> | null)[] = [];
  begun = 0;
  playing = true;
  distance: number | 'unreachable' | 'blocked' | 'missingTarget' = 0;
  speech: SoundState = { phase: 'waiting' };
  cues: CueTrack | null = null;

  private change(part: string, next: unknown): void {
    if ((next === null) !== this.going.has(part)) this.mistakes.push(`${part}: ${next === null ? 'ended' : 'started'} twice`);
    if (next === null) this.going.delete(part);
    else { this.begun += 1; this.going.set(part, next); }
  }

  look(target: Target | null): void { this.change('gaze', target); }
  express(name: string | null): void { this.change('face', name); }
  gesture(name: string, hand: GestureHand): void { for (const arm of arms(hand)) this.change(arm, name); }
  gesturing(): boolean { return this.playing; }
  dropGesture(hand: GestureHand): void { for (const arm of arms(hand)) this.change(arm, null); }
  reach(hand: Hand, target: Target | null): void { this.change(hand, target); }
  gap(): FakePerformer['distance'] { return this.distance; }
  caption(text: string | null): void { this.change('voice', text); }
  startSound(text: string, cues: CueTrack): void { this.change('voice', text); this.cues = cues; }
  sound(): SoundState { return this.speech; }
  stopSound(): void { this.change('voice', null); }
  mouth(shape: Readonly<Record<string, number>> | null): void { this.mouths.push(shape && { ...shape }); }
}

const arms = (hand: GestureHand): readonly Hand[] => hand === 'both' ? ['left', 'right'] : [hand];
