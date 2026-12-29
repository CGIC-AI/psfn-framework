import type {
  HubToClientMessage,
  RuntimeIdentity,
  RuntimePlaceIdentity,
  SatelliteCapabilities,
} from '../protocol/events.js';
import type { ShardDirectoryEntry } from '../../../../src/shared/contracts/shard-directory.js';

/**
 * When a page wants to hear her: every reply; only the answers in a spoken conversation, from
 * microphone-on until the last words are answered; or none, muted or without an audio device.
 */
export type SpeechWanted = 'always' | 'conversation' | 'never';

export type SatelliteHubConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'ready'
  | 'closing'
  | 'closed'
  | 'error';

export interface SatelliteHubSession {
  sessionId?: string;
  channelId?: string;
  deviceId?: string;
  deviceName?: string;
  satelliteId?: string;
  satelliteName?: string;
  place?: RuntimePlaceIdentity;
  audioFormat?: string;
  capabilities?: SatelliteCapabilities;
  eventCapabilities?: readonly string[];
  shards?: readonly ShardDirectoryEntry[];
  activeShardId?: string;
  canListShards?: boolean;
  /** Gateway transport only: she can look at what a page shows her. */
  takesViews?: boolean;
  takesFiles?: boolean;
  identity?: RuntimeIdentity;
}

export interface SatelliteHubSnapshot {
  state: SatelliteHubConnectionState;
  ready: boolean;
  url: string;
  session: SatelliteHubSession;
}

export interface SatelliteHubStateEvent {
  previous: SatelliteHubConnectionState;
  current: SatelliteHubConnectionState;
}

export interface SatelliteHubInboundEvent {
  message: HubToClientMessage;
}

export interface SatelliteHubErrorEvent {
  message: string;
  recoverable: boolean;
  /** The account is linked to no contact here. The connection is as good as before. */
  scope?: 'contact';
  cause?: unknown;
}

/** Authorized durable main-thread transcript read from the gateway, oldest first. */
export interface SatelliteHubThreadHistoryEvent {
  messages: ReadonlyArray<Readonly<{
    role: 'user' | 'assistant';
    content: string;
    createdAt: number;
    /** The companion is not done with this message; its reply may still come. */
    pending?: true;
  }>>;
}

export interface SatelliteHubClientEventMap {
  state: SatelliteHubStateEvent;
  history: SatelliteHubThreadHistoryEvent;
  inbound: SatelliteHubInboundEvent;
  session: SatelliteHubSession;
  error: SatelliteHubErrorEvent;
}

export type SatelliteHubUnsubscribe = () => void;

export interface SatelliteHubWebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
  on?: (type: string, listener: (...args: unknown[]) => void) => void;
  off?: (type: string, listener: (...args: unknown[]) => void) => void;
}

export type SatelliteHubWebSocketFactory = (
  url: string,
  protocols?: string | string[],
) => SatelliteHubWebSocketLike;
