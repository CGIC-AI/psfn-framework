import { StageActions, type ActionResult, type CueTrack } from '../../../companion-ui/src/lib/embodiment/actions/index.js';
import { ControllerLink } from '../../../companion-ui/src/lib/embodiment/actions/socket.js';
import { createEmbodimentStage } from '../../../companion-ui/src/lib/embodiment/index.js';
import { speakerOn, type Speaker } from '../../../companion-ui/src/lib/embodiment/speech/speaker.js';
import { openSpeaker, StreamedSpeech } from '../../../companion-ui/src/lib/embodiment/speech/index.js';

/** The page that `browser.mjs` opens: the sample figure with a voice, and instruments that say what can be seen and heard when. */
const canvas = document.querySelector('canvas')!;
// While she keeps still nothing is drawn, and the last picture has to remain readable.
const graphics = canvas.getContext('webgl2', { antialias: true, alpha: true, preserveDrawingBuffer: true })!;
const stage = createEmbodimentStage(canvas, { quality: 'light' });
stage.setShot('face');

let speaker: Speaker | null = null;
let speech: StreamedSpeech | null = null;
/** When each piece begins on the clock of the sound. */
const plans: { readonly at: number; readonly length: number }[] = [];
let context: AudioContext | null = null;
const results: string[] = [];

const actions = new StageActions(stage, {
  caption: (text) => { document.title = text ?? 'Speech check'; },
  get sound() {
    return speech ? {
      start(text: string, cues: CueTrack) { plans.length = 0; speech!.start(text, cues); },
      state: () => speech!.state(),
      stop() { speech!.stop(); },
    } : undefined;
  },
  step: () => { link.tend(); },
});
const link = new ControllerLink(actions.scheduler, { addresses: [], speech: () => speech, onResult: (result) => { note(result); } });
const note = (result: ActionResult | { id: string; status: string; reason: string }): void => {
  results.push([result.id, result.status, 'reason' in result ? result.reason : ''].join(' ').trim());
};

document.querySelector('button')!.addEventListener('click', () => {
  const Native = window.AudioContext;
  // Only to read its clock from outside, as a second opinion.
  window.AudioContext = class extends Native { constructor(options?: AudioContextOptions) { super(options); context = this; } };
  void openSpeaker().then((opened) => {
    speaker = opened;
    speech = new StreamedSpeech({
      get now() { return opened.now; },
      get heard() { return opened.heard; },
      get running() { return opened.running; },
      open() {
        const one = opened.open();
        return { play(wave, at) { plans.push({ at, length: wave.length }); one.play(wave, at); }, stop() { one.stop(); } };
      },
    });
    stage.setSpeech(speech.loudness);
  });
});

/** The mouth and what is around it, as far as the picture shows it there. */
const MOUTH = { x: 0.42, y: 0.58, width: 0.16, height: 0.15 };
function look(): Uint8Array {
  const { width, height } = canvas;
  const size = [Math.round(MOUTH.width * width), Math.round(MOUTH.height * height)] as const;
  const pixels = new Uint8Array(size[0] * size[1] * 4);
  graphics.bindFramebuffer(graphics.FRAMEBUFFER, null);
  // From below, unlike the page.
  graphics.readPixels(Math.round(MOUTH.x * width), Math.round((1 - MOUTH.y - MOUTH.height) * height), ...size, graphics.RGBA, graphics.UNSIGNED_BYTE, pixels);
  return pixels;
}
const apart = (one: Uint8Array, other: Uint8Array): number => one.reduce((sum, value, at) => sum + Math.abs(value - other[at]!), 0) / one.length;
/** Asked for after the stage did, so it runs right after its drawing. */
const frame = (): Promise<number> => new Promise((done) => { requestAnimationFrame(() => { done(performance.now()); }); });
const wait = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms); });

/** When a sample of the line under way leaves the device, in the time of the page, by what the browser says itself. */
function audible(sample: number): number {
  const { contextTime = 0, performanceTime = 0 } = context!.getOutputTimestamp();
  return performanceTime + (plans[0]!.at + sample / 24_000 - contextTime) * 1000;
}

