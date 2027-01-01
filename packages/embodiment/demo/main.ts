import {
  createEmbodimentStage, EMBODIMENT_GESTURES, STAGE_BACKDROPS, STAGE_LIGHTS, STAGE_LOOKS, STAGE_SHOTS,
  type EmbodimentExpression, type EmbodimentStage, type SavedPose, type StageModel, type StageMotion,
} from '@cgic/psfn-embodiment';
import { LocalController, StageActions, type ActionResult } from '@cgic/psfn-embodiment/actions';
import { STUDIO } from '@cgic/psfn-embodiment/worlds';
import { hasSample, readFigure, readMotions } from './sample.js';
import { speak, type Voice } from './voice.js';

const FEELINGS = [
  'neutral', 'joy', 'love', 'amusement', 'curiosity', 'surprise', 'pride', 'embarrassment', 'sadness', 'fear', 'anger', 'relief',
] as const satisfies readonly EmbodimentExpression[];
/** How long a feeling lasts, in milliseconds. */
const HOLD_MS = 6000;

const find = <Kind extends Element>(selector: string): Kind => document.querySelector<Kind>(selector)!;
const status = find('#status');
const line = find('#line');
const talk = find<HTMLButtonElement>('#talk');
const feelings = find<HTMLFieldSetElement>('#feelings');
const gestures = find<HTMLFieldSetElement>('#gestures');
const asking = find<HTMLFieldSetElement>('#asking');
const posing = find<HTMLFieldSetElement>('#posing');
const clothes = find<HTMLFieldSetElement>('#clothes');
const file = find<HTMLInputElement>('#file');
const sample = find<HTMLButtonElement>('#sample');

const title = (word: string): string => `${word[0]!.toUpperCase()}${word.slice(1).replaceAll(/_|(?=[A-Z])/gu, ' ').toLowerCase()}`;
const say = (text: string): void => { status.textContent = text; };
const failed = (error: unknown): void => {
  console.error(error);
  say(error instanceof Error ? error.message : 'Something went wrong.');
};

/** One of several words, as a row of buttons. Tells the first one right away. */
function choice<Word extends string>(id: string, words: readonly Word[], first: Word, choose: (word: Word) => void): void {
  find(`#${id}`).append(...words.map((word) => {
    const label = document.createElement('label');
    const input = Object.assign(document.createElement('input'), { type: 'radio', name: id, checked: word === first });
    input.addEventListener('change', () => { choose(word); });
    label.append(input, title(word));
    return label;
  }));
  choose(first);
}

