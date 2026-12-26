import type { UrlPolicyConfig } from '../../boundary/gateway/url-policy.js';
import { inferRasterContentTypeFromBytes } from '../../shared/utils/raster-signature.js';
import { fetchRemoteResource } from '../../channels/backplane/safe-remote-fetch.js';
import { WEB_FETCH_TIMEOUT_MS } from '../../system/security/policy-constants.js';
import type { ImageRuntimeConfig } from './types.js';
import {
  DEFAULT_REMOTE_IMAGE_MAX_BYTES,
  decodeInlineImageDataUrl,
  normalizeContentType,
  normalizeSupportedRasterImageContentType,
  type RemoteImageBinary,
} from './inline-image.js';

function resolveUrlPolicyConfig(config: ImageRuntimeConfig): UrlPolicyConfig {
  return {
    allowHttp: config.webFetchAllowHttp === true,
    domainAllowlist: config.webFetchDomainAllowlist,
    allowInternalNetwork: config.webFetchAllowInternalNetwork === true,
  };
}

async function fetchValidatedBinary(
  url: string,
  config: ImageRuntimeConfig,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<RemoteImageBinary> {
  const response = await fetchRemoteResource(url, {
    maxBytes: DEFAULT_REMOTE_IMAGE_MAX_BYTES,
    timeoutMs: WEB_FETCH_TIMEOUT_MS,
    urlPolicy: resolveUrlPolicyConfig(config),
    dnsResolver: config.webFetchDnsResolver,
    fetchImpl,
    signal,
  });
  if (!response.ok) {
    throw new Error(`Failed to download image input (${response.status})`);
  }
  const contentType = normalizeContentType(response.contentType);
  if (!contentType.startsWith('image/')) {
    throw new Error('Remote image fetch returned a non-image content type');
  }
  if (!normalizeSupportedRasterImageContentType(contentType)) {
    throw new Error('Remote image fetch returned an unsupported image content type');
  }
  return {
    bytes: response.bytes,
    contentType,
    finalUrl: response.finalUrl,
  };
}

export async function fetchRemoteImageBinary(
  url: string,
  config: ImageRuntimeConfig,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<RemoteImageBinary> {
  signal?.throwIfAborted();
  const image = url.startsWith('data:')
    ? decodeInlineImageDataUrl(url)
    : await fetchValidatedBinary(url, config, fetchImpl, signal);
  // Providers serve PNG files labelled as JPEG. The bytes decide, or the picture
  // that was paid for is refused later for carrying the wrong label.
  return { ...image, contentType: inferRasterContentTypeFromBytes(image.bytes) ?? image.contentType };
}
