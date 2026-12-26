import { materializeContainedFileSync } from '../../shared/utils/contained-file.js';
import { inferRasterContentTypeFromBytes } from '../../shared/utils/raster-signature.js';
import type { ImageResultAsset } from '../../shared/contracts/image-config-contracts.js';
import { DEFAULT_REMOTE_IMAGE_MAX_BYTES, decodeInlineImageDataUrl } from './inline-image.js';
import { fetchRemoteImageBinary } from './remote-fetch.js';
import {
  invalidImageAsset,
  validateImageResultAssets,
  type PreparedImage,
} from './asset-validation.js';
import type { ImageRuntimeConfig } from './types.js';
import type { GeneratedImageAssetPreparer } from './generated-media.js';

/**
 * Materialize every provider asset before attempt settlement. From here on its
 * bytes travel with it, so it cannot change between settlement, persistence,
 * and delivery.
 */
export async function prepareImageResultAssets(
  assets: readonly ImageResultAsset[],
  config: ImageRuntimeConfig,
  fetchImpl: typeof fetch,
  options: Readonly<{ localPathRoot?: string }> = {},
): Promise<PreparedImage[]> {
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
        if (!bytes?.byteLength) invalidImageAsset();
        // The label is the provider's word; what the file is, its bytes say.
        const contentType = inferRasterContentTypeFromBytes(bytes);
        if (!contentType) invalidImageAsset();
        const { localPath: _localPath, ...snapshotAsset } = asset;
        return { asset: { ...snapshotAsset, contentType }, contentType, bytes, localPath: snapshot.canonicalPath };
      }
      const { contentType, bytes } = asset.url.startsWith('data:')
        ? decodeInlineImageAsset(asset.url)
        : await fetchRemoteImageBinary(asset.url, config, fetchImpl, group.signal);
      if (bytes.byteLength === 0) invalidImageAsset();
      return { asset: { ...asset, contentType }, contentType, bytes };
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

/** The one place where a picture that came as text is checked and decoded. */
function decodeInlineImageAsset(url: string): ReturnType<typeof decodeInlineImageDataUrl> {
  try {
    const image = decodeInlineImageDataUrl(url);
    return { ...image, contentType: inferRasterContentTypeFromBytes(image.bytes) ?? image.contentType };
  } catch {
    return invalidImageAsset();
  }
}

/** Bind core attachment preparation to one runtime's URL and DNS policy. */
export function createGeneratedImageAssetPreparer(
  config: ImageRuntimeConfig,
  fetchImpl: typeof fetch = fetch,
): GeneratedImageAssetPreparer {
  return async (images, options) => await prepareImageResultAssets(images, config, fetchImpl, options);
}
