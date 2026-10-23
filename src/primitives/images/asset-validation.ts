import {
  decodeInlineImageDataUrl,
  fetchRemoteImageBinary,
  normalizeSupportedRasterImageContentType,
} from './remote-fetch.js';
import {
  assertImageProviderResultAssetCount,
  ImageProviderResponseError,
} from './provider-response.js';
import type { ImageResultAsset, ImageRuntimeConfig } from './types.js';

const PREPARED_IMAGE_SOURCE_URL = Symbol('preparedImageSourceUrl');
type PreparedImageResultAsset = ImageResultAsset & {
  [PREPARED_IMAGE_SOURCE_URL]?: string;
};

function invalidImageAsset(): never {
  throw new ImageProviderResponseError(
    'IMAGE_PROVIDER_RESPONSE_INVALID',
    'Image provider returned an invalid image asset',
  );
}

export function validateImageResultAsset(asset: ImageResultAsset): ImageResultAsset {
  const url = asset.url.trim();
  if (!url) invalidImageAsset();

  const declaredValue = asset.contentType?.trim();
  const declaredType = declaredValue
    ? normalizeSupportedRasterImageContentType(declaredValue)
    : undefined;
  if (declaredValue && !declaredType) invalidImageAsset();

  if (url.startsWith('data:')) {
    let inline;
    try {
      inline = decodeInlineImageDataUrl(url);
    } catch {
      invalidImageAsset();
    }
    if (declaredType && declaredType !== inline.contentType) invalidImageAsset();
    return {
      ...asset,
      url,
      contentType: inline.contentType,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    invalidImageAsset();
  }
  if (parsed.username || parsed.password) invalidImageAsset();
  const isRemote = parsed.protocol === 'https:' || parsed.protocol === 'http:';
  const isPersistedLocal = parsed.protocol === 'file:' && Boolean(asset.localPath?.trim());
  if (!isRemote && !isPersistedLocal) invalidImageAsset();
  if (isPersistedLocal && !declaredType) invalidImageAsset();

  return {
    ...asset,
    url,
    ...(declaredType ? { contentType: declaredType } : {}),
  };
}

export function validateImageResultAssets(
  assets: readonly ImageResultAsset[],
): ImageResultAsset[] {
  assertImageProviderResultAssetCount(assets.length);
  return assets.map(validateImageResultAsset);
}

export function getPreparedImageSourceUrl(asset: ImageResultAsset): string {
  return (asset as PreparedImageResultAsset)[PREPARED_IMAGE_SOURCE_URL] ?? asset.url;
}

function freezePreparedImageAsset(
  asset: ImageResultAsset,
  sourceUrl: string,
): ImageResultAsset {
  Object.defineProperty(asset, PREPARED_IMAGE_SOURCE_URL, {
    value: sourceUrl,
    enumerable: false,
  });
  return Object.freeze(asset);
}

/**
 * Materialize every non-local provider asset before attempt settlement. The
 * canonical data URL owns the validated bytes and cannot change between
 * settlement, persistence, and delivery.
 */
export async function prepareImageResultAssets(
  assets: readonly ImageResultAsset[],
  config: ImageRuntimeConfig,
  fetchImpl: typeof fetch,
): Promise<ImageResultAsset[]> {
  const validated = validateImageResultAssets(assets);
  return await Promise.all(validated.map(async (asset) => {
    if (asset.localPath?.trim()) {
      return freezePreparedImageAsset({ ...asset }, asset.url);
    }
    const remote = await fetchRemoteImageBinary(asset.url, config, fetchImpl);
    if (asset.contentType && asset.contentType !== remote.contentType) {
      invalidImageAsset();
    }
    const bytes = Buffer.from(remote.bytes);
    if (bytes.byteLength === 0) invalidImageAsset();
    return freezePreparedImageAsset({
      ...asset,
      url: `data:${remote.contentType};base64,${bytes.toString('base64')}`,
      contentType: remote.contentType,
    }, asset.url);
  }));
}
