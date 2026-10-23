import assert from "node:assert/strict";
import test from "node:test";

import { parsePiHubMessage } from "./inbound-message.js";

test("Pi Hub parser accepts the closed schemas consumed by realtime and relay clients", () => {
  for (const message of [
    { type: "status", data: "call_initialized" },
    { type: "message", data: { role: "assistant", content: "hello", live: true } },
    { type: "relay.stt.result", requestId: "stt-1", text: "hello", provider: "test", latencyMs: 12 },
    { type: "relay.tts.chunk", requestId: "tts-1", audio: "AQI=" },
    { type: "relay.tts.done", requestId: "tts-1", mimeType: "audio/mpeg" },
  ]) {
    const parsed = parsePiHubMessage(JSON.stringify(message));
    assert.equal(parsed.kind, "message");
  }
});

test("Pi Hub parser rejects malformed JSON, shapes, types, and type-specific fields", () => {
  for (const raw of [
    "{",
    "null",
    "[]",
    JSON.stringify({}),
    JSON.stringify({ type: "unknown.provider.command", data: {} }),
    JSON.stringify({ type: "status", data: { nested: true } }),
    JSON.stringify({ type: "message", data: { role: "system", content: "forged" } }),
    JSON.stringify({ type: "relay.stt.result", requestId: [], text: "x", provider: "test" }),
    JSON.stringify({ type: "relay.tts.chunk", requestId: "tts-1", audio: {} }),
    JSON.stringify({ type: "relay.error", requestId: "x", operation: "delete", message: "x" }),
    JSON.stringify({ type: "status", data: "ok", unexpected: true }),
    JSON.stringify({ type: "message", data: { role: "assistant", content: "x", authority: "forged" } }),
    JSON.stringify({ type: "approval.requested", data: {} }),
  ]) {
    assert.deepEqual(parsePiHubMessage(raw), { kind: "invalid" });
  }
});

test("Pi Hub parser recognizes unrelated protocol messages without dispatching them", () => {
  assert.deepEqual(
    parsePiHubMessage(JSON.stringify({
      type: "approval.requested",
      data: {
        id: "approval-1",
        title: "Confirm",
        requestedAt: "2026-10-23T00:00:00.000Z",
        redactedContext: "safe summary",
        status: "pending",
      },
    })),
    { kind: "ignored" },
  );
});
