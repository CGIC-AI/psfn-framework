import { decodeHubToClientMessage } from "../shared/hub-to-client-decoder.js";
import type { HubToClientMessage } from "../shared/protocol.js";

export type ParsedPiHubMessage =
  | { kind: "message"; message: HubToClientMessage }
  | { kind: "ignored" }
  | { kind: "invalid" };

const PI_CONSUMED_MESSAGE_TYPES = new Set<HubToClientMessage["type"]>([
  "session.ready",
  "hello.ack",
  "status",
  "text",
  "audio",
  "message",
  "action",
  "error-event",
  "relay.stt.result",
  "relay.tts.chunk",
  "relay.tts.done",
  "relay.error",
  "assistant.interrupted",
  "pong",
]);

/** Classify a frame after the shared Hub wire contract has validated it. */
export function parsePiHubMessage(raw: string): ParsedPiHubMessage {
  const decoded = decodeHubToClientMessage(raw);
  if (!decoded.ok) return { kind: "invalid" };
  return PI_CONSUMED_MESSAGE_TYPES.has(decoded.message.type)
    ? { kind: "message", message: decoded.message }
    : { kind: "ignored" };
}
