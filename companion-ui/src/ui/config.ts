const COMPANION_UI_PREFIX = '/companion-ui/';
export const HUD_PATH = '/companion-ui/hud';

export interface CompanionUiRuntimeConfig {
  readonly origin: string;
  readonly sessionStatusPath: '/v1/fleet-auth/session/status';
  /** The fleet sign-in landing offers every configured door: key, and SSO when enabled. */
  readonly loginPath: '/fleet/login/companion-ui' | '/fleet/login/companion-hud';
}

export function readCompanionUiRuntimeConfig(
  location: Pick<Location, 'hostname' | 'origin' | 'pathname' | 'protocol'> = window.location,
): CompanionUiRuntimeConfig {
  const localDevelopment = (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
    && location.protocol === 'http:';
  if ((!localDevelopment && location.protocol !== 'https:')
    || !location.pathname.startsWith(COMPANION_UI_PREFIX)
    || new URL(location.origin).origin !== location.origin) {
    throw new Error('Companion UI must run at the canonical same-origin /companion-ui/ HTTPS path');
  }
  return Object.freeze({
    origin: location.origin,
    sessionStatusPath: '/v1/fleet-auth/session/status',
    loginPath: location.pathname === HUD_PATH ? '/fleet/login/companion-hud' : '/fleet/login/companion-ui',
  });
}

export function resolveCompanionUiWebSocketUrl(
  websocketPath: string,
  location: Pick<Location, 'host' | 'hostname' | 'protocol'> = window.location,
): string {
  if (!/^\/companion-ui\/companions\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/ws$/u
    .test(websocketPath)) {
    throw new Error('Companion UI WebSocket path is not an exact server-issued path');
  }
  const localDevelopment = (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
    && location.protocol === 'http:';
  if (!localDevelopment && location.protocol !== 'https:') {
    throw new Error('Companion UI WebSocket requires the canonical HTTPS origin');
  }
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${websocketPath}`;
}
