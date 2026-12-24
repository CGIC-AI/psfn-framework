import assert from "node:assert/strict";
import { createHash, createPrivateKey } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";

import type { StreamingTtsAdapter } from "./elevenlabs-stream.js";
import type { FrameworkAgentAdapter } from "./framework-agent.js";
import { RealtimeHubServer } from "./server.js";
import type { HubConfig } from "../shared/env.js";
import type { HubToClientMessage } from "../shared/protocol.js";
import { createHubDeviceAssertionIssuer } from "./device-assertion.js";
import type { PsfnChannelContext } from "./embodied-session.js";
import {
  createHubDeviceRegistryAuthority,
  type HubDeviceIdentity,
  type HubDeviceRegistry,
  type HubDeviceRegistryAuthority,
} from "./device-registry.js";

const credential = "office-satellite-secret";
const DEVICE_ASSERTION_ISSUER = createHubDeviceAssertionIssuer({
  issuer: "psfn-satellite-hub",
  kid: "hub-test",
  audience: "https://fleet.example.test",
  privateKeyPem: createPrivateKey({
    key: Buffer.from("MC4CAQAwBQYDK2VwBCIEIBxi3MoZ6dMittBNv2g0RvbmOi9PJuzu5IVCwAL2tIbN", "base64"),
    format: "der",
    type: "pkcs8",
  }).export({ format: "pem", type: "pkcs8" }).toString(),
  ttlSeconds: 30,
});