function begin(stage: EmbodimentStage): void {
  let acts = 0;
  let audio: AudioContext | undefined;
  let voice: Voice | null = null;
  const actions = new StageActions(stage, {
    caption(text) { line.textContent = text; },
    sound: {
      start(_text, cues) { voice = speak(audio!, cues); },
      state: () => voice?.state() ?? { phase: 'failed', reason: 'audioUnavailable' },
      stop() { voice?.stop(); voice = null; },
    },
  });
  /** Each press is a caller of its own, and hears how it ended. */
  const ask = (command: object, told?: (result: ActionResult) => void): void => {
    actions.connect((result) => {
      if (result.status === 'rejected' || result.status === 'failed') {
        say(result.reason === 'localStop' ? 'Everything is stopped. Press Resume first.' : `That did not work: ${result.reason}.`);
      }
      told?.(result);
    }).submit({ id: 'press', ...command });
  };
  /** A whole-body mood uses everything she has, so what is under way ends first. */
  const feel = (expression: EmbodimentExpression): void => {
    actions.scheduler.grab();
    actions.scheduler.letGo();
    stage.act({
      id: `demo-${acts += 1}`, timestamp: new Date().toISOString(), provenance: 'chosen', expression, intensity: 0.9, pose: 'mood', holdMs: HOLD_MS,
    });
  };
  const button = (word: string, press: () => void): HTMLButtonElement => {
    const made = Object.assign(document.createElement('button'), { type: 'button', textContent: title(word) });
    made.addEventListener('click', press);
    return made;
  };
  feelings.append(...FEELINGS.map(expression => button(expression, () => { feel(expression); })));
  const gestureButtons = new Map(EMBODIMENT_GESTURES.map(gesture => [gesture, button(gesture, () => {
    const hands = actions.scheduler.abilities.gestures.find(({ name }) => name === gesture)?.hands ?? [];
    say('');
    // One arm is enough where it can do it, and the other one goes on with what it does.
    ask({ action: 'gesture', name: gesture, hand: hands.includes('right') ? 'right' : 'both' });
  })]));
  gestures.append(...gestureButtons.values());
  const local = new LocalController(actions.scheduler, say);
  const halt = button('Stop', () => {
    const stopped = halt.textContent === 'Stop';
    local.enter(stopped ? 'Stop' : 'Resume');
    halt.textContent = stopped ? 'Resume' : 'Stop';
    say('');
  });
  const asks = new Map((['Hello', 'Look here', 'Sit', 'Stand', 'Pick up cup', 'Set it down'] as const).map(word => [word, button(word, () => { say(''); local.enter(word); })]));
  asking.append(...asks.values(), halt);
  /** Sitting and carrying need a room with things in it. */
  const offer = (): void => {
    const { choices } = local;
    for (const [word, made] of asks) made.hidden = !choices.includes(word);
  };
  const soft = find<HTMLInputElement>('#soft');
  soft.addEventListener('change', () => { stage.setYielding(soft.checked); soft.checked = stage.yielding; });

  /** Her ready-made looks. */
  const dress = (): void => {
    const { wardrobe } = stage;
    clothes.hidden = !wardrobe?.presets.length;
    const title = clothes.firstElementChild!;
    clothes.replaceChildren(title);
    if (!wardrobe) return;
    const change = (next: Parameters<typeof wardrobe.wear>[0]): void => { say(''); wardrobe.wear(next).catch(failed); };
    clothes.append(...wardrobe.presets.map(({ id, garments, shape }) => button(id, () => { change({ garments, shape }); })));
  };

  let kept: SavedPose | null = null;
  const handles = find<HTMLInputElement>('#handles');
  handles.addEventListener('change', () => { stage.setPosing(handles.checked); });
  const hold = button('Hold it', () => { stage.takePose(kept); });
  hold.disabled = true;
  posing.append(
    button('Keep this pose', () => { kept = stage.pose(); hold.disabled = kept === null; }), hold,
    button('Let go', () => { stage.takePose(null); }),
  );

  choice('light', STAGE_LIGHTS, 'day', (light) => { stage.setLight(light); });
  const rooms = [...STAGE_BACKDROPS.filter(room => room !== 'picture'), 'furnished'] as const;
  choice('room', rooms, 'apartment', (room) => {
    Promise.all([stage.setScene(room === 'furnished' ? STUDIO : null), room === 'furnished' ? null : stage.setBackdrop(room)]).then(offer, failed);
  });
  choice('look', STAGE_LOOKS, 'anime', (look) => { stage.setLook(look); });
  choice('shot', STAGE_SHOTS, 'knees', (shot) => { stage.setShot(shot); });
  const still = find<HTMLInputElement>('#still');
  still.addEventListener('change', () => { stage.setStill(still.checked); });

  talk.addEventListener('click', () => {
    // Made here, because a browser lets a page make a sound only after somebody has pressed something.
    audio ??= new AudioContext();
    audio.resume().catch(failed);
    say('');
    ask({ action: 'say', text: 'La la la', mode: 'sound' }, ({ status: now }) => {
      if (now === 'accepted') return;
      talk.disabled = now === 'running';
      stage.setTurn(now === 'running' ? 'talking' : 'idle');
    });
  });

  let motions: Promise<readonly StageMotion[]> | undefined;
  let current = new AbortController();
  async function show(read: () => Promise<StageModel>): Promise<void> {
    current.abort();
    const { signal } = current = new AbortController();
    say('Loading …');
    try {
      const [model, known] = await Promise.all([read(), motions ??= readMotions()]);
      await stage.load({ ...model, motions: known.filter(({ kind }) => kind === 'idle') }, signal);
      say('');
      offer();
      dress();
      for (const part of [talk, feelings, gestures, asking, clothes, posing]) part.disabled = false;
      await stage.addMotions(known.filter(({ kind }) => kind !== 'idle'), signal);
      for (const [gesture, made] of gestureButtons) made.disabled = !actions.scheduler.abilities.gestures.some(({ name }) => name === gesture);
    } catch (error) { if (!signal.aborted) failed(error); }
  }

  const open = (chosen: File | undefined): void => { if (chosen) void show(() => Promise.resolve({ data: chosen })); };
  file.addEventListener('change', () => {
    open(file.files?.[0]);
    // So that the same file can be chosen again after it was changed.
    file.value = '';
  });
  const area = find<HTMLElement>('.stage');
  area.addEventListener('dragover', (event) => { event.preventDefault(); area.dataset.dropping = ''; });
  area.addEventListener('dragleave', () => { delete area.dataset.dropping; });
  area.addEventListener('drop', (event) => {
    event.preventDefault();
    delete area.dataset.dropping;
    open(event.dataTransfer?.files[0]);
  });
  sample.hidden = !hasSample;
  sample.addEventListener('click', () => { void show(readFigure); });
  if (hasSample) void show(readFigure);
  else say('Open a .vrm or .glb file to begin.');
}

try {
  begin(createEmbodimentStage(find('canvas'), { onFailed: failed }));
} catch (error) { failed(error); }
