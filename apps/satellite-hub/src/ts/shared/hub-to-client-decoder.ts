import {
  SATELLITE_CONTROL_CAPABILITIES,
  SATELLITE_INPUT_CAPABILITIES,
  SATELLITE_OUTPUT_CAPABILITIES,
  SATELLITE_SAFETY_CAPABILITIES,
  type HubToClientMessage,
  type SatelliteCapabilities,
} from "./protocol.js";
import { asRecord, hasExactKeys } from "./runtime-guards.js";

const INPUT_CAPABILITY_SET = new Set<string>(SATELLITE_INPUT_CAPABILITIES);
const OUTPUT_CAPABILITY_SET = new Set<string>(SATELLITE_OUTPUT_CAPABILITIES);
const CONTROL_CAPABILITY_SET = new Set<string>(SATELLITE_CONTROL_CAPABILITIES);
const SAFETY_CAPABILITY_SET = new Set<string>(SATELLITE_SAFETY_CAPABILITIES);

export type HubToClientDecodeResult =
  | { ok: true; message: HubToClientMessage }
  | { ok: false; error: string };

/** Decode an untrusted Hub frame into the single closed runtime wire contract. */
export function decodeHubToClientMessage(raw: unknown): HubToClientDecodeResult {
  let value = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw) as unknown; }
    catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? `Invalid hub JSON: ${error.message}` : "Invalid hub JSON",
      };
    }
  }
  const message = asRecord(value);
  if (!message) return { ok: false, error: "Hub message must be an object" };
  if (typeof message.type !== "string") return { ok: false, error: "Hub message type is required" };
  if (!Object.hasOwn(HUB_TO_CLIENT_MESSAGE_TYPES, message.type)) {
    return { ok: false, error: `Unsupported hub message type: ${message.type}` };
  }
  if (!validatesHubToClientMessage(message)) {
    if (message.type === "message") {
      const data = asRecord(message.data);
      if (data && typeof data.content !== "string") {
        return { ok: false, error: "message data.content must be a string" };
      }
    }
    return { ok: false, error: "Invalid hub message" };
  }
  return { ok: true, message: message as unknown as HubToClientMessage };
}

const HUB_TO_CLIENT_MESSAGE_TYPES: Readonly<Record<HubToClientMessage["type"], true>> = {
  "session.ready": true,
  "hello.ack": true,
  status: true,
  text: true,
  audio: true,
  message: true,
  action: true,
  "error-event": true,
  "relay.stt.result": true,
  "relay.tts.chunk": true,
  "relay.tts.done": true,
  "relay.error": true,
  "assistant.interrupted": true,
  pong: true,
  "approval.requested": true,
  "approval.resolved": true,
  "artifact.created": true,
  "artifact.preview.result": true,
  "artifact.preview.error": true,
  "tool.activity": true,
  "emotion.snapshot": true,
  "device.location.status": true,
  "world.travel.result": true,
  "world.body.result": true,
};