test("default hub refuses anonymous HTTP and raw WebSocket Voxta bypasses", async () => {
  const runtime = config();
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "hub-anonymous-"));
  runtime.artifactsRoot = path.join(temporary, "artifacts");
  runtime.deviceRegistry = null;
  runtime.voxta.enabled = true;
  const server = new RealtimeHubServer(runtime, { agent: agent() });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    for (const [route, method] of [
      ["/hub/negotiate", "POST"],
      ["/api/configurations/chosen/services/SpeechToText", "PUT"],
      ["/api/voxta/audio/chosen.wav", "GET"],
      ["/api/vision/requests/chosen/send?sessionId=chosen", "POST"],
    ] as const) {
      const response: Response = await fetch(`http://127.0.0.1:${address.port}${route}`, { method });
      assert.equal(response.status, 401, route);
    }
    for (const route of ["/", "/hub", "/hub?id=chosen", "/ws/audio/input/stream?sessionId=chosen"]) {
      assert.equal(await upgradeStatus(`ws://127.0.0.1:${address.port}${route}`), 401, route);
    }
    assert.equal(fs.existsSync(runtime.artifactsRoot), false);
  } finally {
    await server.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("developer mode and exposed runtime startup fail closed on ambiguous authority", () => {
  for (const bindHost of ["0.0.0.0", "::", "localhost", "192.0.2.7"]) {
    assert.throws(() => new RealtimeHubServer({
      ...config(), bindHost, access: { developerMode: true, allowedOrigins: [] },
    }, { agent: agent() }), /literal loopback/);
  }
  assert.throws(() => new RealtimeHubServer({
    ...config(), bindHost: "0.0.0.0", deviceRegistry: null,
  }, { agent: agent() }), /Non-loopback Hub requires/);
  assert.throws(() => new RealtimeHubServer({
    ...config(), access: { developerMode: false, allowedOrigins: ["*"] },
  }, { agent: agent() }), /exact http\(s\) origins/);
  for (const voxtaToken of ["weak", "b".repeat(64), credential.padEnd(64, "x")]) {
    const runtime = config();
    runtime.access = { developerMode: false, allowedOrigins: [], voxtaToken };
    if (voxtaToken === "b".repeat(64)) runtime.psfn.apiKey = voxtaToken;
    if (voxtaToken.startsWith(credential)) {
      runtime.deviceRegistry = createHubDeviceRegistryAuthority(() => registry({
        credentialSha256: createHash("sha256").update(voxtaToken).digest("hex"),
      }));
    }
    assert.throws(() => new RealtimeHubServer(runtime, { agent: agent() }), /VOXTA_AUTH_TOKEN/);
  }
  const undersizedSessionIds = config();
  undersizedSessionIds.limits = { maxSessionIdBytes: 44 };
  assert.throws(
    () => new RealtimeHubServer(undersizedSessionIds, { agent: agent() }),
    /generated realtime session identifier/,
  );
});

test("HTTP and WebSocket Origin allowlists enforce the same authenticated boundary", async () => {
  const runtime = config();
  runtime.voxta.enabled = true;
  runtime.access = { developerMode: false, allowedOrigins: ["https://client.example.test"], voxtaToken: "Origin_8bQ6ZcP4fV9mR2tY7aS3dG5hJ0kL1nW_uEoXiCvBN" };
  const server = new RealtimeHubServer(runtime, { agent: agent() });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${runtime.access.voxtaToken}` };
  try {
    const denied = await fetch(`${base}/hub/negotiate`, { method: "POST", headers: { ...headers, Origin: "https://attacker.example.test" } });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
    const allowed = await fetch(`${base}/hub/negotiate`, { method: "POST", headers: { ...headers, Origin: "https://client.example.test" } });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get("access-control-allow-origin"), "https://client.example.test");
    const { connectionToken } = await allowed.json() as { connectionToken: string };
    assert.equal(await upgradeStatus(`ws://127.0.0.1:${address.port}/hub?id=${connectionToken}`, { Authorization: `Bearer ${credential}` }), 401);
    assert.equal(await upgradeStatus(`ws://127.0.0.1:${address.port}/hub`, { ...headers, Origin: "https://attacker.example.test" }), 403);
    assert.equal(await upgradeStatus(`ws://127.0.0.1:${address.port}/`, { Origin: "https://attacker.example.test" }), 403);
    assert.equal(await upgradeStatus(`ws://127.0.0.1:${address.port}/hub?id=${connectionToken}`, { ...headers, Origin: "https://client.example.test" }), 101);
    assert.equal((await fetch(`${base}/hub/negotiate?access_token=forbidden`, { method: "POST", headers })).status, 401);
    const preflight = await fetch(`${base}/hub/negotiate`, { method: "OPTIONS", headers: { Origin: "https://client.example.test" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://client.example.test");
  } finally {
    await server.close();
  }
});

test("authenticated Voxta sessions isolate histories and auxiliary routes between enrolled principals", async () => {
  const runtime = config();
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "hub-isolation-"));
  runtime.artifactsRoot = temporary;
  runtime.voxta.enabled = true;
  runtime.voxta.sttStreamEnabled = true;
  const secondCredential = "second-device-secret";
  const firstDevice = registry().devices[0]!;
  runtime.deviceRegistry = createHubDeviceRegistryAuthority(() => ({
    schemaVersion: 1,
    devices: [firstDevice, { ...firstDevice, deviceId: "second", satelliteId: "second", endpointId: "second",
      credentialSha256: createHash("sha256").update(secondCredential).digest("hex") }],
  }));
  const captureAgent = new BlockingAgent();
  const server = new RealtimeHubServer(runtime, { agent: captureAgent, voxtaTts: {
    async synthesizeWav() { return Buffer.from("RIFF invented audio fixture"); },
  } });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const first = await connectVoxta(address.port, credential);
  const second = await connectVoxta(address.port, secondCredential);
  try {
    assert.notEqual(first.sessionId, second.sessionId);
    first.send("send-first", { $type: "send", sessionId: first.sessionId, text: "first private history" });
    await waitFor(() => first.frames.some(frame => frame.$type === "replyEnd"));
    second.send("steal-session", { $type: "send", sessionId: first.sessionId, text: "steal history" });
    await waitFor(() => second.frames.some(frame => frame.invocationId === "steal-session"));
    assert.match(String(second.frames.find(frame => frame.invocationId === "steal-session")?.error), /does not belong/);
    second.send("send-second", { $type: "send", sessionId: second.sessionId, text: "second private history" });
    await waitFor(() => second.frames.some(frame => frame.$type === "replyEnd"));
    assert.equal(captureAgent.calls.length, 2);
    assert.deepEqual(captureAgent.calls[1]?.history?.map(message => message.content), ["second private history"]);
    assert.equal(captureAgent.calls[0]?.channel?.deviceAuthority?.deviceId, "office-device");
    const audioUrl = String(first.frames.find(frame => frame.$type === "replyChunk")?.audioUrl);
    assert.equal((await fetch(audioUrl)).status, 401);
    assert.equal((await fetch(audioUrl, { headers: { Authorization: `Bearer ${secondCredential}` } })).status, 404);
    assert.equal((await fetch(audioUrl, { headers: { Authorization: `Bearer ${credential}` } })).status, 200);
    const headers = { Authorization: `Bearer ${secondCredential}`, "Content-Type": "application/json" };
    assert.equal((await fetch(`${base}/api/configurations/${first.configurationId}/services/TextToSpeech`, {
      method: "PUT", headers, body: JSON.stringify({ enabled: false }),
    })).status, 404);
    assert.equal((await fetch(`${base}/api/vision/requests/chosen/send?sessionId=${first.sessionId}`, {
      method: "POST", headers,
    })).status, 404);
    assert.equal(await upgradeStatus(`ws://127.0.0.1:${address.port}/ws/audio/input/stream?sessionId=${first.sessionId}`, headers), 403);
    firstDevice.enrollmentStatus = "revoked";
    first.send("revoked", { $type: "send", text: "must not enter history" });
    await waitFor(() => first.socket.readyState === WebSocket.CLOSED);
    assert.equal(captureAgent.calls.length, 2);
  } finally {
    first.socket.terminate();
    second.socket.terminate();
    await server.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("realtime thread labels cannot collide across enrolled device principals", async () => {
  const runtime = config();
  const secondCredential = "second-realtime-secret";
  const firstDevice = registry().devices[0]!;
  // The old device-id:hash concatenation let a crafted second device ID
  // collide with another principal's selected thread.
  const secondDeviceId = `${firstDevice.deviceId}:${createHash("sha256").update("chosen").digest("hex").slice(0, 20)}`;
  runtime.deviceRegistry = createHubDeviceRegistryAuthority(() => ({ schemaVersion: 1, devices: [
    firstDevice, { ...firstDevice, deviceId: secondDeviceId, satelliteId: "second", endpointId: "second",
      credentialSha256: createHash("sha256").update(secondCredential).digest("hex") },
  ] }));
  const captureAgent = new BlockingAgent();
  const server = new RealtimeHubServer(runtime, { agent: captureAgent });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const sockets: WebSocket[] = [];
  const histories: HubToClientMessage[][] = [];
  try {
    for (const [deviceId, token, sessionId] of [
      [firstDevice.deviceId, credential, "chosen"], [secondDeviceId, secondCredential, undefined],
    ] as const) {
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
      sockets.push(socket);
      const messages: HubToClientMessage[] = [];
      histories.push(messages);
      socket.on("message", raw => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));
      await new Promise<void>(resolve => socket.once("open", resolve));
      socket.send(JSON.stringify({ type: "hello", deviceId, credential: token, sessionId }));
      await waitFor(() => messages.some(message => message.type === "hello.ack"));
      socket.send(JSON.stringify({ type: "user.text", text: deviceId }));
      await waitFor(() => messages.some(message => message.type === "message" && message.data.role === "assistant" && message.data.final));
    }
    const firstAck = histories[0]?.find(message => message.type === "hello.ack");
    const secondAck = histories[1]?.find(message => message.type === "hello.ack");
    assert.ok(firstAck?.type === "hello.ack" && secondAck?.type === "hello.ack");
    assert.notEqual(firstAck.sessionId, secondAck.sessionId);
    assert.deepEqual(captureAgent.calls[1]?.history?.map(message => message.content), [secondDeviceId]);
  } finally {
    for (const socket of sockets) socket.terminate();
    await server.close();
  }
});

test("authenticated realtime rejects an oversized requested session label before allocating history", async () => {
  const captureAgent = new BlockingAgent();
  const runtime = config();
  runtime.limits = { maxSessionIdBytes: 64 };
  const server = new RealtimeHubServer(runtime, { agent: captureAgent });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const rejectedSockets: WebSocket[] = [];
  let recovered: WebSocket | undefined;
  try {
    for (const sessionId of ["x".repeat(65), "invalid\u0000label", 42] as unknown[]) {
      const rejected: WebSocket = new WebSocket(`ws://127.0.0.1:${address.port}`);
      rejectedSockets.push(rejected);
      await once(rejected, "open");
      rejected.send(JSON.stringify({ type: "hello", deviceId: "office-device", credential, sessionId }));
      assert.equal((await once(rejected, "close"))[0], 1008);
    }
    assert.equal(captureAgent.calls.length, 0);

    recovered = new WebSocket(`ws://127.0.0.1:${address.port}`);
    const messages: HubToClientMessage[] = [];
    recovered.on("message", raw => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));
    await once(recovered, "open");
    recovered.send(JSON.stringify({
      type: "hello",
      deviceId: "office-device",
      credential,
      sessionId: "valid-label",
    }));
    await waitFor(() => messages.some(message => message.type === "hello.ack"));
  } finally {
    for (const socket of rejectedSockets) socket.terminate();
    recovered?.terminate();
    await server.close();
  }
});

test("failed authenticated replies cannot retain histories or principal mappings past the global byte cap", async () => {
  const captureAgent = new FailingAgent();
  const runtime = config();
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "hub-session-bytes-"));
  runtime.artifactsRoot = temporary;
  runtime.limits = {
    maxSessionIdBytes: 64,
    maxSessionHistoryMessageBytes: 128,
    maxSessionHistoryBytes: 128,
    maxSessionHistoryTotalBytes: 220,
  };
  const server = new RealtimeHubServer(runtime, { agent: captureAgent });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const sockets: WebSocket[] = [];
  const connect = async (label: string): Promise<{ socket: WebSocket; messages: HubToClientMessage[]; sessionId: string }> => {
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
    sockets.push(socket);
    const messages: HubToClientMessage[] = [];
    socket.on("message", raw => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "hello", deviceId: "office-device", credential, sessionId: label }));
    await waitFor(() => messages.some(message => message.type === "hello.ack"));
    const ack = messages.find(message => message.type === "hello.ack");
    assert.ok(ack?.type === "hello.ack");
    return { socket, messages, sessionId: ack.sessionId };
  };
  const sendTurn = async (client: { socket: WebSocket; messages: HubToClientMessage[] }, text: string): Promise<void> => {
    const errorsBefore = client.messages.filter(message => message.type === "error-event").length;
    client.socket.send(JSON.stringify({ type: "user.text", text }));
    await waitFor(() => client.messages.filter(message => message.type === "error-event").length > errorsBefore);
  };
  try {
    const first = await connect("first");
    await sendTurn(first, "a".repeat(80));
    const firstClosed = once(first.socket, "close");
    first.socket.close();
    await firstClosed;

    const second = await connect("second");
    await sendTurn(second, "b".repeat(80));
    const secondClosed = once(second.socket, "close");
    second.socket.close();
    await secondClosed;

    const recovered = await connect("first");
    assert.notEqual(recovered.sessionId, first.sessionId);
    await sendTurn(recovered, "probe");
    assert.deepEqual(captureAgent.calls.at(-1)?.history?.map(message => message.content), ["probe"]);
  } finally {
    for (const socket of sockets) socket.terminate();
    await server.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

async function connectVoxta(port: number, token: string): Promise<{
  socket: WebSocket; frames: Record<string, unknown>[]; sessionId: string; configurationId: string;
  send: (id: string, payload: Record<string, unknown>) => void;
}> {
  const response = await fetch(`http://127.0.0.1:${port}/hub/negotiate`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  const { connectionToken } = await response.json() as { connectionToken: string };
  const socket = new WebSocket(`ws://127.0.0.1:${port}/hub?id=${connectionToken}`, { headers: { Authorization: `Bearer ${token}` } });
  const frames: Record<string, unknown>[] = [];
  socket.on("message", raw => {
    for (const frame of raw.toString().split("\x1e").filter(Boolean)) {
      const parsed = JSON.parse(frame) as Record<string, unknown>;
      const args = parsed.arguments as Record<string, unknown>[] | undefined;
      frames.push(args?.[0] ?? parsed);
    }
  });
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const send = (id: string, payload: Record<string, unknown>): void => {
    socket.send(`${JSON.stringify({ type: 1, target: "SendMessage", invocationId: id, arguments: [payload] })}\x1e`);
  };
  socket.send(`${JSON.stringify({ protocol: "json", version: 1 })}\x1e`);
  send("auth", { $type: "authenticate" });
  send("start", { $type: "startChat" });
  await waitFor(() => frames.some(frame => frame.$type === "chatStarted"));
  const configurations = frames.find(frame => frame.$type === "configuration")?.configurations as { id: string }[];
  return { socket, frames, send, sessionId: String(frames.find(frame => frame.$type === "chatStarted")?.sessionId), configurationId: configurations[0]!.id };
}

function upgradeStatus(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    socket.once("open", () => {
      socket.terminate();
      resolve(101);
    });
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      socket.terminate();
      resolve(response.statusCode ?? 0);
    });
    socket.once("error", reject);
  });
}

