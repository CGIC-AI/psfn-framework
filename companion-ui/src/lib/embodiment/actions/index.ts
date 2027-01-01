/** Asking her for something and hearing once how it ended. Needs neither three.js nor a page. */
export { CLAIMS, LIMITS, parseCommand, ticksFor, VIEWER } from './catalog.js';
export type {
  Abilities, ActionName, ActionResult, Anchor, CancelReason, Claim, Command, FailureReason, GestureHand, Hand, ParsedCommand, Point,
  RefusalReason, SayMode, Target,
} from './catalog.js';
export { ActionScheduler } from './scheduler.js';
export type { ActionSession, SceneState } from './scheduler.js';
export type { Performer, Posture, SoundState } from './performer.js';
export { CueTrack, VOWELS } from './cues.js';
export type { Cue, Vowel } from './cues.js';
export { encodeFrame, parseFrame, PROTOCOL } from './messages.js';
export type { CloseCode, ControllerMessage, ParsedFrame, RuntimeMessage } from './messages.js';
export { ControllerBridge } from './bridge.js';
export type { BridgeOptions, TextChannel } from './bridge.js';
export { StageActions } from './on-stage.js';
export type { AnchorPlace, ActionPage, LineSound } from './on-stage.js';
export { socketChannel } from './socket.js';
export { LocalController, SHORTCUTS } from './local.js';
export type { Greeting, Shortcut } from './local.js';
