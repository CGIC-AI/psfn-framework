import { createHash } from 'node:crypto';

export interface GardenBrowserOrigin {
  publicOrigin?: string;
  /** The gateway answers the companion's browser socket on the origin of these pages. */
  behindGateway?: boolean;
}

/** Hash the static Svelte bootstrap instead of allowing arbitrary inline scripts. */
export function gardenBrowserCsp(html = '', publicOrigin?: string, presence = false): string {
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map(match => `'sha256-${createHash('sha256').update(match[1]!).digest('base64')}'`);
  return [
    "default-src 'self'", ["script-src 'self'", ...scripts, ...(presence ? ["'wasm-unsafe-eval'"] : [])].join(' '),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    `connect-src 'self'${publicOrigin ? ` ${publicOrigin.replace(/^https:/, 'wss:')}` : ''}${presence ? ' blob:' : ''}`,
    "object-src 'none'",
    "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * The headers one Garden document takes to the browser. A page keeps the policy
 * it was loaded with, and a 304 does not replace it, so a document is never stored.
 *
 * Only Presence decodes the companion's model (WebAssembly, blob addresses) and
 * can request the microphone and camera, and only behind the gateway, where her socket is on the same origin.
 */
export function gardenDocumentHeaders(
  path: string,
  html: string,
  { publicOrigin, behindGateway }: GardenBrowserOrigin,
): Record<string, string> {
  const presence = behindGateway === true && path === '/presence';
  return {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': gardenBrowserCsp(html, publicOrigin, presence),
    'Permissions-Policy': `camera=${presence ? '(self)' : '()'}, display-capture=(), geolocation=(), microphone=${presence ? '(self)' : '()'}`,
  };
}