test("loopback developer callers cannot select a device identity or attach to another connection session", async () => {
  const runtime = { ...config(), access: { developerMode: true, allowedOrigins: [] }, deviceRegistry: null };
  const server = new RealtimeHubServer(runtime, { agent: agent() });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const sockets: WebSocket[] = [];
  const acknowledgements: Extract<HubToClientMessage, { type: "hello.ack" }>[] = [];
  try {
    for (let index = 0; index < 2; index += 1) {
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
      sockets.push(socket);
      socket.on("message", raw => {
        const message = JSON.parse(raw.toString()) as HubToClientMessage;
        if (message.type === "hello.ack") acknowledgements.push(message);
      });
      await new Promise<void>(resolve => socket.once("open", resolve));
      socket.send(JSON.stringify({ type: "hello", deviceId: "chosen", satelliteId: "chosen", sessionId: "chosen", channelId: "chosen" }));
      await waitFor(() => acknowledgements.length === index + 1);
    }
    assert.notEqual(acknowledgements[0]?.sessionId, acknowledgements[1]?.sessionId);
    for (const ack of acknowledgements) {
      assert.notEqual(ack.deviceId, "chosen");
      assert.notEqual(ack.satelliteId, "chosen");
      assert.notEqual(ack.channelId, "chosen");
    }
  } finally {
    for (const socket of sockets) socket.terminate();
    await server.close();
  }
});

