import type { IncomingMessage, ServerResponse } from 'node:http';
import { FleetAuthorizationDeniedError } from './fleet-authorization-context.js';
import {
  serializeFleetPortalProjection,
  type FleetPortalProjection,
} from './fleet-portal-projection.js';
import type { FleetGardenUiAssetsPort } from './fleet-garden-ui-assets.js';

export const FLEET_PORTAL_PATH = '/fleet';
export const FLEET_PORTAL_ASSET_PREFIX = '/fleet/_app/';
export const FLEET_SHARED_ASSET_PREFIX = '/_app/';
export const FLEET_PORTAL_API_PATH = '/v1/fleet/portal';

/** What the fleet page keeps in its own address: the view, and the period of its cost table. */
const PORTAL_PAGE_QUERY: ReadonlySet<string> = new Set(['view', 'range', 'timezone', 'bucket', 'since', 'until']);

const PORTAL_HTTP_POLICY = Object.freeze({
  jsonCsp: "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  reauthenticationDenials: new Set<string>([
    'session_absent',
    'session_ambiguous',
    'session_revoked',
    'session_replaced',
    'session_expired',
    'session_authn_stale',
    'session_authz_stale',
    'session_epoch_stale',
    'authority_generation_stale',
  ]),
});

export interface FleetPortalProjectionPort {
  resolve(input: unknown): Promise<FleetPortalProjection>;
  /**
   * Unconditional full-manifest projection for the configured ADMIN_TOKEN
   * door. Optional: a projection without it fails the admin-token portal
   * closed with an unavailable response instead of guessing a session scope.
   */
  resolveAdminToken?(): Promise<FleetPortalProjection>;
}

interface FleetPortalRouteRequest {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  /** SSO session identity; absent when the request authenticated with ADMIN_TOKEN. */
  readonly sessionToken?: string;
  /** True when the request carried the configured ADMIN_TOKEN (bearer or cookie). */
  readonly adminToken?: boolean;
  readonly rawPath: string;
  readonly rawQuery: string;
}

function strictHeaders(contentType: string, contentLength: number): Record<string, string> {
  return {
    'Cache-Control': 'no-store',
    'Content-Length': String(contentLength),
    'Content-Type': contentType,
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    Expires: '0',
    'Permissions-Policy': 'camera=(), display-capture=(), geolocation=(), microphone=()',
    Pragma: 'no-cache',
    'Referrer-Policy': 'no-referrer',
    Vary: 'Cookie',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  };
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  response.writeHead(status, {
    ...strictHeaders('application/json; charset=utf-8', body.byteLength),
    'Content-Security-Policy': PORTAL_HTTP_POLICY.jsonCsp,
  });
  response.end(body);
}

function sendNotFound(response: ServerResponse): void {
  sendJson(response, 404, { error: { type: 'not_found' } });
}

function sendLoginRedirect(response: ServerResponse): void {
  response.writeHead(303, {
    ...strictHeaders('text/plain; charset=utf-8', 0),
    'Content-Security-Policy': PORTAL_HTTP_POLICY.jsonCsp,
    Location: '/fleet/login',
  });
  response.end();
}

export class GatewayFleetPortalHttpRoutes {
  constructor(private readonly options: {
    readonly projection: FleetPortalProjectionPort;
    readonly ui: FleetGardenUiAssetsPort;
  }) {}

  matches(rawPath: string): boolean {
    return rawPath === FLEET_PORTAL_PATH
      || rawPath === `${FLEET_PORTAL_PATH}/`
      || rawPath === FLEET_PORTAL_API_PATH
      || rawPath.startsWith(FLEET_PORTAL_ASSET_PREFIX)
      || rawPath.startsWith(FLEET_SHARED_ASSET_PREFIX);
  }

  sendUnauthenticated(response: ServerResponse): void {
    sendJson(response, 401, { error: { type: 'fleet_portal_denied' } });
  }

  async handle(input: FleetPortalRouteRequest): Promise<void> {
    const isPage = input.rawPath === FLEET_PORTAL_PATH
      || input.rawPath === `${FLEET_PORTAL_PATH}/`;
    const isApi = input.rawPath === FLEET_PORTAL_API_PATH;
    const isAsset = input.rawPath.startsWith(FLEET_PORTAL_ASSET_PREFIX)
      || input.rawPath.startsWith(FLEET_SHARED_ASSET_PREFIX);
    if ((input.request.method !== 'GET' && input.request.method !== 'HEAD')
      || (input.rawQuery !== ''
        && !(isPage && [...new URLSearchParams(input.rawQuery).keys()].every(name => PORTAL_PAGE_QUERY.has(name))))
      || (!isPage && !isApi && !isAsset)
      || ((isApi || isPage) && input.request.method !== 'GET')) {
      sendNotFound(input.response);
      return;
    }
    if (isAsset) {
      this.options.ui.serveAsset(input.rawPath, input.request, input.response);
      return;
    }
    try {
      const projection = await this.resolveProjection(input);
      if (isApi) {
        const body = serializeFleetPortalProjection(projection);
        input.response.writeHead(200, {
          ...strictHeaders('application/json; charset=utf-8', body.byteLength),
          'Content-Security-Policy': PORTAL_HTTP_POLICY.jsonCsp,
        });
        input.response.end(body);
        return;
      }
      if (!this.options.ui.isEnabled()) {
        sendJson(input.response, 503, { error: { type: 'fleet_portal_unavailable' } });
        return;
      }
      this.options.ui.servePage(input.request, input.response);
    } catch (error) {
      if (error instanceof FleetAuthorizationDeniedError) {
        if (error.code === 'authorization_store_error') {
          sendJson(input.response, 503, { error: { type: 'fleet_portal_unavailable' } });
        } else if (PORTAL_HTTP_POLICY.reauthenticationDenials.has(error.code)) {
          if (isApi) this.sendUnauthenticated(input.response);
          else sendLoginRedirect(input.response);
        } else {
          sendJson(input.response, 403, { error: { type: 'fleet_portal_denied' } });
        }
        return;
      }
      sendJson(input.response, 503, { error: { type: 'fleet_portal_unavailable' } });
    }
  }

  private async resolveProjection(
    input: FleetPortalRouteRequest,
  ): Promise<FleetPortalProjection> {
    if (input.adminToken === true) {
      const resolveAdminToken = this.options.projection.resolveAdminToken;
      if (!resolveAdminToken) {
        throw new Error('Fleet portal projection cannot serve the admin-token door');
      }
      return await resolveAdminToken.call(this.options.projection);
    }
    if (!input.sessionToken) {
      throw new FleetAuthorizationDeniedError('session_absent');
    }
    return await this.options.projection.resolve({
      sessionToken: input.sessionToken,
    });
  }
}
