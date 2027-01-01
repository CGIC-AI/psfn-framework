import { ControllerBridge, type BridgeOptions, type TextChannel } from './bridge.js';
import { checkAddress, type AddressRefusal, type Permissions } from './policy.js';
import type { ActionScheduler } from './scheduler.js';

/** An open WebSocket as a channel for a controller. Opening it, and asking the person first, is up to the page. */
export function socketChannel(socket: WebSocket): TextChannel {
  return {
    send(text) { socket.send(text); },
    onMessage(listener) { socket.addEventListener('message', (event) => { listener(event.data); }); },
    onClose(listener) { socket.addEventListener('close', () => { listener(); }); },
    // A page may close with 1000 or with a number of its own, so 1002 becomes 4002.
    close(code, reason) { socket.close(code === 1000 ? code : code + 3000, reason); },
    get backlog() { return socket.bufferedAmount; },
  };
}

/** What the person decided on. The token comes from the controller, works once and is forgotten as soon as it is sent. */
export interface ControllerChoice { readonly address: string; readonly token: string; readonly allows: Permissions }

export interface ControllerLinkOptions extends Pick<BridgeOptions, 'onResult' | 'speech' | 'touches'> {
  /** Every `wss` address the person may choose. */
  readonly addresses: readonly string[];
  /** The origin of the page, for tests. */
  readonly page?: string;
  readonly open?: (address: string) => WebSocket;
}

/** Milliseconds for the connection to come about. */
const OPENING_MS = 5000;
const TOKEN = /^[\x21-\x7E]{1,256}$/u;

/**
 * The one connection to a controller outside the page. There is none until the person asks for it, a new one ends the
 * one before with everything it had under way, and a lost one is not opened again by itself.
 */
export class ControllerLink {
  private socket: WebSocket | null = null;
  private bridge: ControllerBridge | null = null;
  private url: URL | null = null;
  private allows: Permissions = { commands: false, text: false, contact: false };
  private began = 0;
  private why: string | null = null;

  constructor(private readonly scheduler: ActionScheduler, private readonly options: ControllerLinkOptions) {}

  get phase(): 'off' | 'opening' | 'greeting' | 'ready' {
    const phase = this.bridge?.phase ?? (this.socket ? 'opening' : 'off');
    return phase === 'closed' ? 'off' : phase;
  }

  /** Where the controller is, to show it to the person, or null. */
  get destination(): string | null { return this.phase === 'off' ? null : this.url!.href; }

  /** Why the last connection ended, in plain words, or null. */
  get ending(): string | null { return this.bridge?.ending ?? this.why; }

  /** Call it when the person has said so. Null, or why it cannot be. */
  connect({ address, token, allows }: ControllerChoice): AddressRefusal | 'token' | null {
    this.disconnect();
    const { addresses, page = location.origin, open = (at: string) => new WebSocket(at), onResult, speech, touches } = this.options;
    const url = checkAddress(address, page, addresses);
    if (typeof url === 'string') return url;
    if (!TOKEN.test(token)) return 'token';
    const socket = open(url.href);
    Object.assign(this, { socket, url, allows, bridge: null, why: null, began: performance.now() });
    socket.addEventListener('open', () => {
      if (this.socket !== socket) return;
      this.bridge = new ControllerBridge(this.scheduler, socketChannel(socket), { token, allows: this.allows, now: () => performance.now(), onResult, speech, touches });
    }, { once: true });
    socket.addEventListener('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.why = 'connection lost';
    }, { once: true });
    return null;
  }

  disconnect(): void { this.leave('closed'); }

  /** Call it after each step. */
  tend(): void {
    if (this.phase === 'opening' && performance.now() - this.began >= OPENING_MS) this.leave('no answer');
    this.bridge?.tend();
  }

  /** The person gives a permission or takes it back, for this connection. */
  allow(what: keyof Permissions, on: boolean): void {
    this.allows = { ...this.allows, [what]: on };
    this.bridge?.allow(what, on);
  }

  /** Sends what the person wrote and submitted. False when it stays here. */
  tell(text: string): boolean { return this.bridge?.tell(text) ?? false; }

  private leave(why: string): void {
    const { socket } = this;
    this.socket = null;
    if (!socket) return;
    this.why = why;
    if (this.bridge) this.bridge.close();
    else socket.close();
  }
}
