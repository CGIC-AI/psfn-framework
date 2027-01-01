import type { Scene, WebGLRenderer } from 'three';
import type { DeviceClass, Profile } from './quality.js';
import type { Effector } from './reach/effectors.js';

/** A change of how much of the picture the device draws. `at` is a time of `performance.now`. */
export interface LevelChange { readonly at: number; readonly level: number }

/** Who leads or pins a part of her. */
export interface PartOwner { readonly effector: Effector; readonly owner: string | null; readonly pinned: boolean }

/**
 * What the stage counts as it goes along. Counting costs nothing that could be felt, and the rest is only put together when
 * somebody reads it. Null always means that there is nothing to tell, and never zero.
 */
export interface StageStats {
  /** Simulated points of cloth and flesh, and what the last answer of their worker took, in milliseconds. */
  readonly points: number | null;
  readonly milliseconds: number | null;
  /** Steps of 1/60 s that she took since she came or since `reset`, and whole ones that were left out because a picture came too late. */
  readonly steps: number;
  readonly dropped: number;
  /** What one step cost on average in the last picture that had any, in milliseconds. */
  readonly stepMs: number | null;
  /** Pictures so far, and what handing the last one to the graphics card cost the processor, in milliseconds. */
  readonly pictures: number;
  readonly drawMs: number | null;
  /** Of the last picture with everything in it: shadows, what is behind her, glow, and both eyes in a headset. */
  readonly calls: number;
  readonly triangles: number;
  readonly deviceClass: DeviceClass;
  readonly profile: Profile;
  /** 0 is the most that there is to see. `levels` are the newest changes, the oldest first. */
  readonly level: number;
  readonly levels: readonly LevelChange[];
  /** Touches right now: of the person, and of things in the room. */
  readonly contacts: number;
  readonly owners: readonly PartOwner[];
  /** What three.js holds on the graphics card. */
  readonly held: { readonly geometries: number; readonly textures: number; readonly programs: number };
  /** Contexts that the graphics card took away so far. */
  readonly losses: number;
  readonly seed: number;
}

/** What `measureStage` finds out beyond that, because it has to look for it. */
export interface StageMeasures extends StageStats {
  /** What the graphics card needed for a picture lately, in milliseconds. Null until the first answer. */
  readonly gpuMs: number | 'unavailable' | null;
  /** No page is told what the compositor of a headset does. */
  readonly compositorMs: 'unavailable';
  /** Textures that hang on what is shown, with their mipmaps, in bytes. `unseen` are others that three.js holds, such as buffers for the glow. */
  readonly textures: { readonly count: number; readonly bytes: number; readonly unseen: number };
  /** Meshes that the card has to blend, which is where a pixel is drawn more than once. Nobody can count the pixels themselves. */
  readonly blended: number;
  /** 2 while somebody wears a headset. */
  readonly views: number;
  /** Seconds of speech that have arrived and are not heard yet. Null while she is muted. */
  readonly queuedSpeech: number | null;
  readonly skeletons: number;
  /** Solid bodies among the things of the room. Null without any. */
  readonly bodies: number | null;
  /** JavaScript memory in bytes, where the browser tells. */
  readonly heap: number | 'unavailable';
  /** The most there ever was since measuring began. It may stay high although everything was given back. */
  readonly peak: { readonly textures: number; readonly heap: number | 'unavailable' };
}

/** One picture, for whoever records them. */
export interface PictureMeasure {
  /** When it was drawn, by `performance.now`, and how long after the one before it, in milliseconds. */
  readonly at: number;
  readonly interval: number;
  readonly steps: number;
  readonly dropped: number;
  /** All steps of this picture together, and handing it to the graphics card. */
  readonly simulationMs: number;
  readonly drawMs: number;
  /** Of an earlier picture: the card answers late. */
  readonly gpuMs: number | 'unavailable' | null;
  readonly calls: number;
  readonly triangles: number;
  readonly level: number;
}

/** What a tool that measures may look into. It reads, and changes nothing. */
export interface StageInsides {
  readonly renderer: WebGLRenderer;
  /** Everything that is shown in front of what stands behind her. */
  readonly scene: Scene;
  readonly bodies: number | null;
  /** As in `StageStats`. A card that was away has forgotten everything it was asked. */
  readonly losses: number;
}

/** Someone who stands beside each picture; see `EmbodimentStage.watch`. */
export interface StageWatcher {
  /** Right before the picture goes to the graphics card, and right after. */
  readonly begin: (insides: StageInsides) => void;
  readonly end: (picture: Omit<PictureMeasure, 'gpuMs'>, insides: StageInsides) => void;
}

export interface MeasureOptions {
  /** Seconds of speech that wait to be heard, from whoever plays it. Null while she is muted. */
  readonly queuedSpeech?: () => number | null;
}

/** What `measureStage` of `measuring.ts` gives. It looks at the stage only until `dispose`, and one of them at a time. */
export interface StageMeasuring {
  /** Goes through everything that is shown, so ask a few times a second at most. Null while nobody is on the stage. */
  readonly read: () => StageMeasures | null;
  /** Hears of every picture from now on. Null ends that. */
  readonly record: (listener: ((picture: PictureMeasure) => void) | null) => void;
  readonly dispose: () => void;
}
