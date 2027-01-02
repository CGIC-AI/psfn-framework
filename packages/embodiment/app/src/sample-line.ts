import { readSpokenLine, type Greeting, type SpokenLine, type StageActions } from '@cgic/psfn-embodiment/actions';
import line from '../../peer/line.spoken.json';
import sound from '../../peer/line.spoken.wav?url';

/** How she says hello. Its sound is added once sound is on, because nobody else needs it. */
export const GREETING: { -readonly [Key in keyof Greeting]: Greeting[Key] } = { gesture: 'wave', expression: 'joy', line: line.text };

let spoken: Promise<SpokenLine> | undefined;
/** The line that comes with the package, with the mouth that belongs to it. */
export function readSampleLine(): Promise<SpokenLine> {
  spoken ??= fetch(sound).then(async (response) => {
    if (!response.ok) throw new Error('The spoken line could not be read.');
    return readSpokenLine(line, await response.arrayBuffer());
  }).catch((error: unknown) => { spoken = undefined; throw error; });
  return spoken;
}

/** Lets her say that line and nothing else. Resolves when it is over. */
export async function speakSampleLine(actions: StageActions, tell: (line: string) => void): Promise<void> {
  const recorded = await readSampleLine();
  await new Promise<void>((resolve) => {
    actions.connect(({ status }) => {
      if (status === 'accepted' || status === 'running') {
        // She waits for the sound from her next step on.
        const begin = (): void => { if (!actions.speech?.play(recorded.text, recorded) && status === 'accepted') requestAnimationFrame(begin); };
        if (status === 'accepted') begin();
        return;
      }
      tell(status === 'succeeded' ? 'The greeting is over.' : 'The line broke off.');
      resolve();
    }).submit({ id: 'line', action: 'say', text: recorded.text, mode: 'sound' });
  });
}
