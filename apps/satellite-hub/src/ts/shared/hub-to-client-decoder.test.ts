import assert from "node:assert/strict";
import test from "node:test";

import { parseHubMessage } from "../device-studio/transport.js";
import { parsePiHubMessage } from "../pi-client/inbound-message.js";

const CAPABILITIES = {
  input: ["text", "microphone_pcm"],
  output: ["text", "streamed_audio"],
  control: ["interrupt", "mute"],
  safety: ["local_only"],
} as const;

const VALID_HUB_MESSAGES: readonly Record<string, unknown>[] = [
  { type: "session.ready", sessionId: "s", channelId: "c", deviceId: "d", deviceName: "D", satelliteId: "sat", audioFormat: "pcm16", capabilities: CAPABILITIES },
  { type: "hello.ack", sessionId: "s", channelId: "c", deviceId: "d", deviceName: "D", satelliteId: "sat", satelliteName: "Sat", capabilities: CAPABILITIES, identity: { source: "framework", companion: { id: "companion" } } },
  { type: "status", data: "call_initialized" },
  { type: "text", data: "audio-init" },
  { type: "audio", data: "AQI=" },
  { type: "message", data: { role: "assistant", content: "hello", live: true, final: false } },
  { type: "action", data: "interrupt" },
  { type: "error-event", data: { message: "upstream failure", scope: "speech" } },
  { type: "relay.stt.result", requestId: "stt", text: "hello", provider: "provider", latencyMs: 1 },
  { type: "relay.tts.chunk", requestId: "tts", audio: "AQI=" },
  { type: "relay.tts.done", requestId: "tts", mimeType: "audio/mpeg" },
  { type: "relay.error", requestId: "relay", operation: "tts", message: "failed" },
  { type: "pong", sentAt: 1 },
  { type: "assistant.interrupted", sessionId: "s" },
  { type: "approval.requested", data: { id: "a", title: "Approve", requestedAt: "2026-10-23T00:00:00.000Z", expiresAt: "2026-10-24T00:00:00.000Z", redactedContext: "summary", status: "pending" } },
  { type: "approval.resolved", data: { id: "a", status: "approved", resolvedAt: "2026-10-23T00:00:00.000Z" } },
  { type: "artifact.created", data: { id: "artifact", label: "Artifact", mediaType: "text/plain", provenance: "tool", createdAt: "2026-10-23T00:00:00.000Z", previewable: true } },
  { type: "artifact.preview.result", requestId: "preview", artifactId: "artifact", mediaType: "text/plain", data: "preview" },
  { type: "artifact.preview.error", requestId: "preview", artifactId: "artifact", message: "unavailable" },
  { type: "tool.activity", data: { id: "tool", tool: "search", phase: "completed", detail: "done", timestamp: "2026-10-23T00:00:00.000Z" } },
  { type: "emotion.snapshot", data: { trigger: "post_turn", vad: { valence: 0, arousal: 0, dominance: 0 }, mood: { valence: 0, arousal: 0, dominance: 0 }, discrete: [{ label: "calm", score: 0.5 }], confidence: 0.5, acacAxes: [{ axis: "agency", score: 0.5 }], timestamp: "2026-10-23T00:00:00.000Z" } },
  { type: "device.location.status", status: "located" },
  { type: "device.location.status", status: "rejected", reason: "invalid_sample" },
  { type: "world.travel.result", accepted: true, world: "atrium", placeId: "place" },
  { type: "world.travel.result", accepted: false, world: "atrium", reason: "refused" },
  { type: "world.body.result", accepted: true, action: "stop" },
  { type: "world.body.result", accepted: false, action: "dance", reason: "not_allowlisted" },
];

test("Pi and Device Studio accept the same complete closed-schema Hub message contract", () => {
  for (const message of VALID_HUB_MESSAGES) {
    const raw = JSON.stringify(message);
    assert.notEqual(parsePiHubMessage(raw).kind, "invalid", `Pi rejected ${String(message.type)}`);
    assert.equal(parseHubMessage(raw).ok, true, `Device Studio rejected ${String(message.type)}`);
  }
});

test("Pi and Device Studio reject an identical generated hostile Hub message matrix", () => {
  const hostile: unknown[] = ["{", null, [], {}, { type: "unknown.private-extension" }];
  for (const message of VALID_HUB_MESSAGES) {
    hostile.push({ ...structuredClone(message), unexpected: true });
    const missing = structuredClone(message);
    const required = Object.keys(missing).find((key) => key !== "type");
    assert.ok(required);
    delete missing[required];
    hostile.push(missing);
  }
  hostile.push(
    { ...VALID_HUB_MESSAGES[0], capabilities: { input: ["unreviewed_capability"] } },
    { ...VALID_HUB_MESSAGES[0], identity: { source: "caller-authored", user: { id: "forged" } } },
    { type: "audio", data: "not canonical base64" },
    { type: "audio", data: "AB==" },
    { type: "relay.tts.chunk", requestId: "tts", audio: "AQI" },
    { type: "message", data: { role: "assistant", content: "hello", authority: "forged" } },
    { type: "approval.requested", data: { ...(VALID_HUB_MESSAGES[14]?.data as Record<string, unknown>), authority: "forged" } },
    { type: "emotion.snapshot", data: { ...(VALID_HUB_MESSAGES[20]?.data as Record<string, unknown>), discrete: Array.from({ length: 33 }, () => ({ label: "x", score: 0.5 })) } },
    { type: "emotion.snapshot", data: { ...(VALID_HUB_MESSAGES[20]?.data as Record<string, unknown>), discrete: [{ label: "x".repeat(65), score: 0.5 }] } },
    { type: "emotion.snapshot", data: { ...(VALID_HUB_MESSAGES[20]?.data as Record<string, unknown>), acacAxes: [{ axis: "agency", score: 0.5 }, { axis: "agency", score: 0.4 }] } },
    { type: "emotion.snapshot", data: { ...(VALID_HUB_MESSAGES[20]?.data as Record<string, unknown>), timestamp: "not-a-timestamp" } },
    Object.assign(Object.create({ data: "inherited" }) as Record<string, unknown>, { type: "status" }),
    Object.assign(Object.create({ type: "status" }) as Record<string, unknown>, { data: "inherited" }),
    { type: "message", data: Object.assign(Object.create({ content: "inherited" }) as Record<string, unknown>, { role: "assistant" }) },
    JSON.parse('{"type":"status","data":"ok","__proto__":{"polluted":true}}') as unknown,
  );

  for (const value of hostile) {
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    assert.equal(parsePiHubMessage(raw).kind, "invalid");
    assert.equal(parseHubMessage(value).ok, false);
  }
});
