import type { HubToClientMessage, SatelliteCapabilities } from "../shared/protocol.js";

export type ParsedPiHubMessage =
  | { kind: "message"; message: HubToClientMessage }
  | { kind: "ignored" }
  | { kind: "invalid" };

const INPUT_CAPABILITIES = new Set(["text", "microphone_pcm", "final_transcript", "vision_upload", "wake_event", "device_location"]);
const OUTPUT_CAPABILITIES = new Set(["text", "subtitle", "streamed_audio", "local_file_audio", "animation", "action", "expression", "gaze", "servo", "artifact", "tool_activity", "emotion"]);
const CONTROL_CAPABILITIES = new Set(["interrupt", "mute", "sleep_wake", "presence", "session_attach", "touch", "approvals", "world_travel", "world_body"]);
const SAFETY_CAPABILITIES = new Set(["action_allowlist", "confirmation_required", "local_only"]);

/** Parse untrusted Hub frames into exact, closed schemas without logging content. */
export function parsePiHubMessage(raw: string): ParsedPiHubMessage {
  let value: unknown;
  try { value = JSON.parse(raw) as unknown; }
  catch { return { kind: "invalid" }; }
  const record = asRecord(value);
  if (!record || typeof record.type !== "string") return { kind: "invalid" };

  if (validatesConsumedMessage(record)) {
    return { kind: "message", message: record as unknown as HubToClientMessage };
  }
  return validatesIgnoredMessage(record) ? { kind: "ignored" } : { kind: "invalid" };
}

function validatesConsumedMessage(message: Record<string, unknown>): boolean {
  switch (message.type) {
    case "session.ready":
      return exact(message, ["type", "sessionId", "channelId", "deviceId", "deviceName", "satelliteId", "audioFormat", "capabilities"], ["identity"])
        && strings(message, ["sessionId", "channelId", "deviceId", "deviceName", "satelliteId", "audioFormat"])
        && capabilities(message.capabilities) && runtimeIdentity(message.identity);
    case "hello.ack":
      return exact(message, ["type", "sessionId", "channelId", "deviceId", "deviceName", "satelliteId", "satelliteName", "capabilities"], ["identity"])
        && strings(message, ["sessionId", "channelId", "deviceId", "deviceName", "satelliteId", "satelliteName"])
        && capabilities(message.capabilities) && runtimeIdentity(message.identity);
    case "status":
    case "text":
      return exact(message, ["type", "data"]) && typeof message.data === "string";
    case "audio":
      return exact(message, ["type", "data"]) && typeof message.data === "string" && canonicalBase64(message.data);
    case "message": {
      const data = asRecord(message.data);
      return exact(message, ["type", "data"]) && data !== null
        && exact(data, ["role", "content"], ["live", "final"])
        && (data.role === "user" || data.role === "assistant") && typeof data.content === "string"
        && optionalBoolean(data.live) && optionalBoolean(data.final);
    }
    case "action":
      return exact(message, ["type", "data"])
        && (message.data === "interrupt" || message.data === "pause-audio" || message.data === "play-audio");
    case "error-event": {
      const data = asRecord(message.data);
      return exact(message, ["type", "data"]) && data !== null
        && exact(data, ["message"], ["scope"]) && typeof data.message === "string"
        && (data.scope === undefined || data.scope === "speech");
    }
    case "relay.stt.result":
      return exact(message, ["type", "requestId", "text", "provider"], ["latencyMs"])
        && strings(message, ["requestId", "text", "provider"])
        && (message.latencyMs === undefined || finiteNumber(message.latencyMs));
    case "relay.tts.chunk":
      return exact(message, ["type", "requestId", "audio"])
        && strings(message, ["requestId", "audio"]) && canonicalBase64(message.audio as string);
    case "relay.tts.done":
      return exact(message, ["type", "requestId", "mimeType"]) && strings(message, ["requestId", "mimeType"]);
    case "relay.error":
      return exact(message, ["type", "requestId", "operation", "message"])
        && strings(message, ["requestId", "message"])
        && (message.operation === "stt" || message.operation === "tts");
    case "assistant.interrupted":
      return exact(message, ["type", "sessionId"]) && typeof message.sessionId === "string";
    case "pong":
      return exact(message, ["type", "sentAt"]) && finiteNumber(message.sentAt);
    default:
      return false;
  }
}

function validatesIgnoredMessage(message: Record<string, unknown>): boolean {
  switch (message.type) {
    case "device.location.status":
      return validateLocationStatus(message);
    case "world.travel.result":
      return validateWorldTravelResult(message);
    case "world.body.result":
      return validateWorldBodyResult(message);
    case "approval.requested": {
      const data = asRecord(message.data);
      return exact(message, ["type", "data"]) && data !== null
        && exact(data, ["id", "title", "requestedAt", "redactedContext", "status"], ["expiresAt"])
        && strings(data, ["id", "title", "requestedAt", "redactedContext"])
        && data.status === "pending" && optionalString(data.expiresAt);
    }
    case "approval.resolved": {
      const data = asRecord(message.data);
      return exact(message, ["type", "data"]) && data !== null
        && exact(data, ["id", "status", "resolvedAt"])
        && strings(data, ["id", "resolvedAt"])
        && ["approved", "denied", "expired", "blocked"].includes(String(data.status));
    }
    case "artifact.created": {
      const data = asRecord(message.data);
      return exact(message, ["type", "data"]) && data !== null
        && exact(data, ["id", "label", "mediaType", "provenance", "createdAt", "previewable"])
        && strings(data, ["id", "label", "mediaType", "provenance", "createdAt"])
        && typeof data.previewable === "boolean";
    }
    case "artifact.preview.result":
      return exact(message, ["type", "requestId", "artifactId", "mediaType", "data"])
        && strings(message, ["requestId", "artifactId", "mediaType", "data"]);
    case "artifact.preview.error":
      return exact(message, ["type", "requestId", "artifactId", "message"])
        && strings(message, ["requestId", "artifactId", "message"]);
    case "tool.activity": {
      const data = asRecord(message.data);
      return exact(message, ["type", "data"]) && data !== null
        && exact(data, ["id", "tool", "phase", "timestamp"], ["detail"])
        && strings(data, ["id", "tool", "timestamp"]) && optionalString(data.detail)
        && ["started", "progress", "completed", "failed"].includes(String(data.phase));
    }
    case "emotion.snapshot":
      return validateEmotionSnapshot(message);
    default:
      return false;
  }
}

