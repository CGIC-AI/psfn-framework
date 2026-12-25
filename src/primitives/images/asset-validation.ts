import {
  decodeInlineImageDataUrl,
  normalizeSupportedRasterImageContentType,
} from './inline-image.js';
import {
  assertImageProviderResultAssetCount,
  ImageProviderResponseError,
} from './provider-response.js';
import type { ImageResultAsset } from '../../shared/contracts/image-config-contracts.js';

const PREPARED_IMAGE_SOURCE_URL = Symbol('preparedImageSourceUrl');
type PreparedImageResultAsset = ImageResultAsset & {
  [PREPARED_IMAGE_SOURCE_URL]?: string;
};

export function invalidImageAsset(): never {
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

export function freezePreparedImageAsset(
  asset: ImageResultAsset,
  sourceUrl: string,
): ImageResultAsset {
  Object.defineProperty(asset, PREPARED_IMAGE_SOURCE_URL, {
    value: sourceUrl,
    enumerable: false,
  });
  return Object.freeze(asset);
}