test("realtime hub requires registry authentication before accepting messages", async () => {
  const server = new RealtimeHubServer(config(), { agent: agent() });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const messages: HubToClientMessage[] = [];
  socket.on("message", (raw) => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));
  await new Promise<void>((resolve) => socket.once("open", resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(messages.length, 0, "authenticated deployments must not emit pre-auth session metadata");
  socket.send(JSON.stringify({ type: "user.text", text: "bypass" }));
  await new Promise<void>((resolve) => socket.once("close", () => resolve()));
  assert.equal(messages.at(-1)?.type, "error-event");
  await server.close();
});

test("unauthenticated socket quotas expire and authenticated promotion quotas recover", async () => {
  const runtime = config();
  runtime.limits = { maxUnauthenticatedConnections: 1, maxAuthenticatedConnections: 1, authenticationTimeoutMs: 100 };
  const server = new RealtimeHubServer(runtime, { agent: agent() });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `ws://127.0.0.1:${address.port}/`;
  const sockets: WebSocket[] = [];
  const open = async (): Promise<WebSocket> => {
    const socket = new WebSocket(url); sockets.push(socket); await once(socket, "open"); return socket;
  };
  try {
    const silent = await open();
    assert.equal(await upgradeStatus(url), 429);
    assert.equal((await once(silent, "close"))[0], 1008);
    const authenticated = await open();
    const ready = once(authenticated, "message");
    authenticated.send(JSON.stringify({ type: "hello", deviceId: "office-device", credential }));
    await ready;
    const excess = await open();
    const denied = once(excess, "close");
    excess.send(JSON.stringify({ type: "hello", deviceId: "office-device", credential }));
    assert.equal((await denied)[0], 1013);
    const closed = once(authenticated, "close"); authenticated.close(); await closed;
    const recovered = await open();
    const accepted = once(recovered, "message");
    recovered.send(JSON.stringify({ type: "hello", deviceId: "office-device", credential }));
    assert.equal((JSON.parse((await accepted)[0].toString()) as { type: string }).type, "session.ready");
  } finally { for (const socket of sockets) socket.terminate(); await server.close(); }
});

test("explicit loopback developer hello keeps the hub-minted identity", async () => {
  const server = new RealtimeHubServer({ ...config(), access: { developerMode: true, allowedOrigins: [] }, deviceRegistry: null }, { agent: agent() });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const messages: HubToClientMessage[] = [];
  socket.on("message", (raw) => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));
  await new Promise<void>((resolve) => socket.once("open", resolve));
  // companion-ui's hello carries capabilities only; deviceId/deviceName are hub authority.
  socket.send(JSON.stringify({
    type: "hello",
    capabilities: { input: ["text"], output: ["text"], control: [], safety: [] },
  }));
  await waitFor(() => messages.some((message) => message.type === "hello.ack"));
  const ack = messages.find((message) => message.type === "hello.ack");
  assert.ok(ack && ack.type === "hello.ack");
  assert.match(ack.deviceId, /^client-[0-9a-f-]+$/);
  assert.equal(ack.sessionId, `realtime:${ack.deviceId}`);
  assert.equal(ack.deviceName, "Opanhome TS Client");
  const ready = messages.find((message) => message.type === "session.ready");
  assert.ok(ready && ready.type === "session.ready");
  assert.equal(ready.deviceId, ack.deviceId);
  socket.close();
  await new Promise<void>((resolve) => socket.once("close", () => resolve()));
  await server.close();
});

test("hub without a registry is presentation-only and never adopts browser-declared relay capabilities", async () => {
  const server = new RealtimeHubServer({ ...config(), access: { developerMode: true, allowedOrigins: [] }, deviceRegistry: null }, { agent: agent() });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const messages: HubToClientMessage[] = [];
  socket.on("message", (raw) => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));
  await new Promise<void>((resolve) => socket.once("open", resolve));
  socket.send(JSON.stringify({
    type: "hello",
    capabilities: {
      input: ["text", "device_location", "vision_upload"],
      output: ["text", "artifact", "tool_activity", "emotion", "action"],
      control: ["interrupt", "approvals", "touch"],
      safety: ["action_allowlist"],
    },
  }));
  await waitFor(() => messages.some((message) => message.type === "hello.ack"));
  const ack = messages.find((message) => message.type === "hello.ack");
  assert.ok(ack && ack.type === "hello.ack");
  assert.deepEqual(ack.capabilities, {
    input: ["text"],
    output: ["text"],
    control: ["interrupt"],
    safety: [],
  });
  messages.length = 0;
  socket.send(JSON.stringify({ type: "approval.decision", id: "appr-1", decision: "approve" }));
  await waitFor(() => messages.some((message) => message.type === "error-event"));
  const error = messages.find((message) => message.type === "error-event");
  assert.ok(error && error.type === "error-event");
  assert.match(error.data.message, /did not advertise the approvals capability/);
  socket.close();
  await new Promise<void>((resolve) => socket.once("close", () => resolve()));
  await server.close();
});

test("authenticated hello uses registry-owned identity and bounded capabilities", async () => {
  const server = new RealtimeHubServer(config(), { agent: agent() });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const messages: HubToClientMessage[] = [];
  socket.on("message", (raw) => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));
  await new Promise<void>((resolve) => socket.once("open", resolve));
  socket.send(JSON.stringify({
    type: "hello",
    deviceId: "office-device",
    deviceName: "Spoofed Name",
    satelliteId: "spoofed-room",
    credential,
    capabilities: { input: ["text"], output: ["text"], control: [], safety: [] },
  }));
  await waitFor(() => messages.some((message) => message.type === "hello.ack"));
  const ack = messages.find((message) => message.type === "hello.ack");
  assert.ok(ack && ack.type === "hello.ack");
  const ready = messages.find((message) => message.type === "session.ready");
  assert.ok(ready && ready.type === "session.ready");
  assert.equal(ack.deviceName, "Office Device");
  assert.equal(ack.satelliteId, "office");
  assert.deepEqual(ack.capabilities.control, []);
  assert.deepEqual(ack.capabilities.safety, ["local_only"]);
  assert.deepEqual(ready.capabilities, ack.capabilities);
  socket.close();
  await new Promise<void>((resolve) => socket.once("close", () => resolve()));
  await server.close();
});

test("authenticated spoken replies advertise and emit one bracketed audio stream", async () => {
  const tts = new RecordingTts(["first-audio", "second-audio"]);
  const server = new RealtimeHubServer(
    config({ streamingAudio: true }),
    { agent: fixedReplyAgent("Spoken reply."), realtimeTts: tts },
  );
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const messages: HubToClientMessage[] = [];
  socket.on("message", raw => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));
  try {
    await new Promise<void>(resolve => socket.once("open", resolve));
    socket.send(JSON.stringify({
      type: "hello",
      deviceId: "office-device",
      deviceName: "Office Device",
      credential,
      capabilities: { input: ["text"], output: ["text", "streamed_audio"], control: [], safety: [] },
    }));
    await waitFor(() => messages.some(message => message.type === "hello.ack"));
    const ready = messages.find(message => message.type === "session.ready");
    assert.ok(ready && ready.type === "session.ready");
    assert.deepEqual(ready.capabilities.output, ["text", "streamed_audio"]);

    socket.send(JSON.stringify({ type: "user.text", text: "speak" }));
    await waitFor(() => messages.some(message => message.type === "text" && message.data === "audio-end"));

    assert.deepEqual(
      messages.flatMap(message => {
        if (message.type === "text" && (message.data === "audio-init" || message.data === "audio-end")) {
          return [message.data];
        }
        if (message.type === "audio") {
          return [Buffer.from(message.data, "base64").toString("utf8")];
        }
        return [];
      }),
      ["audio-init", "first-audio", "second-audio", "audio-end"],
    );
    assert.deepEqual(tts.calls, ["Spoken reply."]);
  } finally {
    socket.close();
    await new Promise<void>(resolve => socket.once("close", () => resolve()));
    await server.close();
  }
});