function validateEmotionSnapshot(message: Record<string, unknown>): boolean {
  const data = asRecord(message.data);
  if (!exact(message, ["type", "data"]) || !data
    || !exact(data, ["trigger", "vad", "mood", "discrete", "confidence", "timestamp"], ["acacAxes"])
    || (data.trigger !== "post_turn" && data.trigger !== "vad_shift")
    || !signedVector(data.vad) || !signedVector(data.mood)
    || !Array.isArray(data.discrete) || data.discrete.length > 32
    || !data.discrete.every(entry => {
      const score = asRecord(entry);
      return score !== null && exact(score, ["label", "score"])
        && typeof score.label === "string" && score.label.length > 0 && score.label.length <= 64
        && unitInterval(score.score);
    })
    || !unitInterval(data.confidence) || typeof data.timestamp !== "string") return false;
  if (data.acacAxes === undefined) return true;
  if (!Array.isArray(data.acacAxes) || data.acacAxes.length > 4) return false;
  const axes = new Set<string>();
  return data.acacAxes.every(entry => {
    const score = asRecord(entry);
    if (!score || !exact(score, ["axis", "score"]) || !unitInterval(score.score)
      || !["agency", "connection", "authenticity", "curiosity"].includes(String(score.axis))
      || axes.has(String(score.axis))) return false;
    axes.add(String(score.axis));
    return true;
  });
}

function signedVector(value: unknown): boolean {
  const vector = asRecord(value);
  return vector !== null && exact(vector, ["valence", "arousal", "dominance"])
    && signedUnit(vector.valence) && signedUnit(vector.arousal) && signedUnit(vector.dominance);
}

function signedUnit(value: unknown): boolean {
  return finiteNumber(value) && value >= -1 && value <= 1;
}

function unitInterval(value: unknown): boolean {
  return finiteNumber(value) && value >= 0 && value <= 1;
}

function validateLocationStatus(message: Record<string, unknown>): boolean {
  if (message.status === "rejected") {
    return exact(message, ["type", "status", "reason"])
      && ["unsupported_transport", "capability_unavailable", "configuration_unavailable", "invalid_sample", "transition_delivery_failed"].includes(String(message.reason));
  }
  return exact(message, ["type", "status"])
    && ["located", "unzoned", "poor_accuracy"].includes(String(message.status));
}

function validateWorldTravelResult(message: Record<string, unknown>): boolean {
  if (message.accepted === true) {
    return exact(message, ["type", "accepted", "world"], ["placeId"])
      && typeof message.world === "string" && optionalString(message.placeId);
  }
  return message.accepted === false && exact(message, ["type", "accepted", "world", "reason"])
    && typeof message.world === "string"
    && ["not_configured", "capability_denied", "unavailable", "invalid_world", "unmapped_world", "refused"].includes(String(message.reason));
}

function validateWorldBodyResult(message: Record<string, unknown>): boolean {
  if (message.accepted === true) {
    return exact(message, ["type", "accepted", "action"]) && typeof message.action === "string";
  }
  return message.accepted === false && exact(message, ["type", "accepted", "action", "reason"])
    && typeof message.action === "string"
    && ["not_configured", "capability_denied", "not_allowlisted"].includes(String(message.reason));
}

function capabilities(value: unknown): value is SatelliteCapabilities {
  const record = asRecord(value);
  return record !== null && exact(record, [], ["input", "output", "control", "safety"])
    && capabilityList(record.input, INPUT_CAPABILITIES)
    && capabilityList(record.output, OUTPUT_CAPABILITIES)
    && capabilityList(record.control, CONTROL_CAPABILITIES)
    && capabilityList(record.safety, SAFETY_CAPABILITIES);
}

function capabilityList(value: unknown, allowed: ReadonlySet<string>): boolean {
  return value === undefined || (Array.isArray(value) && value.every(entry => typeof entry === "string" && allowed.has(entry)));
}

function runtimeIdentity(value: unknown): boolean {
  if (value === undefined) return true;
  const identity = asRecord(value);
  if (!identity || !exact(identity, ["source"], ["companion", "user"])
    || (identity.source !== "framework" && identity.source !== "configured")) return false;
  const companion = identity.companion === undefined ? null : asRecord(identity.companion);
  const user = identity.user === undefined ? null : asRecord(identity.user);
  return (identity.companion === undefined || (companion !== null && exact(companion, [], ["id", "name"])
      && optionalString(companion.id) && optionalString(companion.name)))
    && (identity.user === undefined || (user !== null && exact(user, [], ["id", "name", "canonicalContactId"])
      && optionalString(user.id) && optionalString(user.name) && optionalString(user.canonicalContactId)));
}

function exact(record: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every(key => key in record) && Object.keys(record).every(key => allowed.has(key));
}

function strings(record: Record<string, unknown>, names: readonly string[]): boolean {
  return names.every(name => typeof record[name] === "string");
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function canonicalBase64(value: string): boolean {
  if (value.length === 0) return true;
  if (value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) return false;
  return Buffer.from(value, "base64").toString("base64") === value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
