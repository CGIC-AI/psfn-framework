import assert from "node:assert/strict";
import test from "node:test";

import { SessionStore } from "./session-store.js";
import { resolveHubResourceLimits } from "./transport-resources.js";

test("Hub resource configuration rejects inconsistent session-history budgets", () => {
  assert.throws(
    () => resolveHubResourceLimits({ maxSessionHistoryMessageBytes: 9, maxSessionHistoryBytes: 8 }),
    /session history limits are inconsistent/,
  );
  assert.throws(
    () => resolveHubResourceLimits({
      maxSessionIdBytes: 8,
      maxSessionHistoryMessageBytes: 8,
      maxSessionHistoryBytes: 16,
      maxSessionHistoryTotalBytes: 23,
    }),
    /session history limits are inconsistent/,
  );
});

test("transport sessions reject identifiers that exceed the UTF-8 boundary", () => {
  const sessions = new SessionStore(60);

  for (const sessionId of ["s".repeat(257), "😀".repeat(65), "invalid\nsession"]) {
    assert.throws(
      () => sessions.touch(sessionId),
      /session identifier exceeds byte or format limit/,
    );
  }
  assert.deepEqual(sessions.getHistory("valid-session"), []);
});

test("transport history rejects a message over the UTF-8 byte limit", () => {
  const sessions = new SessionStore(60);

  assert.throws(
    () => sessions.append("valid-session", { role: "assistant", content: "😀".repeat(262_145) }),
    /history message exceeds byte limit/,
  );
  assert.deepEqual(sessions.getHistory("valid-session"), []);
});

test("transport history evicts by per-session and global UTF-8 byte budgets", () => {
  const limits = {
    maxSessionIdBytes: 4,
    maxSessionHistoryMessageBytes: 8,
    maxSessionHistoryBytes: 12,
    maxSessionHistoryTotalBytes: 24,
  };
  const sessions = new SessionStore(60, 8, limits);

  sessions.append("s1", { role: "user", content: "12345678" });
  sessions.append("s1", { role: "assistant", content: "abcde" });
  assert.deepEqual(sessions.getHistory("s1"), [{ role: "assistant", content: "abcde" }]);

  sessions.append("s2", { role: "user", content: "éééé" });
  sessions.append("s3", { role: "user", content: "recovery" });
  assert.deepEqual(sessions.getHistory("s1"), []);
  assert.deepEqual(sessions.getHistory("s2"), [{ role: "user", content: "éééé" }]);
  assert.deepEqual(sessions.getHistory("s3"), [{ role: "user", content: "recovery" }]);
});

test("history accounting is insulated from caller mutation", () => {
  const sessions = new SessionStore(60);
  const message = { role: "user" as const, content: "original" };

  sessions.append("session", message);
  message.content = "changed after append";
  const returned = sessions.getHistory("session");
  returned[0]!.content = "changed after read";

  assert.deepEqual(sessions.getHistory("session"), [{ role: "user", content: "original" }]);
});

test("expired histories release their byte charge and eviction ownership", () => {
  let now = 10;
  const evicted: string[] = [];
  const limits = {
    maxSessionIdBytes: 4,
    maxSessionHistoryMessageBytes: 8,
    maxSessionHistoryBytes: 8,
    maxSessionHistoryTotalBytes: 12,
  };
  const sessions = new SessionStore(1, 8, limits, {
    now: () => now,
    onEvict: sessionId => evicted.push(sessionId),
  });
  sessions.append("s1", { role: "user", content: "12345678" });

  now = 1_011;
  sessions.append("s2", { role: "user", content: "recovery" });

  assert.deepEqual(evicted, ["s1"]);
  assert.deepEqual(sessions.getHistory("s1"), []);
  assert.deepEqual(sessions.getHistory("s2"), [{ role: "user", content: "recovery" }]);
});

test("shutdown clearing releases every retained session and permits clean reuse", () => {
  const evicted: string[] = [];
  const sessions = new SessionStore(60, 8, {
    maxSessionIdBytes: 4,
    maxSessionHistoryMessageBytes: 8,
    maxSessionHistoryBytes: 8,
    maxSessionHistoryTotalBytes: 24,
  }, { onEvict: sessionId => evicted.push(sessionId) });
  sessions.append("s1", { role: "user", content: "first" });
  sessions.append("s2", { role: "assistant", content: "second" });

  sessions.clear();

  assert.deepEqual(evicted, ["s1", "s2"]);
  assert.deepEqual(sessions.getHistory("s1"), []);
  sessions.append("s3", { role: "user", content: "recovery" });
  assert.deepEqual(sessions.getHistory("s3"), [{ role: "user", content: "recovery" }]);
});