for (const closing of ["peer", "shutdown"] as const) {
  test(`${closing} close during active speech cancels cleanup without sending into a closed output owner`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-active-speech-close-"));
    const runtime = config({ streamingAudio: true });
    runtime.artifactsRoot = root;
    const tts = new FirstReplyStallingTts();
    const server = new RealtimeHubServer(runtime, { agent: fixedReplyAgent("Active speech."), realtimeTts: tts });
    await server.start();
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
    const messages: HubToClientMessage[] = [];
    socket.on("message", raw => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));
    try {
      await once(socket, "open");
      socket.send(JSON.stringify({ type: "hello", deviceId: "office-device", credential,
        capabilities: { input: ["text"], output: ["text", "streamed_audio"], control: [], safety: [] } }));
      await waitFor(() => messages.some(message => message.type === "hello.ack"));
      socket.send(JSON.stringify({ type: "user.text", text: "speak" }));
      await tts.firstStarted;
      const closed = once(socket, "close");
      if (closing === "peer") socket.close(1000, "done");
      else await server.close();
      assert.equal((await closed)[0], closing === "peer" ? 1000 : 1001);
      await waitFor(() => tts.calls[0]?.signal?.aborted === true);
      tts.releaseFirst();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(finalAssistantMessages(messages), []);
      assert.deepEqual(audioPayloads(messages), []);
    } finally {
      tts.releaseFirst(); socket.terminate();
      await server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("authenticated spoken replies fail closed for an audio-incapable client", async () => {
  const tts = new RecordingTts(["must-not-send"]);
  const server = new RealtimeHubServer(
    config({ streamingAudio: true }),
    { agent: fixedReplyAgent("Text only."), realtimeTts: tts },
  );
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const messages: HubToClientMessage[] = [];
  socket.on("message", raw => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));

  try {
    await new Promise<void>(resolve => socket.once("open", resolve));
    socket.send(JSON.stringify({
      type: "hello",
      deviceId: "office-device",
      deviceName: "Office Device",
      credential,
      capabilities: { input: ["text"], output: ["text"], control: [], safety: [] },
    }));
    await waitFor(() => messages.some(message => message.type === "hello.ack"));
    const ready = messages.find(message => message.type === "session.ready");
    assert.ok(ready && ready.type === "session.ready");
    assert.deepEqual(ready.capabilities.output, ["text"]);

    socket.send(JSON.stringify({ type: "user.text", text: "reply in text" }));
    await waitFor(() => finalAssistantMessages(messages).includes("Text only."));

    assert.equal(messages.some(message => message.type === "audio"), false);
    assert.equal(messages.some(
      message => message.type === "text" && (message.data === "audio-init" || message.data === "audio-end"),
    ), false);
    assert.deepEqual(tts.calls, []);
  } finally {
    socket.close();
    await new Promise<void>(resolve => socket.once("close", () => resolve()));
    await server.close();
  }
});

test("session readiness removes streamed audio when spoken-reply TTS is unavailable", async () => {
  const runtimeConfig = config({ streamingAudio: true });
  runtimeConfig.elevenlabsApiKey = null;
  runtimeConfig.elevenlabsVoiceId = null;
  const tts = new RecordingTts(["must-not-send"]);
  const server = new RealtimeHubServer(
    runtimeConfig,
    { agent: fixedReplyAgent("Unavailable audio."), realtimeTts: tts },
  );
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const messages: HubToClientMessage[] = [];
  socket.on("message", raw => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));

  try {
    await new Promise<void>(resolve => socket.once("open", resolve));
    socket.send(JSON.stringify({
      type: "hello",
      deviceId: "office-device",
      deviceName: "Office Device",
      credential,
      capabilities: { input: ["text"], output: ["text", "streamed_audio"], control: [], safety: [] },
    }));
    await waitFor(() => messages.some(message => message.type === "hello.ack"));
    const ready = messages.find(message => message.type === "session.ready");
    const ack = messages.find(message => message.type === "hello.ack");
    assert.ok(ready && ready.type === "session.ready");
    assert.ok(ack && ack.type === "hello.ack");
    assert.deepEqual(ready.capabilities.output, ["text"]);
    assert.deepEqual(ack.capabilities.output, ["text"]);

    socket.send(JSON.stringify({ type: "user.text", text: "do not synthesize" }));
    await waitFor(() => finalAssistantMessages(messages).includes("Unavailable audio."));
    assert.equal(messages.some(message => message.type === "audio"), false);
    assert.deepEqual(tts.calls, []);
  } finally {
    socket.close();
    await new Promise<void>(resolve => socket.once("close", () => resolve()));
    await server.close();
  }
});

test("authenticated device.location fails closed without registry-granted capability", async () => {
  const server = new RealtimeHubServer(config(), { agent: agent() });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const messages: HubToClientMessage[] = [];
  socket.on("message", raw => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));
  await new Promise<void>(resolve => socket.once("open", resolve));
  sendAuthenticatedHello(socket);
  await waitFor(() => messages.some(message => message.type === "hello.ack"));
  socket.send(JSON.stringify({
    type: "device.location", lat: 40, lon: -75, accuracyM: 10, timestamp: 1_700_000_000_000,
  }));
  await waitFor(() => messages.some(message => (
    message.type === "device.location.status"
    && message.status === "rejected"
    && message.reason === "capability_unavailable"
  )));
  socket.close();
  await new Promise<void>(resolve => socket.once("close", resolve));
  await server.close();
});

test("authenticated hello rejects browser-authored place, companion, contact, or human authority", async () => {
  for (const forbidden of [
    { placeId: "kitchen" },
    { companionId: "22222222-2222-4222-8222-222222222222" },
    { contactId: "owner" },
    { humanPrincipalId: "browser-user" },
  ]) {
    const server = new RealtimeHubServer(config(), { agent: agent() });
    await server.start();
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
    const messages: HubToClientMessage[] = [];
    socket.on("message", raw => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));
    await new Promise<void>(resolve => socket.once("open", resolve));
    socket.send(JSON.stringify({
      type: "hello", deviceId: "office-device", deviceName: "Office Device", credential, ...forbidden,
    }));
    await new Promise<void>(resolve => socket.once("close", () => resolve()));
    assert.equal(messages.some(message => message.type === "hello.ack"), false);
    assert.equal(messages.at(-1)?.type, "error-event");
    await server.close();
  }
});

