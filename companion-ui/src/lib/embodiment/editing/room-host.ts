import type { Object3D, PerspectiveCamera, Ray } from 'three';
import type { Figure } from '../framing.js';
import type { RoomView } from '../world/furniture.js';
import type { Standing } from '../world/place.js';
import type { Room } from '../world/room.js';

/** A point of the page, in CSS pixels. */
export type Point = Pick<PointerEvent, 'clientX' | 'clientY'>;

/** The room that is edited, and who is in it. */
export interface RoomSubject {
  readonly room: Room;
  readonly view: RoomView;
  /** Null while nobody is there who takes up room. */
  readonly inside: { readonly figure: Figure; readonly standing: Standing; readonly seat: string | null } | null;
}

/** What a person should know about a room that was just shown. */
export type RoomReport =
  /** Something new was where she was, so she stands here now. */
  | { readonly kind: 'movedAside'; readonly to: Standing }
  /** The same, but nowhere in the room is a place for her. She stays. */
  | { readonly kind: 'noPlace' }
  /** The model of an object could not be read. Its plain shape stands there instead. */
  | { readonly kind: 'plainShape'; readonly id: string; readonly path: string; readonly error: unknown };

/** What the stage does for whoever edits its room. */
export interface RoomEditingHost {
  readonly canvas: HTMLCanvasElement;
  /** Null while there is no room, or while somebody else says what is drawn. */
  readonly subject: () => RoomSubject | null;
  /** True while the person is in the room with a headset. Then only `take` moves something, and no finger or key of the page. */
  readonly around?: () => boolean;
  readonly camera: () => PerspectiveCamera;
  readonly cast: (point: Point) => Ray;
  /** Something looks different now. */
  readonly changed: () => void;
  /** While something is dragged the camera has to keep still. */
  readonly holding: (on: boolean) => void;
  /** Reads a model that the room names and prepares it for the light. Gives null when nobody has said how to read one. */
  readonly model: (path: string, signal: AbortSignal) => Promise<Object3D | null>;
  /** Puts her there at once. What she holds goes back to where it last stood. */
  readonly stand: (at: Standing) => Promise<void>;
  /** Gives her hands the things of the room if they have none yet, as in a room that was empty before. */
  readonly takeUp: () => Promise<void>;
  readonly report: (report: RoomReport) => void;
}
