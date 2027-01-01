import type { PerspectiveCamera, Quaternion, Ray, Scene, Vector3, WebGLRenderer } from 'three';
import type { Effector } from '../reach/effectors.js';
import type { BodyRegion } from '../touch.js';
import type { Room } from '../world/room.js';
import type { SceneObject, Transform } from '../world/scene.js';

/** Where something is in the room, and how it is turned there. */
export interface Pose { readonly position: Vector3; readonly rotation: Quaternion }

/** A handle as the person sees it. */
export interface Handle { readonly effector: Effector; readonly at: Vector3; readonly pinned: boolean }

/** Leads parts of her, as the finger does on the flat page. */
export interface Grabbing {
  readonly handles: () => readonly Handle[];
  /** Takes a part. Gives back where it is, turned as `ReachOptions.rotation` means it, or null when nobody can take it. */
  readonly take: (effector: Effector) => Pose | null;
  /** Without a rotation a hand goes along with its arm. */
  readonly lead: (effector: Effector, position: Vector3, rotation: Quaternion | null) => void;
  /** `meant`: the person let go. Otherwise it was lost, and nothing of it counts. */
  readonly letGo: (effector: Effector, meant: boolean) => void;
  /** Keeps a part where it is, whoever lets go of it, or frees it. */
  readonly pin: (effector: Effector, on: boolean) => void;
}

/** Something in the room, and where it is now. */
export interface RoomThing { readonly object: SceneObject; readonly at: Transform }

/** Moves the things of the room. */
export interface RoomThings {
  /** Everything that can be taken. */
  readonly all: () => readonly RoomThing[];
  /** Gives back where it is, or null when nobody can take it. */
  readonly take: (id: string) => Pose | null;
  /** False when it is not in that hand any more. */
  readonly lead: (id: string, position: Vector3, rotation: Quaternion) => boolean;
  /** As `Grabbing.letGo`. */
  readonly letGo: (id: string, meant: boolean) => void;
}

/** How sharply the headset draws. */
export interface HeadsetDetail {
  /** Share of the full resolution. A headset takes it only with a new session. */
  readonly scale: number;
  /** How much less is drawn at the edge of the sight, 0 to 1. Only where the headset can do that. */
  readonly foveation: number;
}

/** What a controller needs to touch her like a finger. */
export interface Touchable {
  readonly region: (ray: Ray) => BodyRegion | null;
  /** The finger goes down on her. False when she does not feel it. */
  readonly begin: (region: BodyRegion, event: PointerEvent) => boolean;
  /** The ray through what touches her, for every picture anew, and null when it is gone. */
  readonly feel: (ray: Ray | null) => void;
}

/** What the stage gives to a headset. */
export interface ImmersiveHost {
  readonly renderer: WebGLRenderer;
  /** While somebody is inside, the camera, the panel and the rays stand in it. */
  readonly scene: Scene;
  /** Why nobody can come in right now, in words for the person. Null when they can. */
  readonly refusal: () => string | null;
  /** Her soles in the room, and the way she looks: 0 is +z. */
  readonly standing: () => { readonly at: Vector3; readonly yaw: number };
  readonly room: () => Room | null;
  /** Something that `draw` shows has a floor, such as her room. Otherwise one is laid out. */
  readonly floored: () => boolean;
  /** Moves her on, once for each picture of the headset and not for each eye. With 0 seconds while she is paused. */
  readonly advance: (elapsed: number, eye: Vector3) => void;
  /** Draws everything for both eyes, right into what the renderer draws on. */
  readonly draw: (camera: PerspectiveCamera) => void;
  /** The same one for as long as the same figure is there. Null while her handles are hidden; then a controller touches her instead. */
  readonly grabbing: () => Grabbing | null;
  readonly touchable: Touchable;
  /** What a hand can take in the room. Null while nobody can, such as without a room. */
  readonly things: () => RoomThings | null;
  /** Asked right before every entry, for the whole visit. */
  readonly detail: () => HeadsetDetail;
  /**
   * A picture took so long, in seconds, in a headset that shows `rate` of them a second, if it says so. Gives back the
   * foveation from now on. Not called while she rests.
   */
  readonly paced: (elapsed: number, rate?: number) => number;
  /** She rests, because the person paused her from the panel or does not see the room, or goes on. It always ends before they leave. */
  readonly pause: (on: boolean) => void;
  /** True when the headset takes the canvas over, and false once the canvas belongs to the flat page again. */
  readonly presenting: (on: boolean) => void;
  /** She could not be drawn. The person is already out again. */
  readonly failed: (error: unknown) => void;
}