test("authenticated user.text forwards an explicit text reply mode", async () => {
  let capturedMode: Parameters<FrameworkAgentAdapter["streamReply"]>[0]["inputMode"] | undefined;
  const replyAgent: FrameworkAgentAdapter = {
    async *streamReply(input) {
      capturedMode = input.inputMode;
      yield "Typed response";
      return "Typed response";
    },
    async close() {},
  };
  const server = new RealtimeHubServer(config(), { agent: replyAgent });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const messages: HubToClientMessage[] = [];
  socket.on("message", (raw) => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));

  try {
    await new Promise<void>((resolve) => socket.once("open", resolve));
    socket.send(JSON.stringify({
      type: "hello",
      deviceId: "office-device",
      deviceName: "Office Device",
      credential,
      capabilities: { input: ["text"], output: ["text"], control: [], safety: [] },
    }));
    await waitFor(() => messages.some((message) => message.type === "hello.ack"));

    socket.send(JSON.stringify({ type: "user.text", text: "hello" }));
    await waitFor(() => messages.some(
      (message) => message.type === "message"
        && message.data.role === "assistant"
        && message.data.final === true,
    ));

    assert.equal(capturedMode, "text");
  } finally {
    socket.close();
    await new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await server.close();
  }
});

test("authenticated realtime replacement and interrupt preempt active replies without blocking the message queue", async () => {
  const replyAgent = new BlockingAgent();
  const server = new RealtimeHubServer(config({ allowInterrupt: true }), { agent: replyAgent });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const messages: HubToClientMessage[] = [];
  socket.on("message", (raw) => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));

  try {
    await new Promise<void>((resolve) => socket.once("open", resolve));
    socket.send(JSON.stringify({
      type: "hello",
      deviceId: "office-device",
      deviceName: "Office Device",
      credential,
      capabilities: { input: ["text"], output: ["text"], control: ["interrupt"], safety: [] },
    }));
    await waitFor(() => messages.some((message) => message.type === "hello.ack"));

    socket.send(JSON.stringify({ type: "user.text", text: "block replacement" }));
    await waitFor(() => replyAgent.calls.length === 1);
    socket.send(JSON.stringify({ type: "user.text", text: "replacement" }));
    await waitFor(() => replyAgent.aborted.includes("block replacement"));
    await waitFor(() => finalAssistantMessages(messages).includes("reply:replacement"));

    socket.send(JSON.stringify({ type: "user.text", text: "block explicit interrupt" }));
    await waitFor(() => replyAgent.calls.length === 3);
    socket.send(JSON.stringify({ type: "interrupt" }));
    await waitFor(() => replyAgent.aborted.includes("block explicit interrupt"));
    await waitFor(() => messages.some((message) => message.type === "assistant.interrupted"));

    socket.send(JSON.stringify({ type: "user.text", text: "after interrupt" }));
    await waitFor(() => finalAssistantMessages(messages).includes("reply:after interrupt"));

    assert.deepEqual(replyAgent.calls.map((call) => call.userText), [
      "block replacement",
      "replacement",
      "block explicit interrupt",
      "after interrupt",
    ]);
    assert.deepEqual(replyAgent.calls[1]?.history?.map((message) => message.content), [
      "block replacement",
      "replacement",
    ]);
    assert.deepEqual(replyAgent.calls[3]?.history?.map((message) => message.content), [
      "block replacement",
      "replacement",
      "reply:replacement",
      "block explicit interrupt",
      "after interrupt",
    ]);
  } finally {
    socket.close();
    await new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await server.close();
  }
});

test("authenticated realtime interruption detaches stalled TTS before admitting a replacement", async () => {
  const replyAgent = new BlockingAgent();
  const tts = new FirstReplyStallingTts();
  const server = new RealtimeHubServer(
    config({ allowInterrupt: true, streamingAudio: true }),
    { agent: replyAgent, realtimeTts: tts },
  );
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const messages: HubToClientMessage[] = [];
  socket.on("message", (raw) => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));

  try {
    await new Promise<void>((resolve) => socket.once("open", resolve));
    socket.send(JSON.stringify({
      type: "hello",
      deviceId: "office-device",
      deviceName: "Office Device",
      credential,
      capabilities: {
        input: ["text"],
        output: ["text", "streamed_audio"],
        control: ["interrupt"],
        safety: [],
      },
    }));
    await waitFor(() => messages.some((message) => message.type === "hello.ack"));

    socket.send(JSON.stringify({ type: "user.text", text: "old reply" }));
    await tts.firstStarted;
    assert.equal(replyAgent.calls.length, 1, "the old model reply must finish before TTS stalls");

    socket.send(JSON.stringify({ type: "interrupt" }));
    await waitFor(() => messages.some((message) => message.type === "assistant.interrupted"));
    socket.send(JSON.stringify({ type: "user.text", text: "replacement" }));

    await waitFor(() => replyAgent.calls.length === 2);
    await waitFor(() => finalAssistantMessages(messages).includes("reply:replacement"));

    const oldTtsCall = tts.calls[0];
    assert.ok(oldTtsCall?.signal);
    assert.equal(oldTtsCall.signal.reason, replyAgent.calls[0]?.signal?.reason);
    assert.equal(oldTtsCall.signal.aborted, true);
    assert.deepEqual(replyAgent.calls[1]?.history?.map((message) => message.content), [
      "old reply",
      "replacement",
    ]);
    assert.equal(finalAssistantMessages(messages).includes("reply:old reply"), false);
    assert.equal(audioPayloads(messages).includes("stale-audio:reply:old reply"), false);

    tts.releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(finalAssistantMessages(messages).includes("reply:old reply"), false);
    assert.equal(audioPayloads(messages).includes("stale-audio:reply:old reply"), false);
  } finally {
    tts.releaseFirst();
    socket.close();
    await new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await server.close();
  }
});

