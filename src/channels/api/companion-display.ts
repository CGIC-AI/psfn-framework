import { WebSocket, type ClientOptions, type RawData } from 'ws';
import { createCompanionDisplayIdentityResolver, type CompanionDisplayRosterEntry } from '../../shared/companion-display-identity.js';
import { BoundedWebSocketOutput, WEBSOCKET_OUTPUT_LIMITS } from '../../shared/net/bounded-websocket-output.js';
import { hasExactKeys, isRecord } from '../../shared/utils/types.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';

/** The phone never gets to choose where the gateway dials. */
export function companionDisplayOrigin(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (!URL.canParse(value) || new URL(value).origin !== value || !value.startsWith('https://')) {
    throw new Error('COMPANION_UI_DISPLAY_ORIGIN must be one exact HTTPS origin');
  }
  return value;
}

export interface CompanionDisplayConfig {
  readonly origin: string;
  readonly roster: readonly CompanionDisplayRosterEntry[];
  readonly connect?: (url: string, options: ClientOptions) => WebSocket;
}

interface DisplayAuthority {
  readonly companionId: CompanionId;
  readonly principalId: string;
  readonly sessionRecordId?: string;
  readonly refresh?: () => Promise<void>;
  readonly attach: (socket: WebSocket) => void;
}

type DisplayStatus =
  | { type: 'idle' | 'opening' | 'error' }
  | { type: 'code'; code: string; expiresAt: number }
  | { type: 'match'; match: string; expiresAt: number }
  | { type: 'linked'; expiresAt: number };

interface Bridge {
  output: BoundedWebSocketOutput;
  sentArt: boolean;
  approving: boolean;
  confirmed: boolean;
  approved: boolean;
  timer?: NodeJS.Timeout;
}

interface DisplaySlot {
  readonly key: string;
  readonly authority: DisplayAuthority;
  readonly controls: Set<BoundedWebSocketOutput>;
  status: DisplayStatus;
  bridge?: Bridge;
}

function parseControl(data: RawData, prefix: string): Record<string, unknown> | undefined {
  if (!Buffer.isBuffer(data) || data.byteLength > WEBSOCKET_OUTPUT_LIMITS.maxFrameBytes) return;
  const text = data.toString('utf8');
  if (!text.startsWith(prefix)) return;
  try {
    const message: unknown = JSON.parse(text.slice(prefix.length));
    if (isRecord(message)) return message;
  } catch {
    return;
  }
}

/** Hard bounds of the relay wire protocol. A peer cannot extend a grant by sending a later date. */
const PAIRING_MS = 120_000;
const DISPLAY_MS = 1_800_000;

/**
 * A tab is only a controller. An approved link lives for the original authority
 * and companion, including while the phone is asleep. Only the gateway holds
 * the browser's credentials. The relay receives presentation data and, after
 * confirmation, the display subset of an ordinary Companion UI socket.
 */
export class CompanionDisplayLinks {
  private readonly slots = new Map<string, DisplaySlot>();
  private readonly names = new Map<string, string>();
  private readonly url: string;
  private count = 0;

  constructor(
    private readonly config: CompanionDisplayConfig,
    private readonly canonicalOrigin: string,
    private readonly authorityPollMs: number,
    private readonly hasCapacity: () => boolean,
    private readonly keepaliveMs = authorityPollMs,
  ) {
    const origin = companionDisplayOrigin(config.origin);
    if (!origin) throw new Error('Companion display origin missing');
    this.url = 'wss://' + new URL(origin).host + '/bridge';
    const roster = createCompanionDisplayIdentityResolver(config.roster);
    for (const { companionId } of config.roster) {
      this.names.set(companionId, roster.resolve(companionId).displayLabel);
    }
  }

  has(companionId: string): boolean { return this.names.has(companionId); }

  /** Approved bridges are counted by the regular socket adapter. */
  get connections(): number { return this.count; }

  control(socket: WebSocket, authority: DisplayAuthority): void {
    const key = JSON.stringify([authority.companionId, authority.principalId, authority.sessionRecordId]);
    const slot: DisplaySlot = this.slots.get(key) ?? { key, authority, controls: new Set(), status: { type: 'idle' } };
    this.slots.set(key, slot);
    const output = new BoundedWebSocketOutput(socket);
    this.count++;
    slot.controls.add(output);
    const deny = (): void => output.close(4403, 'invalid display request');
    let checking = false;
    const watch = authority.refresh ? setInterval(() => {
      if (checking) return this.revoke(slot);
      checking = true;
      void authority.refresh!().then(() => { checking = false; }, () => this.revoke(slot));
    }, this.authorityPollMs).unref() : undefined;
    // Keep an idle code page alive across proxy timeouts. Losing the page
    // removes only this controller, never a confirmed bridge.
    let missed = 0;
    const keepalive = setInterval(() => {
      if (missed >= 2) return output.close(1000, 'controller inactive');
      missed++;
      output.ping();
    }, this.keepaliveMs).unref();
    socket.on('pong', () => { missed = 0; });
    socket.on('ping', data => output.pong(data));
    socket.on('error', deny);
    socket.once('close', () => {
      clearInterval(watch);
      clearInterval(keepalive);
      output.closed();
      this.count--;
      slot.controls.delete(output);
      if (!slot.controls.size && !slot.bridge?.approving && !slot.bridge?.approved) this.end(slot, 'idle');
    });
    socket.on('message', (data, binary) => {
      if (socket.readyState !== WebSocket.OPEN || this.slots.get(key) !== slot) return;
      const bridge = slot.bridge;
      if (binary) {
        if (!bridge || bridge.approving || bridge.sentArt || slot.status.type !== 'match') return deny();
        bridge.sentArt = true;
        bridge.output.send(data, { binary: true });
        return;
      }
      const command = parseControl(data, '');
      if (command?.type === 'stop' && hasExactKeys(command, ['type'])) return this.end(slot, 'idle');
      if (command?.type === 'start' && hasExactKeys(command, ['type']) && !bridge) return this.start(slot);
      if (command?.type === 'confirm' && hasExactKeys(command, ['type', 'match'])
        && bridge && !bridge.approving && slot.status.type === 'match'
        && command.match === slot.status.match && Date.now() < slot.status.expiresAt) {
        // The confirmation survives the tab closing while its authority is rechecked.
        bridge.approving = true;
        void this.confirm(slot, bridge);
        return;
      }
      deny();
    });
    output.send(JSON.stringify(slot.status));
  }

