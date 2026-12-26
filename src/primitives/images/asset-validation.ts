import {
  normalizeSupportedRasterImageContentType,
  parseInlineImageDataUrl,
} from './inline-image.js';
import {
  assertImageProviderResultAssetCount,
  ImageProviderResponseError,
} from './provider-response.js';
import type { ImageResultAsset } from '../../shared/contracts/image-config-contracts.js';

/** A picture that a result names, checked and in hand. Nobody fetches, reads or decodes it again. */
export interface PreparedImage {
  /** As the provider named it, without a path on this machine. */
  asset: ImageResultAsset;
  contentType: string;
  bytes: Uint8Array;
  /** Where it already lies in the caller's own picture folder. */
  localPath?: string;
}

export function invalidImageAsset(): never {
  throw new ImageProviderResponseError(
    'IMAGE_PROVIDER_RESPONSE_INVALID',
    'Image provider returned an invalid image asset',
  );
}

/**
 * Checks what an asset says about its picture. The picture itself, whether it
 * came as text, lies behind an address or in a file, is checked by the asset
 * preparer, which every result has to pass before anything is made of it.
 */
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
      inline = parseInlineImageDataUrl(url);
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