function validatesHubToClientMessage(message: Record<string, unknown>): boolean {
  switch (message.type) {
    case "session.ready":
      return hasExactKeys(message, ["type", "sessionId", "channelId", "deviceId", "deviceName", "satelliteId", "audioFormat", "capabilities"], ["identity"])
        && hasStringFields(message, ["sessionId", "channelId", "deviceId", "deviceName", "satelliteId", "audioFormat"])
        && validatesCapabilities(message.capabilities) && validatesRuntimeIdentity(message.identity);
    case "hello.ack":
      return hasExactKeys(message, ["type", "sessionId", "channelId", "deviceId", "deviceName", "satelliteId", "satelliteName", "capabilities"], ["identity"])
        && hasStringFields(message, ["sessionId", "channelId", "deviceId", "deviceName", "satelliteId", "satelliteName"])
        && validatesCapabilities(message.capabilities) && validatesRuntimeIdentity(message.identity);
    case "status":
    case "text":
      return hasExactKeys(message, ["type", "data"]) && typeof message.data === "string";
    case "audio":
      return hasExactKeys(message, ["type", "data"])
        && typeof message.data === "string" && isCanonicalBase64(message.data);
    case "message": {
      const data = asRecord(message.data);
      return hasExactKeys(message, ["type", "data"]) && data !== null
        && hasExactKeys(data, ["role", "content"], ["live", "final"])
        && (data.role === "user" || data.role === "assistant") && typeof data.content === "string"
        && isOptionalBoolean(data.live) && isOptionalBoolean(data.final);
    }
    case "action":
      return hasExactKeys(message, ["type", "data"])
        && (message.data === "interrupt" || message.data === "pause-audio" || message.data === "play-audio");
    case "error-event": {
      const data = asRecord(message.data);
      return hasExactKeys(message, ["type", "data"]) && data !== null
        && hasExactKeys(data, ["message"], ["scope"]) && typeof data.message === "string"
        && (data.scope === undefined || data.scope === "speech");
    }
    case "relay.stt.result":
      return hasExactKeys(message, ["type", "requestId", "text", "provider"], ["latencyMs"])
        && hasStringFields(message, ["requestId", "text", "provider"])
        && (message.latencyMs === undefined || isFiniteNumber(message.latencyMs));
    case "relay.tts.chunk":
      return hasExactKeys(message, ["type", "requestId", "audio"])
        && hasStringFields(message, ["requestId", "audio"])
        && isCanonicalBase64(message.audio as string);
    case "relay.tts.done":
      return hasExactKeys(message, ["type", "requestId", "mimeType"])
        && hasStringFields(message, ["requestId", "mimeType"]);
    case "relay.error":
      return hasExactKeys(message, ["type", "requestId", "operation", "message"])
        && hasStringFields(message, ["requestId", "message"])
        && (message.operation === "stt" || message.operation === "tts");
    case "assistant.interrupted":
      return hasExactKeys(message, ["type", "sessionId"]) && typeof message.sessionId === "string";
    case "pong":
      return hasExactKeys(message, ["type", "sentAt"]) && isFiniteNumber(message.sentAt);
    case "device.location.status":
      return validatesLocationStatus(message);
    case "world.travel.result":
      return validatesWorldTravelResult(message);
    case "world.body.result":
      return validatesWorldBodyResult(message);
    case "approval.requested": {
      const data = asRecord(message.data);
      return hasExactKeys(message, ["type", "data"]) && data !== null
        && hasExactKeys(data, ["id", "title", "requestedAt", "redactedContext", "status"], ["expiresAt"])
        && hasStringFields(data, ["id", "title", "requestedAt", "redactedContext"])
        && data.status === "pending" && isOptionalString(data.expiresAt);
    }
    case "approval.resolved": {
      const data = asRecord(message.data);
      return hasExactKeys(message, ["type", "data"]) && data !== null
        && hasExactKeys(data, ["id", "status", "resolvedAt"])
        && hasStringFields(data, ["id", "resolvedAt"])
        && ["approved", "denied", "expired", "blocked"].includes(String(data.status));
    }
    case "artifact.created": {
      const data = asRecord(message.data);
      return hasExactKeys(message, ["type", "data"]) && data !== null
        && hasExactKeys(data, ["id", "label", "mediaType", "provenance", "createdAt", "previewable"])
        && hasStringFields(data, ["id", "label", "mediaType", "provenance", "createdAt"])
        && typeof data.previewable === "boolean";
    }
    case "artifact.preview.result":
      return hasExactKeys(message, ["type", "requestId", "artifactId", "mediaType", "data"])
        && hasStringFields(message, ["requestId", "artifactId", "mediaType", "data"]);
    case "artifact.preview.error":
      return hasExactKeys(message, ["type", "requestId", "artifactId", "message"])
        && hasStringFields(message, ["requestId", "artifactId", "message"]);
    case "tool.activity": {
      const data = asRecord(message.data);
      return hasExactKeys(message, ["type", "data"]) && data !== null
        && hasExactKeys(data, ["id", "tool", "phase", "timestamp"], ["detail"])
        && hasStringFields(data, ["id", "tool", "timestamp"]) && isOptionalString(data.detail)
        && ["started", "progress", "completed", "failed"].includes(String(data.phase));
    }
    case "emotion.snapshot":
      return validatesEmotionSnapshot(message);
    default:
      return false;
  }
}

function validatesEmotionSnapshot(message: Record<string, unknown>): boolean {
  const data = asRecord(message.data);
  if (!hasExactKeys(message, ["type", "data"]) || !data
    || !hasExactKeys(data, ["trigger", "vad", "mood", "discrete", "confidence", "timestamp"], ["acacAxes"])
    || (data.trigger !== "post_turn" && data.trigger !== "vad_shift")
    || !isSignedVector(data.vad) || !isSignedVector(data.mood)
    || !Array.isArray(data.discrete) || data.discrete.length > 32
    || !data.discrete.every(entry => {
      const score = asRecord(entry);
      return score !== null && hasExactKeys(score, ["label", "score"])
        && typeof score.label === "string" && score.label.length > 0 && score.label.length <= 64
        && isUnitInterval(score.score);
    })
    || !isUnitInterval(data.confidence) || !isIsoTimestamp(data.timestamp)) return false;
  if (data.acacAxes === undefined) return true;
  if (!Array.isArray(data.acacAxes) || data.acacAxes.length > 4) return false;
  const axes = new Set<string>();
  return data.acacAxes.every(entry => {
    const score = asRecord(entry);
    if (!score || !hasExactKeys(score, ["axis", "score"]) || !isUnitInterval(score.score)
      || !["agency", "connection", "authenticity", "curiosity"].includes(String(score.axis))
      || axes.has(String(score.axis))) return false;
    axes.add(String(score.axis));
    return true;
  });
}