  /** The deployment key has no server-side SSO row, so its logout ends its links explicitly. */
  signOutOperator(): void {
    for (const slot of this.slots.values()) if (!slot.authority.sessionRecordId) this.revoke(slot);
  }

  stop(): void {
    for (const slot of this.slots.values()) this.revoke(slot);
  }

  private revoke(slot: DisplaySlot): void {
    if (this.slots.get(slot.key) !== slot) return;
    this.end(slot, 'idle');
    for (const control of slot.controls) control.close(4401, 'authority changed');
    this.slots.delete(slot.key);
  }

  private show(slot: DisplaySlot, status: DisplayStatus): void {
    slot.status = status;
    for (const control of slot.controls) control.send(JSON.stringify(status));
  }

  private end(slot: DisplaySlot, type: 'idle' | 'error'): void {
    const bridge = slot.bridge;
    slot.bridge = undefined;
    if (bridge) {
      clearTimeout(bridge.timer);
      bridge.output.close(1000, 'display ended');
    }
    this.show(slot, { type });
    if (!slot.controls.size && this.slots.get(slot.key) === slot) this.slots.delete(slot.key);
  }

  private async confirm(slot: DisplaySlot, bridge: Bridge): Promise<void> {
    const { authority } = slot;
    try {
      await authority.refresh?.();
    } catch {
      this.revoke(slot);
      return;
    }
    if (bridge !== slot.bridge || slot.status.type !== 'match') return;
    if (Date.now() >= slot.status.expiresAt) return this.end(slot, 'idle');
    bridge.confirmed = true;
    bridge.output.send('!' + JSON.stringify({
      type: 'confirm', match: slot.status.match, companionId: authority.companionId,
      displayName: this.names.get(authority.companionId), provider: authority.sessionRecordId ? 'discord' : 'admin_token',
    }));
  }

  private start(slot: DisplaySlot): void {
    if (!this.hasCapacity()) return this.end(slot, 'error');
    this.show(slot, { type: 'opening' });
    const dial = this.config.connect ?? ((url, options) => new WebSocket(url, options));
    let socket: WebSocket;
    try {
      socket = dial(this.url, {
        origin: this.canonicalOrigin,
        followRedirects: false,
        perMessageDeflate: false,
        autoPong: false,
        maxPayload: WEBSOCKET_OUTPUT_LIMITS.maxPayloadBytes,
        handshakeTimeout: WEBSOCKET_OUTPUT_LIMITS.writeTimeoutMs,
      });
    } catch {
      this.end(slot, 'error');
      return;
    }
    const output = new BoundedWebSocketOutput(socket);
    const bridge: Bridge = { output, sentArt: false, approving: false, confirmed: false, approved: false };
    slot.bridge = bridge;
    this.count++;
    const until = (expiresAt: number): void => {
      clearTimeout(bridge.timer);
      bridge.timer = setTimeout(() => this.end(slot, 'idle'), expiresAt - Date.now()).unref();
    };
    const fail = (): void => { if (slot.bridge === bridge) this.end(slot, 'error'); };
    const pong = (data: Buffer): void => { output.pong(data); };
    const handshake = (data: RawData, binary: boolean): void => {
      if (slot.bridge !== bridge) return;
      const message = binary ? undefined : parseControl(data, '!');
      const { expiresAt } = message ?? {};
      if (!message || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
        return fail();
      }
      if (slot.status.type === 'opening' && message.type === 'code'
        && typeof message.code === 'string' && /^\d{6}$/u.test(message.code)) {
        const expiry = Math.min(expiresAt, Date.now() + PAIRING_MS);
        until(expiry);
        return this.show(slot, { type: 'code', code: message.code, expiresAt: expiry });
      }
      if (slot.status.type === 'code' && message.type === 'match'
        && typeof message.match === 'string' && /^\d{4}$/u.test(message.match)) {
        const expiry = Math.min(expiresAt, slot.status.expiresAt);
        until(expiry);
        return this.show(slot, { type: 'match', match: message.match, expiresAt: expiry });
      }
      if (slot.status.type !== 'match' || !bridge.confirmed || message.type !== 'linked'
        || Date.now() >= slot.status.expiresAt) return fail();
      const expiry = Math.min(expiresAt, Date.now() + DISPLAY_MS);
      until(expiry);
      socket.off('message', handshake);
      socket.off('ping', pong);
      bridge.approved = true;
      this.count--;
      slot.authority.attach(socket);
      this.show(slot, { type: 'linked', expiresAt: expiry });
    };
    until(Date.now() + WEBSOCKET_OUTPUT_LIMITS.writeTimeoutMs);
    socket.on('ping', pong);
    socket.on('message', handshake);
    socket.once('error', fail);
    socket.once('close', code => {
      if (!bridge.approved) this.count--;
      output.closed();
      if (slot.bridge === bridge) this.end(slot, code === 1000 ? 'idle' : 'error');
    });
  }
}
