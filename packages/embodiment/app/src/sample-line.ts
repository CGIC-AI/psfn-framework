import type { Cue, StageActions } from '@cgic/psfn-embodiment/actions';
import line from '../../peer/line.json';
import sound from '../../peer/line.wav?url';

const HEADER = 44;

/** Lets her say the line that comes with the package, with the mouth that belongs to it. Resolves when it is over. */
export async function speakSampleLine(actions: StageActions, tell: (line: string) => void): Promise<void> {
  const response = await fetch(sound);
  if (!response.ok) throw new Error('The spoken line could not be read.');
  const samples = new Int16Array(await response.arrayBuffer(), HEADER, line.samples);
  await new Promise<void>((resolve) => {
    actions.connect(({ status }) => {
      if (status === 'accepted' || status === 'running') {
        // She waits for the sound from her next step on.
        const begin = (): void => { if (!actions.speech?.play(line.text, { samples, cues: line.cues as Cue[] }) && status === 'accepted') requestAnimationFrame(begin); };
        if (status === 'accepted') begin();
        return;
      }
      tell(status === 'succeeded' ? 'She has said hello.' : 'The line broke off.');
      resolve();
    }).submit({ id: 'line', action: 'say', text: line.text, mode: 'sound' });
  });
}
