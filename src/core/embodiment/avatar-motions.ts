import { realpathSync, statSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { resolveCompanionAvatarDir } from '../../persistence/layout.js';
import {
  AVATAR_MANIFEST_BYTES,
  parseAvatarManifest,
  type AvatarMotion,
} from '../../shared/contracts/avatar-manifest.js';
import { createComponentLogger } from '../../shared/logger.js';
import { materializeContainedFileSync, sameFile } from '../../shared/utils/contained-file.js';
import { toErrorMessage } from '../../shared/utils/errors.js';

const log = createComponentLogger('AvatarMotions');

/**
 * The motions of her avatar. The operator may replace the avatar while she
 * runs, so every question looks at the manifest of that moment.
 */
export class AvatarMotions {
  private known: { stats: Stats; motions: readonly AvatarMotion[] } | null = null;

  constructor(private readonly companionDataDir: string) {}

  /** Empty without an avatar, and for a manifest that the gateway would not serve to a screen either. */
  list(): readonly AvatarMotion[] {
    let stats: Stats | undefined;
    try {
      stats = statSync(join(resolveCompanionAvatarDir(this.companionDataDir), 'manifest.json'), { throwIfNoEntry: false });
      if (!stats) return [];
      if (!this.known || !sameFile(this.known.stats, stats)) this.known = { stats, motions: this.read() };
      return this.known.motions;
    } catch (error) {
      log.warn('Her avatar manifest cannot be used, so she has no motions to call by name', {
        error: toErrorMessage(error),
      });
      // Said once for each version of the file, not on every turn.
      this.known = stats ? { stats, motions: [] } : null;
      return [];
    }
  }

  private read(): readonly AvatarMotion[] {
    const root = realpathSync(this.companionDataDir);
    const path = join(resolveCompanionAvatarDir(root), 'manifest.json');
    const { bytes, canonicalPath } = materializeContainedFileSync({ path, root, readMaxBytes: AVATAR_MANIFEST_BYTES });
    if (canonicalPath !== path) throw new Error('avatar manifest: a symbolic link leads to it');
    if (!bytes) throw new Error('avatar manifest: it is larger than 256 KiB');
    return parseAvatarManifest(JSON.parse(bytes.toString('utf8'))).manifest.motions;
  }
}

/**
 * The motions she can only call by their name. An expression, a pose or a
 * gesture brings the others, and a looping idle is how she stands anyway.
 */
export function motionsByName(motions: readonly AvatarMotion[]): AvatarMotion[] {
  const plain = (name: string): string => name.replaceAll('_', '-');
  return motions.filter(({ id, kind, gesture, loop }) => kind === 'gesture'
    ? plain(id) !== plain(`gesture-${gesture}`)
    : kind === 'idle' && !loop);
}