test("stale authenticated connection fencing cannot detach an overlapping reconnect", async () => {
  const authority = createHubDeviceRegistryAuthority(() => registry());
  let observedAuthority: PsfnChannelContext["deviceAuthority"];
  const captureAgent: FrameworkAgentAdapter = {
    async *streamReply(input) {
      observedAuthority = input.channel?.deviceAuthority;
      yield "current";
      return "current";
    },
    async close() {},
  };
  const server = new RealtimeHubServer(config({ deviceRegistry: authority }), { agent: captureAgent });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const first = new WebSocket(`ws://127.0.0.1:${address.port}`);
  let second: WebSocket | undefined;
  const firstMessages: HubToClientMessage[] = [];
  const secondMessages: HubToClientMessage[] = [];
  first.on("message", raw => firstMessages.push(JSON.parse(raw.toString()) as HubToClientMessage));

  try {
    await new Promise<void>(resolve => first.once("open", resolve));
    sendAuthenticatedHello(first);
    await waitFor(() => firstMessages.some(message => message.type === "hello.ack"));

    const current = new WebSocket(`ws://127.0.0.1:${address.port}`);
    second = current;
    current.on("message", raw => secondMessages.push(JSON.parse(raw.toString()) as HubToClientMessage));
    await new Promise<void>(resolve => current.once("open", resolve));
    sendAuthenticatedHello(current);
    await waitFor(() => secondMessages.some(message => message.type === "hello.ack"));

    first.send(JSON.stringify({ type: "ping", sentAt: "2026-07-15T00:00:00.000Z" }));
    await new Promise<void>(resolve => first.once("close", () => resolve()));
    assert.equal(firstMessages.some(message => message.type === "pong"), false);

    second.send(JSON.stringify({ type: "user.text", text: "current authority" }));
    await waitFor(() => observedAuthority !== undefined);
    assert.equal(observedAuthority?.deviceId, "office-device");
    assert.equal(observedAuthority?.enrollmentVersion, 1);
    await waitFor(() => secondMessages.some(message => (
      message.type === "message" && message.data.final === true
    )));
  } finally {
    first.close();
    second?.close();
    await server.close();
  }
});

test("active authenticated session fences revocation and rejects reconnect", async () => {
  let current = registry();
  const authority = createHubDeviceRegistryAuthority(() => current);
  const server = new RealtimeHubServer(config({ deviceRegistry: authority }), { agent: agent() });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  try {
    const first = new WebSocket(`ws://127.0.0.1:${address.port}`);
    const firstMessages: HubToClientMessage[] = [];
    first.on("message", raw => firstMessages.push(JSON.parse(raw.toString()) as HubToClientMessage));
    await new Promise<void>(resolve => first.once("open", resolve));
    sendAuthenticatedHello(first);
    await waitFor(() => firstMessages.some(message => message.type === "hello.ack"));

    current = registry({ enrollmentStatus: "revoked" });
    first.send(JSON.stringify({ type: "ping", sentAt: "2026-07-15T00:00:00.000Z" }));
    await new Promise<void>(resolve => first.once("close", () => resolve()));
    assert.equal(firstMessages.at(-1)?.type, "error-event");
    assert.equal(firstMessages.some(message => message.type === "pong"), false);

    const reconnect = new WebSocket(`ws://127.0.0.1:${address.port}`);
    const reconnectMessages: HubToClientMessage[] = [];
    reconnect.on("message", raw => reconnectMessages.push(JSON.parse(raw.toString()) as HubToClientMessage));
    await new Promise<void>(resolve => reconnect.once("open", resolve));
    sendAuthenticatedHello(reconnect);
    await new Promise<void>(resolve => reconnect.once("close", () => resolve()));
    assert.equal(reconnectMessages.some(message => message.type === "hello.ack"), false);
  } finally {
    await server.close();
  }
});

test("a device that only listens stays connected while it answers pings, until its enrollment is revoked", async () => {
  let current = registry();
  const runtime = config({ deviceRegistry: createHubDeviceRegistryAuthority(() => current) });
  runtime.limits = { idleTimeoutMs: 200 };
  const server = new RealtimeHubServer(runtime, { agent: agent() });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const connect = async (options: WebSocket.ClientOptions): Promise<{ socket: WebSocket; messages: HubToClientMessage[]; closed: Promise<unknown[]> }> => {
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}`, options);
    const messages: HubToClientMessage[] = [];
    socket.on("message", raw => messages.push(JSON.parse(raw.toString()) as HubToClientMessage));
    const closed = once(socket, "close");
    await once(socket, "open");
    sendAuthenticatedHello(socket);
    await waitFor(() => messages.some(message => message.type === "hello.ack"));
    return { socket, messages, closed };
  };

  try {
    const gone = await connect({ autoPong: false });
    const [code, reason] = await gone.closed;
    assert.equal(code, 1008);
    assert.equal(String(reason), "Hub idle timeout");

    const listening = await connect({});
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(listening.socket.readyState, WebSocket.OPEN);

    current = registry({ enrollmentStatus: "revoked" });
    assert.equal(String((await listening.closed)[1]), "device enrollment changed");
    assert.equal(listening.messages.at(-1)?.type, "error-event");
  } finally {
    await server.close();
  }
});

test("active authenticated session fences a version bump and reconnects at the current version", async () => {
  let current = registry();
  const authority = createHubDeviceRegistryAuthority(() => current);
  let observedVersion: number | undefined;
  const captureAgent: FrameworkAgentAdapter = {
    async *streamReply(input) {
      observedVersion = input.channel?.deviceAuthority?.enrollmentVersion;
      yield "current";
      return "current";
    },
    async close() {},
  };
  const server = new RealtimeHubServer(config({ deviceRegistry: authority }), { agent: captureAgent });
  await server.start();
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  try {
    const first = new WebSocket(`ws://127.0.0.1:${address.port}`);
    const firstMessages: HubToClientMessage[] = [];
    first.on("message", raw => firstMessages.push(JSON.parse(raw.toString()) as HubToClientMessage));
    await new Promise<void>(resolve => first.once("open", resolve));
    sendAuthenticatedHello(first);
    await waitFor(() => firstMessages.some(message => message.type === "hello.ack"));

    current = registry({ enrollmentVersion: 2 });
    first.send(JSON.stringify({ type: "ping", sentAt: "2026-07-15T00:00:00.000Z" }));
    await new Promise<void>(resolve => first.once("close", () => resolve()));
    assert.equal(firstMessages.at(-1)?.type, "error-event");

    const reconnect = new WebSocket(`ws://127.0.0.1:${address.port}`);
    const reconnectMessages: HubToClientMessage[] = [];
    reconnect.on("message", raw => reconnectMessages.push(JSON.parse(raw.toString()) as HubToClientMessage));
    await new Promise<void>(resolve => reconnect.once("open", resolve));
    sendAuthenticatedHello(reconnect);
    await waitFor(() => reconnectMessages.some(message => message.type === "hello.ack"));
    reconnect.send(JSON.stringify({ type: "user.text", text: "current authority" }));
    await waitFor(() => observedVersion !== undefined);
    assert.equal(observedVersion, 2);
    reconnect.close();
    await new Promise<void>(resolve => reconnect.once("close", () => resolve()));
  } finally {
    await server.close();
  }
});

