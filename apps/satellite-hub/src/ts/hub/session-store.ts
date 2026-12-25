import { DEFAULT_HUB_LIMITS } from "./transport-resources.js";

export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
}

interface StoredConversationMessage extends ConversationMessage {
  bytes: number;
}

interface SessionState {
  idBytes: number;
  messageBytes: number;
  updatedAt: number;
  messages: StoredConversationMessage[];
}

export interface SessionStoreLimits {
  maxSessionIdBytes: number;
  maxSessionHistoryMessageBytes: number;
  maxSessionHistoryBytes: number;
  maxSessionHistoryTotalBytes: number;
}

export interface SessionStoreHooks {
  now?: () => number;
  onEvict?: (sessionId: string) => void;
}

export class SessionStore {
  private readonly sessions = new Map<string, SessionState>();
  private totalBytes = 0;
  private readonly now: () => number;

  constructor(
    private readonly ttlSeconds: number,
    private readonly maxSessions: number = DEFAULT_HUB_LIMITS.maxSessions,
    private readonly limits: SessionStoreLimits = DEFAULT_HUB_LIMITS,
    private readonly hooks: SessionStoreHooks = {},
  ) {
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0
      || !Number.isSafeInteger(maxSessions) || maxSessions <= 0
      || Object.values(limits).some(limit => !Number.isSafeInteger(limit) || limit <= 0)
      || limits.maxSessionHistoryMessageBytes > limits.maxSessionHistoryBytes
      || limits.maxSessionHistoryBytes + limits.maxSessionIdBytes > limits.maxSessionHistoryTotalBytes) {
      throw new Error("Invalid Hub session history limits");
    }
    this.now = hooks.now ?? Date.now;
  }

  getHistory(sessionId: string): ConversationMessage[] {
    this.assertSessionId(sessionId);
    this.cleanup();
    return (this.sessions.get(sessionId)?.messages ?? []).map(({ role, content }) => ({ role, content }));
  }

  append(sessionId: string, message: ConversationMessage): void {
    this.assertSessionId(sessionId);
    const messageBytes = Buffer.byteLength(message.content, "utf8");
    if (messageBytes > this.limits.maxSessionHistoryMessageBytes) {
      throw new Error("Hub session history message exceeds byte limit");
    }
    this.touch(sessionId);
    const current = this.sessions.get(sessionId)!;
    current.updatedAt = this.now();
    current.messages.push({ ...message, bytes: messageBytes });
    current.messageBytes += messageBytes;
    this.totalBytes += messageBytes;
    while (current.messages.length > 12 || current.messageBytes > this.limits.maxSessionHistoryBytes) {
      const removed = current.messages.shift()!;
      current.messageBytes -= removed.bytes;
      this.totalBytes -= removed.bytes;
    }
    this.enforceTotalBytes(sessionId);
  }

  touch(sessionId: string): void {
    this.assertSessionId(sessionId);
    this.cleanup();
    const existing = this.sessions.get(sessionId);
    const current = existing ?? {
      idBytes: Buffer.byteLength(sessionId, "utf8"),
      messageBytes: 0,
      updatedAt: this.now(),
      messages: [],
    };
    current.updatedAt = this.now();
    if (existing) this.sessions.delete(sessionId);
    while (this.sessions.size >= this.maxSessions) this.evictOldest();
    this.sessions.set(sessionId, current);
    if (!existing) this.totalBytes += current.idBytes;
    this.enforceTotalBytes(sessionId);
  }

  delete(sessionId: string): boolean {
    this.assertSessionId(sessionId);
    return this.evict(sessionId);
  }

  clear(): void {
    for (const sessionId of [...this.sessions.keys()]) this.evict(sessionId);
  }

  cleanup(): void {
    const cutoff = this.now() - this.ttlSeconds * 1000;
    for (const [sessionId, state] of this.sessions.entries()) {
      if (state.updatedAt < cutoff) {
        this.evict(sessionId);
      }
    }
  }

  private enforceTotalBytes(protectedSessionId: string): void {
    while (this.totalBytes > this.limits.maxSessionHistoryTotalBytes) {
      const oldest = this.sessions.keys().next().value as string | undefined;
      if (oldest === undefined || (oldest === protectedSessionId && this.sessions.size === 1)) {
        throw new Error("Hub session history total byte limit invariant failed");
      }
      this.evict(oldest);
    }
  }

  private evictOldest(): void {
    const oldest = this.sessions.keys().next().value as string | undefined;
    if (oldest !== undefined) this.evict(oldest);
  }

  private evict(sessionId: string): boolean {
    const state = this.sessions.get(sessionId);
    if (!state) return false;
    this.sessions.delete(sessionId);
    this.totalBytes -= state.idBytes + state.messageBytes;
    this.hooks.onEvict?.(sessionId);
    return true;
  }

  private assertSessionId(sessionId: string): void {
    if (!sessionId || Buffer.byteLength(sessionId, "utf8") > this.limits.maxSessionIdBytes
      || /[\u0000-\u001f\u007f]/u.test(sessionId)) {
      throw new Error("Hub session identifier exceeds byte or format limit");
    }
  }
}