function isSignedVector(value: unknown): boolean {
  const vector = asRecord(value);
  return vector !== null && hasExactKeys(vector, ["valence", "arousal", "dominance"])
    && isSignedUnit(vector.valence) && isSignedUnit(vector.arousal) && isSignedUnit(vector.dominance);
}

function isSignedUnit(value: unknown): boolean {
  return isFiniteNumber(value) && value >= -1 && value <= 1;
}

function isUnitInterval(value: unknown): boolean {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function isIsoTimestamp(value: unknown): boolean {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value)
    && !Number.isNaN(Date.parse(value));
}

function validatesLocationStatus(message: Record<string, unknown>): boolean {
  if (message.status === "rejected") {
    return hasExactKeys(message, ["type", "status", "reason"])
      && ["unsupported_transport", "capability_unavailable", "configuration_unavailable", "invalid_sample", "transition_delivery_failed"].includes(String(message.reason));
  }
  return hasExactKeys(message, ["type", "status"])
    && ["located", "unzoned", "poor_accuracy"].includes(String(message.status));
}

function validatesWorldTravelResult(message: Record<string, unknown>): boolean {
  if (message.accepted === true) {
    return hasExactKeys(message, ["type", "accepted", "world"], ["placeId"])
      && typeof message.world === "string" && isOptionalString(message.placeId);
  }
  return message.accepted === false && hasExactKeys(message, ["type", "accepted", "world", "reason"])
    && typeof message.world === "string"
    && ["not_configured", "capability_denied", "unavailable", "invalid_world", "unmapped_world", "refused"].includes(String(message.reason));
}

function validatesWorldBodyResult(message: Record<string, unknown>): boolean {
  if (message.accepted === true) {
    return hasExactKeys(message, ["type", "accepted", "action"]) && typeof message.action === "string";
  }
  return message.accepted === false && hasExactKeys(message, ["type", "accepted", "action", "reason"])
    && typeof message.action === "string"
    && ["not_configured", "capability_denied", "not_allowlisted"].includes(String(message.reason));
}

function validatesCapabilities(value: unknown): value is SatelliteCapabilities {
  const record = asRecord(value);
  return record !== null && hasExactKeys(record, [], ["input", "output", "control", "safety"])
    && validatesCapabilityList(record.input, INPUT_CAPABILITY_SET)
    && validatesCapabilityList(record.output, OUTPUT_CAPABILITY_SET)
    && validatesCapabilityList(record.control, CONTROL_CAPABILITY_SET)
    && validatesCapabilityList(record.safety, SAFETY_CAPABILITY_SET);
}

function validatesCapabilityList(value: unknown, allowed: ReadonlySet<string>): boolean {
  return value === undefined
    || (Array.isArray(value) && value.every(entry => typeof entry === "string" && allowed.has(entry)));
}

function validatesRuntimeIdentity(value: unknown): boolean {
  if (value === undefined) return true;
  const identity = asRecord(value);
  if (!identity || !hasExactKeys(identity, ["source"], ["companion", "user"])
    || (identity.source !== "framework" && identity.source !== "configured")) return false;
  const companion = identity.companion === undefined ? null : asRecord(identity.companion);
  const user = identity.user === undefined ? null : asRecord(identity.user);
  return (identity.companion === undefined || (companion !== null && hasExactKeys(companion, [], ["id", "name"])
      && isOptionalString(companion.id) && isOptionalString(companion.name)))
    && (identity.user === undefined || (user !== null && hasExactKeys(user, [], ["id", "name", "canonicalContactId"])
      && isOptionalString(user.id) && isOptionalString(user.name) && isOptionalString(user.canonicalContactId)));
}

function hasStringFields(record: Record<string, unknown>, names: readonly string[]): boolean {
  return names.every(name => typeof record[name] === "string");
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isCanonicalBase64(value: string): boolean {
  if (value.length === 0) return true;
  if (value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    return false;
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  if (value.endsWith("==")) return (alphabet.indexOf(value.at(-3) ?? "") & 15) === 0;
  if (value.endsWith("=")) return (alphabet.indexOf(value.at(-2) ?? "") & 3) === 0;
  return true;
}
