import type { ActionResult } from './catalog.js';
import { bytesOf, encodeFrame, parseFrame, type CloseCode, type ControllerMessage, type RuntimeMessage } from './messages.js';
import type { ActionScheduler, ActionSession } from './scheduler.js';

/** An open connection that carries text. The host makes it and hands it over; this module never opens one. */
export interface TextChannel {
  send: (text: string) => void;
  /** Whatever arrives, also if it is no text. */
  onMessage: (listener: (data: unknown) => void) => void;
  onClose: (listener: () => void) => void;
  /** A browser lets a page close only with 1000 or 3000 to 4999. There the host has to add 3000 to the other codes. */
  close: (code: number, reason: string) => void;
  /** Bytes handed over and not yet sent, where the connection can tell. */
  readonly backlog?: number;
}

export interface BridgeOptions {
  /** Entered by the person; sent once, in `hello`, and not kept. */
  readonly token: string;
  /** Milliseconds of a clock that never goes back, such as `performance.now`. */
  readonly now: () => number;
  readonly session?: string;
  /** Hears every result too, also those that come when the controller is gone. */
  readonly onResult?: (result: ActionResult) => void;
}

/** What one side may ask of the other. Times in milliseconds. */
const HANDSHAKE_MS = 5000;
const RATE = { messages: 30, withinMs: 1000 } as const;
/** More bytes than this on the way, and the rest waits here. */
const PAUSE_BYTES = 64 * 1024;
const QUEUE = { records: 128, bytes: 256 * 1024 } as const;
const WHY: Readonly<Record<CloseCode, string>> = { 1002: 'protocol error', 1008: 'limit exceeded', 1009: 'message too large' };

/** A letter and 128 random bits. */
function freshSession(): string {
  return `s${[...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** Lets a program at the other end of a connection direct her, with the same rights as a button on the page. */
export class ControllerBridge {
  private stage: 'greeting' | 'ready' | 'closed' = 'greeting';
  private readonly id: string;
  private readonly now: () => number;
  private readonly actions: ActionSession;
  private readonly began: number;
  private heard = 0;
  private sent = 0;
  /** When the last messages came. */
  private readonly arrivals: number[] = [];
  private waiting: { readonly message: RuntimeMessage; readonly bytes: number }[] = [];

  constructor(private readonly scheduler: ActionScheduler, private readonly channel: TextChannel, { token, now, session = freshSession(), onResult }: BridgeOptions) {
    this.now = now;
    this.id = session;
    this.began = now();
    this.actions = scheduler.connect((result) => {
      this.send({ kind: 'result', body: result });
      onResult?.(result);
    });
    channel.onClose(() => { this.end(); });
    channel.onMessage((data) => { this.receive(data); });
    this.send({ kind: 'hello', body: { token } });
  }

  get phase(): 'greeting' | 'ready' | 'closed' { return this.stage; }

  /** Call it regularly, for example after each step: it sends what had to wait and ends a greeting nobody answers. */
  tend(): void {
    if (this.stage === 'greeting' && this.now() - this.began >= HANDSHAKE_MS) this.end(1008);
    else this.flush();
  }

  /** Tells the controller that she can do something else than before, for example since sound was switched on. */
  announce(): void {
    if (this.stage === 'ready') this.send({ kind: 'ready', body: { capabilities: this.scheduler.abilities, state: this.actions.state() } });
  }

  /** The person disconnects it. */
  close(): void { this.end(1000); }

  private receive(data: unknown): void {
    if (this.stage === 'closed') return;
    if (this.flooded()) { this.end(1008); return; }
    const frame = parseFrame(data, this.id, this.heard + 1);
    if (!frame.ok) { this.end(frame.code); return; }
    this.heard += 1;
    const { message } = frame;
    if (this.stage === 'greeting' ? message.kind !== 'welcome' : message.kind === 'welcome') { this.end(1002); return; }
    if (!this.obey(message)) this.send({ kind: 'problem', body: { refSeq: this.heard, reason: 'invalid' } });
  }

  /** False when it asks for something that cannot be. */
  private obey(message: ControllerMessage): boolean {
    switch (message.kind) {
      case 'welcome':
        this.stage = 'ready';
        this.announce();
        return true;
      case 'command': return this.actions.submit(message.body);
      case 'cancel': return this.actions.cancel(message.id);
      case 'getState':
        // Several questions that wait together get one answer, the newest.
        this.waiting = this.waiting.filter(({ message: { kind } }) => kind !== 'state');
        this.send({ kind: 'state', body: this.actions.state() });
        return true;
      case 'malformed': return false;
    }
  }

  private flooded(): boolean {
    const now = this.now();
    while (this.arrivals.length > 0 && now - this.arrivals[0]! >= RATE.withinMs) this.arrivals.shift();
    return this.arrivals.push(now) > RATE.messages;
  }

  private send(message: RuntimeMessage): void {
    if (this.stage === 'closed') return;
    this.waiting.push({ message, bytes: bytesOf(JSON.stringify(message)) });
    this.flush();
    const bytes = this.waiting.reduce((sum, one) => sum + one.bytes, this.channel.backlog ?? 0);
    // Better no connection than one on which results get lost.
    if (this.waiting.length > QUEUE.records || bytes > QUEUE.bytes) this.end(1008);
  }

  /** Numbers are given only here, so what was left out never leaves a gap. */
  private flush(): void {
    while (this.stage !== 'closed' && this.waiting.length > 0 && (this.channel.backlog ?? 0) <= PAUSE_BYTES) {
      const { message } = this.waiting.shift()!;
      try { this.channel.send(encodeFrame(this.id, this.sent += 1, message)); } catch { this.end(1000); }
    }
  }

  /** Without a code the connection is gone already. */
  private end(code?: CloseCode | 1000): void {
    if (this.stage === 'closed') return;
    this.stage = 'closed';
    this.waiting = [];
    this.actions.close();
    if (code === undefined) return;
    try { this.channel.close(code, code === 1000 ? 'closed' : WHY[code]); } catch { /* It was closing by itself. */ }
  }
}
