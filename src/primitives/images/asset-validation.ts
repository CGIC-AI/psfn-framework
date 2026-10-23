import { materializeContainedFileSync } from '../../shared/utils/contained-file.js';
import { inferRasterContentTypeFromBytes } from '../../shared/utils/raster-signature.js';
import {
  DEFAULT_REMOTE_IMAGE_MAX_BYTES,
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
  options: Readonly<{ localPathRoot?: string }> = {},
): Promise<ImageResultAsset[]> {
  const validated = validateImageResultAssets(assets);
  const group = new AbortController();
  const failureState: { seen: boolean; error?: unknown } = { seen: false };
  const outcomes = await Promise.allSettled(validated.map(async (asset) => {
    try {
      group.signal.throwIfAborted();
      if (asset.localPath?.trim()) {
        const localPathRoot = options.localPathRoot?.trim();
        if (!localPathRoot) invalidImageAsset();
        let snapshot;
        try {
          snapshot = materializeContainedFileSync({
            path: asset.localPath.trim(),
            root: localPathRoot,
            readMaxBytes: DEFAULT_REMOTE_IMAGE_MAX_BYTES,
            requireSingleLink: true,
          });
        } catch {
          invalidImageAsset();
        }
        const bytes = snapshot.bytes;
        if (snapshot.sizeBytes < 1 || !bytes) invalidImageAsset();
        if (inferRasterContentTypeFromBytes(bytes) !== asset.contentType) invalidImageAsset();
        const { localPath: _localPath, ...snapshotAsset } = asset;
        return freezePreparedImageAsset({
          ...snapshotAsset,
          url: `data:${asset.contentType};base64,${bytes.toString('base64')}`,
        }, asset.url);
      }
      const remote = await fetchRemoteImageBinary(asset.url, config, fetchImpl, group.signal);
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
    } catch (error) {
      if (!failureState.seen) {
        failureState.seen = true;
        failureState.error = error;
        group.abort(error);
      }
      throw error;
    }
  }));
  if (failureState.seen) throw failureState.error;
  return outcomes.map((outcome) => {
    if (outcome.status === 'rejected') throw outcome.reason;
    return outcome.value;
  });
}
