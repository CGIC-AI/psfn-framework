import type { AvatarPackageManifest } from '../sidecars/package.js';
import { isId } from '../world/scene.js';
import { fields, isDigest, isPath, list } from './read.js';

/** The `avatar.json` of her package, as it is. `openAvatar` reads the files that it lists. */
export type AvatarDocument = AvatarPackageManifest;
type Listed = AvatarDocument['files'][number];
const ROLES = ['body', 'physics', 'expressions', 'outfits', 'animations', 'behavior', 'senses'] as const satisfies readonly (keyof NonNullable<AvatarDocument['extensions']>)[];

function parseFile(value: unknown): Listed | null {
  const file = fields(value, ['path', 'sha256']);
  return file && isPath(file.path) && isDigest(file.sha256) ? { path: file.path, sha256: file.sha256 } : null;
}

/** Whatever it names as a model or as an extension has to be in its list. */
export function parseAvatar(value: unknown): AvatarDocument | null {
  const file = fields(value, ['id', 'version', 'model', 'rigId', 'license', 'files'], ['extensions']);
  const files = list(file?.files, 512, parseFile, one => one.path.toLowerCase());
  if (!file || file.version !== 1 || !files || !isId(file.id) || !isId(file.rigId)) return null;
  const { id, model, rigId, license } = file;
  const listed = (path: unknown, ending: RegExp): path is string => isPath(path) && ending.test(path) && files.some(one => one.path === path);
  if (!listed(model, /\.(?:glb|vrm)$/u) || typeof license !== 'string' || !/^[^\p{Cc}]{1,128}$/u.test(license)) return null;
  const extensions: Partial<Record<typeof ROLES[number], string>> = {};
  if (file.extensions !== undefined) {
    const given = fields(file.extensions, [], ROLES);
    if (!given) return null;
    for (const role of ROLES) {
      const path = given[role];
      if (path === undefined) continue;
      if (!listed(path, /\.json$/u)) return null;
      extensions[role] = path;
    }
  }
  return { id, version: 1, model, rigId, license, files, ...(file.extensions !== undefined && { extensions }) };
}
