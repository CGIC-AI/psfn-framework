/** Asking her for something and hearing once how it ended. Needs neither three.js nor a page. */
export { CLAIMS, LIMITS, parseCommand, ticksFor, VIEWER } from './catalog.js';
export type {
  Abilities, ActionName, ActionResult, Anchor, CancelReason, Claim, Command, FailureReason, GestureHand, Hand, ParsedCommand, Point,
  RefusalReason, SayMode, Target,
} from './catalog.js';
export { ActionScheduler } from './scheduler.js';
export type { ActionSession, SceneState, Timeouts } from './scheduler.js';
export type { Destination, Doing, HeldObjects, Performer, Posture, SoundState } from './performer.js';
export { CueTrack, VOWELS } from './cues.js';
export type { Cue, Vowel } from './cues.js';
export { encodeFrame, parseFrame, PROTOCOL } from './messages.js';
export type { CloseCode, ControllerMessage, ControllerRequest, Framed, ParsedFrame, RuntimeMessage, SpeechChunk } from './messages.js';
export { parseRuntimeFrame } from './from-runtime.js';
export { ControllerBridge } from './bridge.js';
export type { BridgeOptions, TextChannel } from './bridge.js';
export { StageActions } from './on-stage.js';
export type { AnchorPlace, ActionPage, LineSound } from './on-stage.js';
export { checkAddress } from './policy.js';
export type { AddressRefusal, Permissions, Touch } from './policy.js';
export { ControllerLink, socketChannel } from './socket.js';
export type { ControllerChoice, ControllerLinkOptions } from './socket.js';
export * from '../speech/index.js';
export { LocalController, SHORTCUTS } from './local.js';
export type { Errand, Greeting, LinePlayer, Shortcut } from './local.js';
