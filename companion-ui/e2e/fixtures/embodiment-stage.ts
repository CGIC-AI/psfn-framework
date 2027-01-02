import { AnimationAction, AnimationMixer, Skeleton } from 'three';
import { LocalController, StageActions } from '../../src/lib/embodiment/actions/index.js';
import { createEmbodimentStage, type EmbodimentStage, type StageOptions } from '../../src/lib/embodiment/index.js';
import { measureStage } from '../../src/lib/embodiment/measuring.js';
import { companionModel, motionFile } from '../../src/lib/embodiment/model-fixture.js';
import { STUDIO } from '../../src/lib/embodiment/world/studio.js';
import { TouchGestures } from '../../src/lib/touch-gestures.js';
import type { TouchInteractionInput } from '../../src/lib/touch-interactions.js';
import { touchReaction } from '../../src/lib/touch-reactions.js';

/** What the page holds on the graphics card, by kind, and how often it asked for a drawing. */
const held = new Map<string, Set<unknown>>();
let draws = 0;
const card = WebGL2RenderingContext.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
for (const kind of ['Buffer', 'Framebuffer', 'Program', 'Renderbuffer', 'Shader', 'Texture', 'VertexArray']) {
  const create = card[`create${kind}`]!;
  const remove = card[`delete${kind}`]!;
  const things = new Set<unknown>();
  held.set(kind, things);
  card[`create${kind}`] = function (...args) {
    const thing = create.apply(this, args);
    things.add(thing);
    return thing;
  };
  card[`delete${kind}`] = function (thing) {
    things.delete(thing);
    return remove.call(this, thing);
  };
}
for (const name of ['drawArrays', 'drawElements']) {
  const draw = card[name]!;
  card[name] = function (...args) {
    draws += 1;
    return draw.apply(this, args);
  };
}

/** How often the page asked for a picture, and was given one. */
const frames = { asked: 0, served: 0 };
const ask = window.requestAnimationFrame.bind(window);
window.requestAnimationFrame = (task) => {
  frames.asked += 1;
  return ask((now) => { frames.served += 1; task(now); });
};

/** What a line sounds like: half a second of a low tone, with an open mouth. */
const TONE = { samples: Int16Array.from({ length: 12_000 }, (_, at) => 9000 * Math.sin(at / 20)), cues: [{ at: 0, vowel: 'aa', weight: 0.8 }] } as const;

const graphics = (canvas: HTMLCanvasElement): WebGL2RenderingContext => canvas.getContext('webgl2')!;

const fixture = {
  companionModel,
  motionFile,
  /** Chance with which her head makes no small movements of its own. */
  quiet: () => 0.99,
  draws: () => draws,
  frames: () => ({ ...frames }),
  measureStage,
  room: STUDIO,
  /** Of these a browser can count what is still alive. */
  kinds: { AnimationAction, AnimationMixer, Skeleton, Worker, ImageBitmap, AudioBufferSourceNode },
  /** Lets her say something aloud; resolves with how it ended. */
  speak: (actions: StageActions, text = 'Hello there'): Promise<string> => new Promise((resolve) => {
    actions.connect((result) => {
      if (result.status === 'running') return;
      if (result.status !== 'accepted') { resolve('reason' in result ? `${result.status} ${result.reason}` : result.status); return; }
      const begin = (): void => { if (!actions.speech?.play(text, TONE)) requestAnimationFrame(begin); };
      begin();
    }).submit({ id: 'aloud', action: 'say', text, mode: 'sound' });
  }),
  held: () => Object.fromEntries([...held].map(([kind, things]) => [kind, things.size])),
  open(options?: StageOptions): { canvas: HTMLCanvasElement; stage: EmbodimentStage } {
    const canvas = document.createElement('canvas');
    document.body.append(canvas);
    return { canvas, stage: createEmbodimentStage(canvas, options) };
  },
  /** A stage whose companion can be touched as in the app, and what came of it so far. */
  openToTouch(options: StageOptions = {}) {
    const answers: string[] = [];
    const sent: TouchInteractionInput[] = [];
    const gestures = new TouchGestures({
      answer(touch) { if (opened.stage.react(touchReaction(touch))) answers.push(touch.kind); },
      send(interaction) { sent.push(interaction); },
    });
    const opened = fixture.open({ ...options, onTouch: (region, down) => gestures.begin(region, down) });
    return { ...opened, answers, sent };
  },
  /** Somebody who asks her for things, and what came of it. `captions` are the lines that were shown. */
  direct(stage: EmbodimentStage) {
    const results: string[] = [];
    const captions: (string | null)[] = [];
    const actions = new StageActions(stage, { caption: (text) => { captions.push(text); } });
    const session = actions.connect((result) => { results.push([result.id, result.status, 'reason' in result ? result.reason : ''].join(' ').trim()); });
    const said: string[] = [];
    return { actions, session, results, captions, said, local: new LocalController(actions.scheduler, (line) => { said.push(line); }) };
  },
  graphics,
  /**
   * Share of the picture that shows the fixture's purple and how far to the right its upper half lies, how high it reaches left of her body, the darkest
   * spot on the floor before her, and the colour in the upper left corner.
   */
  async look(canvas: HTMLCanvasElement): Promise<{ purple: number; across: number; hand: number; shade: number; corner: number[] }> {
    const gl = graphics(canvas);
    const { drawingBufferWidth: width, drawingBufferHeight: height } = gl;
    const pixels = new Uint8Array(width * height * 4);
    // The stage leaves out a picture now and then to keep its pace, and nothing can be read then.
    for (let time = 0; time < 30 && pixels.every(part => part === 0); time += 1) {
      // Asked for after the stage did, so this runs right after its drawing, before the picture is gone.
      await new Promise(requestAnimationFrame);
      // While the stage waits for the light of a room, three.js leaves the buffer bound that the answer goes into, and binds it again itself.
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    }
    let purple = 0;
    let shade = 255;
    const upper: number[] = [];
    const heights: number[] = [];
    for (let at = 0; at < pixels.length; at += 4) {
      const [red = 0, green = 0, blue = 0] = pixels.subarray(at, at + 3);
      const pixel = at / 4;
      const [across, up] = [pixel % width / width, Math.floor(pixel / width) / height];
      if (red < green * 1.3 || blue < green * 1.3 || blue < 40) {
        if (up < 0.1 && Math.abs(across - 0.5) < 0.1) shade = Math.min(shade, green);
        continue;
      }
      purple += 1;
      if (up > 0.5) upper.push(across);
      if (across < 0.42) heights.push(up);
    }
    const corner = (Math.floor(height * 0.95) * width + Math.floor(width * 0.05)) * 4;
    const mean = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
    return {
      purple: purple / (width * height), across: mean(upper), hand: mean(heights), shade,
      corner: [...pixels.subarray(corner, corner + 3)],
    };
  },
};

declare global { interface Window { fixture: typeof fixture } }
window.fixture = fixture;
