import type { Clip } from '../documents/clip.js';
import type { RoomEdit } from '../documents/room-edits.js';
import type { Effector } from '../reach/effectors.js';
import type { PinFrame } from '../reach/posing.js';
import type { SavedPose } from '../reach/saved-pose.js';
import type { Scene, Transform } from '../world/scene.js';

/** What an editor asks of the stage. The stage shows and measures; what is saved and undone belongs to the page. */

/** Ends what it belongs to. A second call does nothing. */
export type Unsubscribe = () => void;
/** What dragging a handle does. */
export type Tool = 'move' | 'turn';

/** A hand, a foot, the hips or the head, as an inspector shows it. */
export interface PartState {
  readonly effector: Effector;
  /** Null while it is free. */
  readonly pin: { readonly frame: PinFrame; /** It keeps its turn as well. */ readonly turned: boolean } | null;
  /** Where it shall be, in the room. Null while nobody asks for a place. */
  readonly target: Transform | null;
  /** Where it is, in the room. */
  readonly actual: Transform;
  /** How far apart the two are, in metres. */
  readonly missing: number;
}

export interface PoseEditing {
  readonly enabled: boolean;
  /** Shows the handles. Off takes back what is still being dragged. */
  enable: (on: boolean) => void;
  readonly selected: Effector | null;
  select: (effector: Effector | null) => void;
  readonly tool: Tool;
  setTool: (tool: Tool) => void;
  /** All six, or none while nobody can be posed. */
  readonly parts: readonly PartState[];
  /** Brings a part to a place given in numbers, in the room or from where she stands. One finished edit. False when it cannot be taken. */
  place: (effector: Effector, at: Transform, frame: PinFrame) => boolean;
  pin: (effector: Effector, pin: PartState['pin']) => boolean;
  /** Moves what is being dragged nearer to the camera or away from it, in metres. */
  depth: (by: number) => void;
  /** Takes back what is being dragged, as Escape does. */
  cancel: () => void;
  /** After every finished edit, with the pose that came of it. Nothing is heard of an edit that was taken back. */
  onEdit: (listener: (pose: SavedPose) => void) => Unsubscribe;
  /** Something that an inspector shows is different: at once what is chosen, and how she moves at most four times a second. */
  onChange: (listener: () => void) => Unsubscribe;
}

export interface ClipPlayer {
  /** Null while no clip is shown. */
  readonly state: { readonly clip: string; readonly tick: number; readonly playing: boolean } | null;
  /** Shows a clip at a step and holds it there. Hair and clothes start from rest. False when a pose is missing or she cannot be posed. */
  seek: (clip: Clip, poses: ReadonlyMap<string, SavedPose>, tick: number) => boolean;
  /** Goes on from where it is shown, to the end or round and round. */
  play: (loop: boolean) => void;
  pause: () => void;
  /** Gives her back to the pose that she held before, or else to her own motion. The stage does this by itself when it is paused. */
  stop: () => void;
  onChange: (listener: () => void) => Unsubscribe;
}

export interface RoomEditing {
  readonly enabled: boolean;
  /** Shows what can be taken, its solid shape and its anchors. Off takes back what is still being dragged. */
  enable: (on: boolean) => void;
  /** An object or an anchor of the room. */
  readonly selected: string | null;
  select: (id: string | null) => void;
  readonly tool: Tool;
  setTool: (tool: Tool) => void;
  /** Steps that dragging keeps to, in metres and radians; 0 is none. `floor` puts what is dragged onto the ground. */
  setSnap: (snap: { readonly step: number; readonly angle: number; readonly floor: boolean }) => void;
  /** Shows the room after an edit, where she stays as she is. */
  show: (scene: Scene) => Promise<void>;
  cancel: () => void;
  /**
   * One finished drag. The page checks it with `editRoom` and answers with the new room, which it then also gives to
   * `show`, or with null, and the object goes back to where it was.
   */
  onEdit: (listener: (edit: RoomEdit) => Scene | null) => Unsubscribe;
  onChange: (listener: () => void) => Unsubscribe;
}

/** A button of the panel that stands beside her in a headset. */
export interface SpatialControl {
  readonly id: string;
  readonly label: string;
  readonly on?: boolean;
  readonly disabled?: boolean;
  readonly press: () => void;
}
/** A rail of that panel, along which a ray draws a knob, such as the time of a motion. */
export interface SpatialRail {
  readonly id: string;
  readonly label: string;
  readonly disabled?: boolean;
  /** Where the knob is, 0 to 1. */
  readonly at: number;
  readonly slide: (to: number) => void;
}

/** A room around the person, with tracked controllers. */
export interface Immersive {
  /** Whether this browser offers it right now. */
  supported: () => Promise<boolean>;
  readonly active: boolean;
  /**
   * They are inside, but the room is not before them: a menu of the headset lies over it, or they took the headset off.
   * She rests meanwhile and whatever was held is given back. A page saves what it has when this begins.
   */
  readonly away: boolean;
  /** Called from a press of a button. Rejects with a reason in words, and then nothing has changed. */
  enter: () => Promise<void>;
  exit: () => Promise<void>;
  recenter: () => void;
  setPanel: (panel: { readonly controls: readonly (SpatialControl | SpatialRail)[]; readonly caption: string }) => void;
  onChange: (listener: () => void) => Unsubscribe;
}

/** Everything an editor needs, loaded when the first one asks for it. */
export interface Editing {
  readonly pose: PoseEditing;
  readonly clips: ClipPlayer;
  readonly room: RoomEditing;
}
