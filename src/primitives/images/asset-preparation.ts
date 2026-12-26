import { materializeContainedFileSync } from '../../shared/utils/contained-file.js';
import { inferRasterContentTypeFromBytes } from '../../shared/utils/raster-signature.js';
import type { ImageResultAsset } from '../../shared/contracts/image-config-contracts.js';
import { DEFAULT_REMOTE_IMAGE_MAX_BYTES } from './inline-image.js';
import { fetchRemoteImageBinary } from './remote-fetch.js';
import {
  freezePreparedImageAsset,
  invalidImageAsset,
  validateImageResultAssets,
} from './asset-validation.js';
import type { ImageRuntimeConfig } from './types.js';
import type { GeneratedImageAssetPreparer } from './generated-media.js';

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
        // The label is the provider's word; what the file is, its bytes say.
        const contentType = inferRasterContentTypeFromBytes(bytes);
        if (!contentType) invalidImageAsset();
        const { localPath: _localPath, ...snapshotAsset } = asset;
        return freezePreparedImageAsset({
          ...snapshotAsset,
          url: `data:${contentType};base64,${bytes.toString('base64')}`,
          contentType,
        }, asset.url);
      }
      const remote = await fetchRemoteImageBinary(asset.url, config, fetchImpl, group.signal);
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

/** Bind core attachment preparation to one runtime's URL and DNS policy. */
export function createGeneratedImageAssetPreparer(
  config: ImageRuntimeConfig,
  fetchImpl: typeof fetch = fetch,
): GeneratedImageAssetPreparer {
  return async (images, options) => await prepareImageResultAssets(images, config, fetchImpl, options);
}
