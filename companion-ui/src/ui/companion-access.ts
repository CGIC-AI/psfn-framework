import type { FleetSessionStatus } from '../lib/fleet-session.js';
import type { HubStreamState } from '../lib/stream/hub-stream.js';

export type AccessState = FleetSessionStatus
  | Readonly<{ state: 'loading' | 'offline' }>;

export function websocketPath(access: AccessState): string | undefined {
  return access.state === 'signed_in' ? access.websocketPath : undefined;
}

export function getConnectionTone(connection: HubStreamState['connection'], connecting: boolean): 'good' | 'wait' | 'bad' {
  if (connecting || connection === 'connecting') return 'wait';
  if (connection === 'ready' || connection === 'connected') return 'good';
  if (connection === 'failed' || connection === 'disconnected') return 'bad';
  return 'wait';
}