function config(options: {
  allowInterrupt?: boolean;
  streamingAudio?: boolean;
  deviceRegistry?: HubDeviceRegistryAuthority;
} = {}): HubConfig {
  return {
    textOnlyMode: !options.streamingAudio, bindHost: "127.0.0.1", port: 0,
    deepgramApiKey: null,
    elevenlabsApiKey: options.streamingAudio ? "test-elevenlabs" : null,
    elevenlabsVoiceId: options.streamingAudio ? "test-voice" : null,
    elevenlabsModelId: "eleven_flash_v2_5", artifactsRoot: ".artifacts/test-auth",
    psfn: { baseUrl: "http://127.0.0.1:1/v1", model: "psfn", channelType: "satellite.endpoint", deviceAssertionIssuer: DEVICE_ASSERTION_ISSUER, satelliteClaim: {
      namespace: "satellite.endpoint", type: "text-only", channelType: "satellite.endpoint",
      capabilityProfile: "text-only", satelliteId: "hub", endpointId: "hub", displayName: "Hub",
      endpointClass: "text", locationMode: "static", telemetry: { mode: "disabled", categories: [] },
    }, voiceReplyDeadlineMs: 8_000, voiceAttemptTimeoutMs: 6_000,
      textReplyDeadlineMs: 80_000, textAttemptTimeoutMs: 75_000 },
    companion: null, homeAssistant: null, control: null,
    deviceRegistry: options.deviceRegistry ?? createHubDeviceRegistryAuthority(() => registry(undefined, options)),
    eidoversePlaceMap: null,
    location: null,
    voxta: { enabled: false, satelliteId: "voxta", satelliteName: "Voxta", sessionId: null,
      chatId: null, assistantId: "assistant", assistantName: "Assistant", userId: "user", userName: "User",
      appLabel: "Test", clientVersion: "1", publicBaseUrl: null, audioFolder: null, sttStreamEnabled: false,
      visionCaptureTimeoutMs: 1000, actionAllowlist: [] },
    sessionTtlSeconds: 60,
  };
}

function registry(
  overrides: Partial<HubDeviceIdentity> = {},
  options: { allowInterrupt?: boolean; streamingAudio?: boolean } = {},
): HubDeviceRegistry {
  return {
    schemaVersion: 1,
    devices: [{
      deviceId: "office-device", deviceName: "Office Device", satelliteId: "office",
      satelliteName: "Office", endpointId: "office-device", claimType: "room-satellite",
      credentialSha256: createHash("sha256").update(credential).digest("hex"),
      enrollmentVersion: 1,
      enrollmentAssurance: "device_credential",
      enrollmentStatus: "active",
      companionId: "11111111-1111-4111-8111-111111111111",
      placeId: "office",
      homeAssistantEntityIds: [],
      maxCapabilities: {
        input: ["text"],
        output: options.streamingAudio ? ["text", "streamed_audio"] : ["text"],
        control: options.allowInterrupt ? ["interrupt"] : [],
        safety: ["local_only"],
      },
      ...overrides,
    }],
  };
}

function sendAuthenticatedHello(socket: WebSocket): void {
  socket.send(JSON.stringify({
    type: "hello",
    deviceId: "office-device",
    deviceName: "Office Device",
    credential,
    capabilities: { input: ["text"], output: ["text"], control: [], safety: [] },
  }));
}

function agent(): FrameworkAgentAdapter {
  return { async *streamReply() { return ""; }, async close() {} };
}

function fixedReplyAgent(reply: string): FrameworkAgentAdapter {
  return {
    async *streamReply() {
      yield reply;
      return reply;
    },
    async close() {},
  };
}

type ReplyInput = Parameters<FrameworkAgentAdapter["streamReply"]>[0];

class BlockingAgent implements FrameworkAgentAdapter {
  readonly calls: ReplyInput[] = [];
  readonly aborted: string[] = [];

  async *streamReply(input: ReplyInput): AsyncGenerator<string, string, void> {
    this.calls.push(input);
    if (input.userText.startsWith("block")) {
      await new Promise<void>((_resolve, reject) => {
        const onAbort = (): void => {
          this.aborted.push(input.userText);
          reject(input.signal?.reason ?? new DOMException("aborted", "AbortError"));
        };
        if (input.signal?.aborted) {
          onAbort();
          return;
        }
        input.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    const response = `reply:${input.userText}`;
    yield response;
    return response;
  }

  async close(): Promise<void> {}
}

class FailingAgent implements FrameworkAgentAdapter {
  readonly calls: ReplyInput[] = [];

  async *streamReply(input: ReplyInput): AsyncGenerator<string, string, void> {
    this.calls.push(input);
    throw new Error("invented provider failure");
  }

  async close(): Promise<void> {}
}

class FirstReplyStallingTts implements StreamingTtsAdapter {
  readonly calls: Array<{ text: string; signal?: AbortSignal }> = [];
  private resolveFirstStarted: () => void = () => undefined;
  private releaseStalledReply: () => void = () => undefined;
  readonly firstStarted = new Promise<void>((resolve) => {
    this.resolveFirstStarted = resolve;
  });
  private readonly stalledReply = new Promise<void>((resolve) => {
    this.releaseStalledReply = resolve;
  });

  async *streamText(
    textStream: AsyncIterable<string>,
    options?: { signal?: AbortSignal },
  ): AsyncGenerator<Buffer, void, void> {
    let text = "";
    for await (const chunk of textStream) {
      text += chunk;
    }
    const callIndex = this.calls.push({ text, signal: options?.signal }) - 1;
    if (callIndex === 0) {
      this.resolveFirstStarted();
      await this.stalledReply;
      yield Buffer.from(`stale-audio:${text}`);
      return;
    }
    yield Buffer.from(`current-audio:${text}`);
  }

  releaseFirst(): void {
    this.releaseStalledReply();
  }

  async close(): Promise<void> {
    this.releaseFirst();
  }
}

class RecordingTts implements StreamingTtsAdapter {
  readonly calls: string[] = [];

  constructor(private readonly chunks: string[]) {}

  async *streamText(textStream: AsyncIterable<string>): AsyncGenerator<Buffer, void, void> {
    let text = "";
    for await (const chunk of textStream) text += chunk;
    this.calls.push(text);
    for (const chunk of this.chunks) yield Buffer.from(chunk);
  }

  async close(): Promise<void> {}
}

function finalAssistantMessages(messages: HubToClientMessage[]): string[] {
  return messages.flatMap((message) => (
    message.type === "message"
      && message.data.role === "assistant"
      && message.data.final === true
      ? [message.data.content]
      : []
  ));
}

function audioPayloads(messages: HubToClientMessage[]): string[] {
  return messages.flatMap((message) => (
    message.type === "audio"
      ? [Buffer.from(message.data, "base64").toString("utf8")]
      : []
  ));
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for websocket message");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
