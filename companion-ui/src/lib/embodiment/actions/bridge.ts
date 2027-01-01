import { LIMITS, parseCommand, type Abilities, type Command } from './catalog.js';
import {
  bytesOf, encodeFrame, fitAbilities, parseFrame, SHARES, type CloseCode, type ControllerMessage, type ControllerResult, type RuntimeMessage, type SpeechChunk,
} from './messages.js';
import { ContactLog, type Permissions, type Touch } from './policy.js';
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
  readonly onResult?: (result: ControllerResult) => void;
  /** Without it the controller may direct her and learns nothing of the person. */
  readonly allows?: Permissions;
  /** Plays what the controller streams for a line; false when no line waits for sound. While there is none, a controller is offered captions only. */
  readonly speech?: () => { readonly receive: (chunk: SpeechChunk) => boolean } | null;
  /** What touches her in this step, or null while nobody can, which ends every touch at once. Only asked while the person shares it. */
  readonly touches?: () => readonly Touch[] | null;
}

/** What one side may ask of the other. Times in milliseconds. */
const HANDSHAKE_MS = 5000;
/** Messages a second; pieces of sound are counted for themselves. */
const RATE = { control: 30, audio: 20 } as const;
/** How often she is asked whether she can do something else than before. */
const LOOK_MS = 250;
/** No action has this name, so the scheduler refuses it, and the id counts as used. */
const NO_ACTION = 'unavailable';
/** More bytes than this on the way, and the rest waits here. */
const PAUSE_BYTES = 64 * 1024;
const QUEUE = { records: 128, bytes: 256 * 1024 } as const;
const WHY: Readonly<Record<CloseCode | 1000, string>> = { 1000: 'closed', 1002: 'protocol error', 1008: 'limit exceeded', 1009: 'message too large' };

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
  private readonly arrivals: Readonly<Record<keyof typeof RATE, number[]>> = { control: [], audio: [] };
  private allowed: Permissions;
  /** What the controller was told last that she can do, and the same with her targets as text. */
  private told: Abilities | null = null;
  private known = '';
  private looked = 0;
  /** Ids of lines, and of commands that the scheduler never saw, with the true reason. */
  private readonly lines = new Set<string>();
  private readonly refused = new Map<string, 'denied' | 'audioUnavailable'>();
  private readonly contacts = new ContactLog();
  private readonly speech: BridgeOptions['speech'];
  private readonly touches: BridgeOptions['touches'];
  private why: string | null = null;
  private waiting: { readonly message: RuntimeMessage; readonly bytes: number }[] = [];

  constructor(private readonly scheduler: ActionScheduler, private readonly channel: TextChannel, {
    token, now, session = freshSession(), onResult, allows = { commands: true, text: false, contact: false }, speech, touches,
  }: BridgeOptions) {
    this.now = now;
    this.id = session;
    this.began = now();
    this.allowed = allows;
    this.speech = speech;
    this.touches = touches;
    this.actions = scheduler.connect((heard) => {
      const { id, tick, status } = heard;
      const why = this.refused.get(id);
      this.refused.delete(id);
      const result: ControllerResult = why && status === 'rejected' && heard.reason === 'unsupported' ? { id, tick, status, reason: why } : heard;
      if (status !== 'accepted' && status !== 'running') this.lines.delete(id);
      this.send({ kind: 'result', body: result });
      onResult?.(result);
    }, { outside: true });
    channel.onClose(() => { this.end(); });
    channel.onMessage((data) => { this.receive(data); });
    this.send({ kind: 'hello', body: { token } });
  }

  get phase(): 'greeting' | 'ready' | 'closed' { return this.stage; }

  /** Why it ended, in plain words, or null. */
  get ending(): string | null { return this.why; }

  /**
   * Call it after each step: it sends what had to wait, tells when she can do something else than before, and ends a
   * greeting nobody answers.
   */
  tend(): void {
    const now = this.now();
    if (this.stage === 'greeting' && now - this.began >= HANDSHAKE_MS) { this.end(1008); return; }
    if (this.stage === 'ready') {
      if (now - this.looked >= LOOK_MS) {
        this.looked = now;
        if (this.sight() !== this.known) this.announce();
      }
      if (this.allowed.contact && this.touches) {
        const [touches, tick] = [this.touches(), () => this.actions.state().tick];
        for (const event of touches ? this.contacts.advance(touches, tick) : this.contacts.flush(tick)) this.send({ kind: 'contact', body: event });
      }
    }
    this.flush();
  }

  /** Tells the controller at once what she can do. `tend` does so too when it has changed. */
  announce(): void {
    if (this.stage !== 'ready') return;
    this.known = this.sight();
    const ready = { capabilities: this.abilities, state: this.actions.state(), shares: SHARES.filter(share => this.allowed[share]) };
    const capabilities = fitAbilities(ready);
    // She and her room have more to name than one message holds.
    if (!capabilities) { this.end(1009); return; }
    this.told = capabilities;
    this.send({ kind: 'ready', body: { ...ready, capabilities } });
  }

  /** The person gives a permission or takes it back. What rested on it ends, and what was not sent yet stays here. */
  allow(what: keyof Permissions, on: boolean): void {
    if (this.stage === 'closed' || this.allowed[what] === on) return;
    this.allowed = { ...this.allowed, [what]: on };
    if (!on) {
      const kind = ({ commands: null, text: 'input', contact: 'contact' } as const)[what];
      this.waiting = this.waiting.filter(({ message }) => message.kind !== kind);
      if (what === 'contact') this.contacts.forget();
      if (what === 'commands') for (const id of this.actions.state().active) this.actions.cancel(id);
    }
    if (what !== 'commands') this.announce();
  }

  /** Sends what the person wrote and submitted. False when it may not be sent, is empty or is too long. */
  tell(text: string): boolean {
    if (this.stage !== 'ready' || !this.allowed.text || text.trim() === '' || [...text].length > LIMITS.textPoints) return false;
    this.send({ kind: 'input', body: { text } });
    return true;
  }

  /** The person disconnects it. */
  close(): void { this.end(1000); }

  private receive(data: unknown): void {
    if (this.stage === 'closed') return;
    const frame = parseFrame(data, this.id, this.heard + 1);
    if (!frame.ok) { this.end(frame.code); return; }
    this.heard += 1;
    const { message } = frame;
    if (this.flooded(message.kind === 'audio' ? 'audio' : 'control')) { this.end(1008); return; }
    if (this.stage === 'greeting' ? message.kind !== 'welcome' : message.kind === 'welcome') { this.end(1002); return; }
    const refSeq = this.heard;
    const reason = this.obey(message);
    if (reason) this.send({ kind: 'problem', body: { refSeq, reason } });
  }

  /** Null, or why nothing came of it. */
  private obey(message: ControllerMessage): 'invalid' | 'denied' | null {
    switch (message.kind) {
      case 'welcome':
        this.stage = 'ready';
        this.looked = this.now();
        this.announce();
        return null;
      case 'command': return this.submit(message.body) ? null : 'invalid';
      case 'cancel': return this.actions.cancel(message.id) ? null : 'invalid';
      case 'audio': {
        if (!this.allowed.commands) return 'denied';
        const { id, chunk } = message;
        // Only one line has her voice, so the one that sounds is this one.
        const current = this.lines.has(id) && this.actions.state().active.includes(id);
        return current && this.speech?.()?.receive(chunk) ? null : 'invalid';
      }
      case 'getState':
        // Several questions that wait together get one answer, the newest.
        this.waiting = this.waiting.filter(({ message: { kind } }) => kind !== 'state');
        this.send({ kind: 'state', body: this.actions.state() });
        return null;
      case 'malformed': return 'invalid';
    }
  }

  private submit(body: Readonly<Record<string, unknown>>): boolean {
    const parsed = parseCommand(body);
    if (parsed.kind !== 'command') return this.actions.submit(body);
    const { command } = parsed;
    const { commands } = this.allowed;
    if (!commands || !this.advertised(command)) {
      const taken = this.actions.submit({ id: command.id, action: NO_ACTION });
      const why = !commands ? 'denied' : command.action === 'say' ? 'audioUnavailable' : null;
      if (taken && why) this.refused.set(command.id, why);
      return taken;
    }
    const taken = this.actions.submit(body);
    if (taken && command.action === 'say' && command.mode === 'sound') this.lines.add(command.id);
    return taken;
  }

  /** What she can do for a controller, whose lines need somebody to play what it streams. */
  private get abilities(): Abilities {
    const { abilities } = this.scheduler;
    return this.speech?.() ? abilities : { ...abilities, say: abilities.say.filter(mode => mode !== 'sound') };
  }

  /** Names that did not fit into `ready` are not to be used, although she knows them. */
  private advertised(command: Command): boolean {
    const { expressions = [], gestures = [] } = this.told ?? {};
    if (command.action === 'express') return expressions.includes(command.name);
    if (command.action === 'say' && command.mode === 'sound') return this.abilities.say.includes('sound');
    return command.action !== 'gesture' || gestures.some(({ name }) => name === command.name);
  }

  /** What `ready` would say, apart from what changes all the time. It hears too when she takes commands again. */
  private sight(): string {
    const { anchors, stopped } = this.actions.state();
    return JSON.stringify([this.abilities, anchors, stopped]);
  }

  private flooded(kind: keyof typeof RATE): boolean {
    const now = this.now();
    const arrivals = this.arrivals[kind];
    while (arrivals.length > 0 && now - arrivals[0]! >= 1000) arrivals.shift();
    return arrivals.push(now) > RATE[kind];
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
    this.why = code === undefined ? 'connection lost' : WHY[code];
    this.lines.clear();
    this.contacts.forget();
    this.actions.close();
    if (code === undefined) return;
    try { this.channel.close(code, WHY[code]); } catch { /* It was closing by itself. */ }
  }
}