const check = {
  results,
  stage,
  link,
  scheduler: actions.scheduler,
  async load(figure: string, motions: readonly { id: string; kind: 'gesture'; gesture: string; file: string }[]) {
    await stage.load({ data: await (await fetch(figure)).arrayBuffer() });
    await stage.addMotions(await Promise.all(motions.map(async ({ file, ...motion }) => ({ ...motion, loop: false, data: await (await fetch(file)).arrayBuffer() }))) as Parameters<typeof stage.addMotions>[0]);
  },
  sounds: () => speech !== null,
  clock: () => {
    const { contextTime, performanceTime } = context!.getOutputTimestamp();
    return { rate: context!.sampleRate, now: context!.currentTime, contextTime, performanceTime, page: performance.now(), base: context!.baseLatency, output: context!.outputLatency, heard: speaker!.heard };
  },
  state: () => speech?.state(),
  mute() { speaker!.close(); },
  /** Somebody in the page asks for something. */
  ask(command: object) { return actions.connect(note).submit(command); },
  async act(command: object): Promise<string> {
    return new Promise((done) => { actions.connect(({ status }) => { if (status !== 'accepted' && status !== 'running') done(status); }).submit(command); });
  },

  /**
   * How long after the sound of each cue the mouth is seen half and fully open, in milliseconds. `cues` are samples at
   * which it opens fully. Measured on the picture, against a picture with closed and one with open lips.
   */
  async timing(cues: readonly number[]) {
    stage.setStill(true);
    const settled = async (shape: Parameters<typeof stage.setMouth>[0]): Promise<Uint8Array> => {
      stage.setMouth(shape);
      for (let turn = 0; turn < 40; turn += 1) await frame();
      return look();
    };
    const closed = await settled({ aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 });
    const open = apart(await settled({ aa: 1, ih: 0, ou: 0, ee: 0, oh: 0 }), closed);
    const noise = apart(await settled({ aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 }), closed);
    stage.setMouth(null);
    document.body.dataset.timing = 'ready';
    while (speech!.state().phase !== 'playing') await frame();
    const seen: { at: number; much: number }[] = [];
    const heard = cues.map(() => 0);
    while (speech!.state().phase === 'playing') {
      const at = await frame();
      seen.push({ at, much: apart(look(), closed) / open });
      cues.forEach((sample, index) => { const due = audible(sample); if (due > at - 100) heard[index] = due; });
    }
    stage.setStill(false);
    delete document.body.dataset.timing;
    /** The first moment around a cue at which the mouth was that far open, between two pictures if need be. */
    const reached = (due: number, share: number): number => {
      const from = seen.findIndex(({ at }) => at > due - 150);
      const index = seen.findIndex(({ much }, place) => place > from && much >= share);
      const [before, after] = [seen[index - 1]!, seen[index]!];
      return before.at + (after.at - before.at) * Math.max(0, share - before.much) / (after.much - before.much) - due;
    };
    const gaps = seen.slice(1).map(({ at }, index) => at - seen[index]!.at);
    return { half: heard.map(due => reached(due, 0.5)), full: heard.map(due => reached(due, 0.9)), noise: noise / open, open, longest: Math.max(...gaps), frames: seen.length };
  },

  /**
   * Stops a line in the middle with the mouth wide open. How much the mouth still differs from the one before the line,
   * 1 for the open one, picture by picture with its time in milliseconds. `count` pictures.
   */
  async interrupt(count: number) {
    stage.setStill(true);
    const closed = await (async () => { for (let turn = 0; turn < 40; turn += 1) await frame(); return look(); })();
    document.body.dataset.timing = 'ready';
    while (speech!.state().phase !== 'playing') await frame();
    await wait(500);
    await frame();
    const wide = apart(look(), closed);
    const began = performance.now();
    actions.scheduler.grab(['voice']);
    actions.scheduler.letGo(['voice']);
    const seen: { ms: number; much: number }[] = [];
    for (let turn = 0; turn < count; turn += 1) {
      const at = await frame();
      seen.push({ ms: at - began, much: apart(look(), closed) / wide });
    }
    stage.setStill(false);
    delete document.body.dataset.timing;
    return seen.map(({ ms, much }) => ({ ms: Math.round(ms), much: Number(much.toFixed(3)) }));
  },

  /** Plays pieces through the real loudspeaker code into memory. What comes out where the pieces meet, and after a stop? */
  async pieces() {
    const offline = new OfflineAudioContext(1, 48_000, 24_000);
    const memory = speakerOn(offline as unknown as AudioContext);
    const sample = (at: number): number => 0.5 * Math.sin(at * 2 * Math.PI * 440 / 24_000);
    const wave = (from: number): Float32Array<ArrayBuffer> => Float32Array.from({ length: 2400 }, (_, at) => sample(from + at));
    const first = memory.open();
    const start = 480;
    for (let at = 0; at < 10; at += 1) first.play(wave(at * 2400), (start + at * 2400) / 24_000);
    let other = 0;
    void offline.suspend(0.512).then(() => {
      first.stop();
      // The next line begins at once and is as loud as it should be.
      other = Math.ceil((offline.currentTime + 0.1) * 24_000);
      memory.open().play(wave(0), other / 24_000);
      return offline.resume();
    });
    const out = (await offline.startRendering()).getChannelData(0);
    const stopped = Math.round(0.512 * 24_000);
    const error = (from: number, to: number, wanted: (at: number) => number): number => {
      let most = 0;
      for (let at = from; at < to; at += 1) most = Math.max(most, Math.abs(out[at]! - wanted(at)));
      return most;
    };
    return {
      playing: error(0, stopped - 128, at => (at < start ? 0 : sample(at - start))),
      silence: error(stopped + 128 + 360, other, () => 0),
      next: error(other, other + 2400, at => sample(at - other)),
      after: error(other + 2400, 48_000, () => 0),
      jump: out.subarray(stopped, stopped + 600).reduce((most, value, at, all) => Math.max(most, at ? Math.abs(value - all[at - 1]!) : 0), 0),
    };
  },
};

declare global { interface Window { check: typeof check } }
window.check = check;
