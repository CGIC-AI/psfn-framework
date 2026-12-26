import { existsSync, lstatSync, realpathSync, type Dirent } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isStrictSubpath } from '../layout.js';
import {
  copyFileWithDigest,
  fsyncTreeSync,
  hashFile,
  writeJsonAtomic,
  type FileDigest,
} from '../../shared/utils/fs.js';

export const COMPANION_TREE_DIR_NAME = 'companion-tree';
export const COMPANION_TREE_MANIFEST_NAME = 'companion-tree-manifest.json';
export const WORKSPACE_TREE_DIR_NAME = 'workspace-tree';
export const WORKSPACE_TREE_MANIFEST_NAME = 'workspace-tree-manifest.json';

/** The paths of a manifest are checked in memory; after so many of them other work gets its turn. */
const ENTRIES_PER_TURN = 250;

const DEFAULT_WORKSPACE_EXCLUDED_DIR_NAMES = new Set([
  '.cache',
  '.git',
  '.hg',
  '.svn',
  '.tmp',
  '.vite',
  '.svelte-kit',
  'cache',
  'dist',
  'build',
  'node_modules',
  'tmp',
]);

export interface TreeSnapshotManifestEntry {
  /** Path relative to the source root, using `/` separators. */
  path: string;
  sizeBytes: number;
  sha256: string;
}

export interface TreeSnapshotManifest {
  schemaVersion: 1;
  capturedAt: string;
  sourceDir: string;
  fileCount: number;
  totalBytes: number;
  /** Relative paths deliberately excluded from capture. */
  excludedPaths: string[];
  /** Non-regular files (sockets, symlinks, fifos) found and skipped during the walk. */
  skippedSpecialPaths: string[];
  files: TreeSnapshotManifestEntry[];
}

export type CompanionTreeManifestEntry = TreeSnapshotManifestEntry;
export type CompanionTreeManifest = TreeSnapshotManifest;
export type WorkspaceTreeManifestEntry = TreeSnapshotManifestEntry;
export type WorkspaceTreeManifest = TreeSnapshotManifest;

export interface CaptureTreeSnapshotOptions {
  sourceDir: string;
  backupDir: string;
  treeDirName: string;
  manifestName: string;
  sourceDescription: string;
  excludePaths?: string[];
  excludeDirNames?: ReadonlySet<string>;
  now?: () => number;
}

export interface CaptureCompanionTreeOptions {
  companionDataDir: string;
  /** The backup snapshot directory; the tree is captured into `<backupDir>/companion-tree`. */
  backupDir: string;
  /**
   * Absolute or root-relative paths to exclude. Paths outside the companion
   * root are ignored. The capture is otherwise exhaustive so companion-authored
   * files can never silently fall out of backup scope.
   */
  excludePaths?: string[];
  now?: () => number;
}

export interface CaptureWorkspaceTreeOptions {
  workspacePath: string;
  /** The backup snapshot directory; the tree is captured into `<backupDir>/workspace-tree`. */
  backupDir: string;
  /**
   * Absolute or root-relative paths to exclude. Paths outside the workspace
   * root are ignored. Default dependency/cache/temp/VCS directory names are
   * also excluded wherever they appear in the workspace.
   */
  excludePaths?: string[];
  now?: () => number;
}

export interface TreeSnapshotCaptureResult {
  treeDir: string;
  manifestPath: string;
  fileCount: number;
  totalBytes: number;
  excludedPaths: string[];
  skippedSpecialPaths: string[];
}

export type CompanionTreeCaptureResult = TreeSnapshotCaptureResult;
export type WorkspaceTreeCaptureResult = TreeSnapshotCaptureResult;

export interface TreeSnapshotVerificationResult {
  verifiedFileCount: number;
  totalBytes: number;
}

export type CompanionTreeVerificationResult = TreeSnapshotVerificationResult;
export type WorkspaceTreeVerificationResult = TreeSnapshotVerificationResult;

function toManifestPath(relativePath: string): string {
  return relativePath.split(sep).join('/');
}

function normalizeExcludePaths(
  sourceDir: string,
  excludePaths: readonly string[],
): Set<string> {
  const normalized = new Set<string>();
  for (const excludePath of excludePaths) {
    const trimmed = excludePath.trim();
    if (!trimmed) continue;
    const relativePath = isAbsolute(trimmed)
      ? relative(sourceDir, trimmed)
      : trimmed;
    if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) {
      continue;
    }
    normalized.add(toManifestPath(relativePath));
  }
  return normalized;
}

function isMissingPathError(error: unknown, path: string): error is NodeJS.ErrnoException {
  return error instanceof Error
    && (error as NodeJS.ErrnoException).code === 'ENOENT'
    && (error as NodeJS.ErrnoException).path === path;
}

function isExcludedPath(relativePath: string, excludedPaths: Set<string>): boolean {
  const manifestPath = toManifestPath(relativePath);
  for (const excludedPath of excludedPaths) {
    if (manifestPath === excludedPath || manifestPath.startsWith(`${excludedPath}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves a manifest entry path under the capture root, rejecting absolute
 * paths, empty/`.`/`..` segments, and anything that resolves outside the
 * root — manifest contents are untrusted at verification time.
 */
function resolveManifestEntryPath(treeDir: string, manifestPath: string, label: string): string {
  const segments = manifestPath.split('/');
  const hasUnsafeSegment = isAbsolute(manifestPath)
    || segments.some(segment => !segment || segment === '.' || segment === '..');
  if (hasUnsafeSegment) {
    throw new Error(`${label} manifest entry escapes the capture root: ${manifestPath}`);
  }
  const capturedPath = join(treeDir, ...segments);
  if (!isStrictSubpath(capturedPath, treeDir)) {
    throw new Error(`${label} manifest entry escapes the capture root: ${manifestPath}`);
  }
  return capturedPath;
}

async function readTreeManifest(
  manifestPath: string,
  treeDir: string,
  label: string,
): Promise<TreeSnapshotManifest> {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf-8')) as TreeSnapshotManifest;
  // No file of the tree is touched before every path has proved to stay inside it.
  for (const [index, entry] of manifest.files.entries()) {
    if (index % ENTRIES_PER_TURN === 0) await yieldToEventLoop();
    resolveManifestEntryPath(treeDir, entry.path, label);
  }
  return manifest;
}

/** Everything below a directory that is not a directory itself, links and special files included. */
async function listTreePaths(
  rootDir: string,
  relativeDir = '',
  paths: string[] = [],
): Promise<string[]> {
  for (const entry of await readdir(join(rootDir, relativeDir), { withFileTypes: true })) {
    const manifestPath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await listTreePaths(rootDir, manifestPath, paths);
    else paths.push(manifestPath);
  }
  return paths;
}

async function hashVerifiedManifestFile(
  capturedPath: string,
  treeRealPath: string,
  manifestPath: string,
  label: string,
): Promise<FileDigest> {
  const canonicalPath = await realpath(capturedPath).catch(() => undefined);
  if (canonicalPath === undefined) {
    throw new Error(`Manifested file missing from ${label.toLowerCase()} capture: ${manifestPath}`);
  }
  if (!isStrictSubpath(canonicalPath, treeRealPath)) {
    throw new Error(`${label} manifest entry escapes the capture root: ${manifestPath}`);
  }
  if (!(await lstat(capturedPath)).isFile()) {
    throw new Error(`${label} manifest entry is not a regular file: ${manifestPath}`);
  }
  return await hashFile(capturedPath);
}

/**
 * Takes the files one after the other: the gateway goes on answering
 * meanwhile, and no more than one of the few threads for file work is in use.
 */
export async function captureTreeSnapshot(
  options: CaptureTreeSnapshotOptions,
): Promise<TreeSnapshotCaptureResult> {
  const sourceDir = options.sourceDir.trim();
  if (!sourceDir) {
    throw new Error(`captureTreeSnapshot requires ${options.sourceDescription}`);
  }
  if (!existsSync(sourceDir)) {
    throw new Error(`${options.sourceDescription} directory missing: ${sourceDir}`);
  }

  const treeDir = join(options.backupDir, options.treeDirName);
  const manifestPath = join(options.backupDir, options.manifestName);
  const excluded = normalizeExcludePaths(sourceDir, options.excludePaths ?? []);
  const files: TreeSnapshotManifestEntry[] = [];
  const skippedSpecialPaths: string[] = [];
  const capturedPaths = new Set<string>();
  let totalBytes = 0;

  const captureEntry = async (entry: Dirent, relativePath: string): Promise<void> => {
    const manifestRelativePath = toManifestPath(relativePath);
    if (entry.isDirectory()) {
      if (options.excludeDirNames?.has(entry.name)) excluded.add(manifestRelativePath);
      else await captureDirectory(relativePath);
      return;
    }
    if (!entry.isFile()) {
      skippedSpecialPaths.push(manifestRelativePath);
      return;
    }
    const { sha256, sizeBytes } = await copyFileWithDigest(
      join(sourceDir, relativePath),
      join(treeDir, relativePath),
    );
    files.push({ path: manifestRelativePath, sizeBytes, sha256 });
    totalBytes += sizeBytes;
  };

  const captureDirectory = async (relativeDir: string): Promise<void> => {
    const captureListedEntries = async (): Promise<Error | undefined> => {
      const entries = (await readdir(join(sourceDir, relativeDir), { withFileTypes: true }))
        .filter(entry => !capturedPaths.has(join(relativeDir, entry.name))
          && !isExcludedPath(join(relativeDir, entry.name), excluded))
        // Directories come last: the longer a listed file waits, the sooner it
        // is gone when its turn comes.
        .sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory())
          || (a.name < b.name ? -1 : 1));
      if (entries.some(entry => entry.isFile())) {
        await mkdir(join(treeDir, relativeDir), { recursive: true });
      }
      let vanished: Error | undefined;
      for (const entry of entries) {
        const relativePath = join(relativeDir, entry.name);
        try {
          await captureEntry(entry, relativePath);
          capturedPaths.add(relativePath);
        } catch (error) {
          if (!isMissingPathError(error, join(sourceDir, relativePath))) throw error;
          vanished = error;
        }
      }
      return vanished;
    };

    // The companion goes on working meanwhile, and an atomic write renames its
    // file within milliseconds. A second look takes what lies there now.
    const vanished = (await captureListedEntries()) && (await captureListedEntries());
    if (vanished) throw vanished;
  };

  await mkdir(treeDir, { recursive: true });
  await captureDirectory('');

  const manifest: TreeSnapshotManifest = {
    schemaVersion: 1,
    capturedAt: new Date((options.now ?? (() => Date.now()))()).toISOString(),
    sourceDir,
    fileCount: files.length,
    totalBytes,
    excludedPaths: [...excluded].sort((a, b) => a.localeCompare(b)),
    skippedSpecialPaths,
    files,
  };
  writeJsonAtomic(manifestPath, manifest);

  return {
    treeDir,
    manifestPath,
    fileCount: files.length,
    totalBytes,
    excludedPaths: manifest.excludedPaths,
    skippedSpecialPaths,
  };
}

/**
 * Captures the full companion-data file tree into the backup snapshot with a
 * per-file sha256 manifest. The walk is exhaustive by construction: only the
 * explicitly listed exclusions are skipped.
 */
export async function captureCompanionTree(
  options: CaptureCompanionTreeOptions,
): Promise<CompanionTreeCaptureResult> {
  return await captureTreeSnapshot({
    sourceDir: options.companionDataDir,
    backupDir: options.backupDir,
    treeDirName: COMPANION_TREE_DIR_NAME,
    manifestName: COMPANION_TREE_MANIFEST_NAME,
    sourceDescription: 'Companion data',
    ...(options.excludePaths ? { excludePaths: options.excludePaths } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}

/**
 * Captures personal workspace files, including workspace-backed wiki documents,
 * into a dedicated backup snapshot with a per-file sha256 manifest.
 */
export async function captureWorkspaceTree(
  options: CaptureWorkspaceTreeOptions,
): Promise<WorkspaceTreeCaptureResult> {
  return await captureTreeSnapshot({
    sourceDir: options.workspacePath,
    backupDir: options.backupDir,
    treeDirName: WORKSPACE_TREE_DIR_NAME,
    manifestName: WORKSPACE_TREE_MANIFEST_NAME,
    sourceDescription: 'Workspace',
    excludePaths: [
      ...(options.excludePaths ?? []),
      '.psfn/temp-artifacts',
    ],
    excludeDirNames: DEFAULT_WORKSPACE_EXCLUDED_DIR_NAMES,
    ...(options.now ? { now: options.now } : {}),
  });
}

export async function verifyTreeSnapshot(
  backupDir: string,
  treeDirName: string,
  manifestName: string,
  label: string,
): Promise<TreeSnapshotVerificationResult> {
  const treeDir = join(backupDir, treeDirName);
  const manifestPath = join(backupDir, manifestName);
  if (!existsSync(manifestPath)) {
    throw new Error(`${label} manifest missing: ${manifestPath}`);
  }
  if (!existsSync(treeDir)) {
    throw new Error(`${label} capture missing: ${treeDir}`);
  }
  const treeRealPath = await realpath(treeDir);

  const manifest = await readTreeManifest(manifestPath, treeDir, label);
  const manifestPaths = new Set(manifest.files.map(entry => entry.path));
  for (const presentPath of await listTreePaths(treeDir)) {
    if (!manifestPaths.has(presentPath)) {
      throw new Error(`Unmanifested file present in ${label.toLowerCase()} capture: ${presentPath}`);
    }
  }

  let totalBytes = 0;
  for (const entry of manifest.files) {
    const { sha256, sizeBytes } = await hashVerifiedManifestFile(
      resolveManifestEntryPath(treeDir, entry.path, label),
      treeRealPath,
      entry.path,
      label,
    );
    if (sha256 !== entry.sha256) {
      throw new Error(`${label} capture hash mismatch for ${entry.path}`);
    }
    totalBytes += sizeBytes;
  }

  return {
    verifiedFileCount: manifest.files.length,
    totalBytes,
  };
}

/**
 * Restore one verified tree capture into a pre-provisioned, empty directory.
 * The caller must discard that destination if this throws: the no-overwrite
 * contract makes a partially restored fresh PVC unambiguously unusable.
 */
export async function restoreTreeSnapshotToEmptyDirectory(input: {
  backupDir: string;
  treeDirName: string;
  manifestName: string;
  label: string;
  destinationDir: string;
}): Promise<TreeSnapshotVerificationResult> {
  await verifyTreeSnapshot(
    input.backupDir,
    input.treeDirName,
    input.manifestName,
    input.label,
  );
  const destinationDir = resolve(input.destinationDir);
  if (!existsSync(destinationDir)
    || !lstatSync(destinationDir).isDirectory()
    || realpathSync(destinationDir) !== destinationDir) {
    throw new Error(`${input.label} restore destination must be a pre-existing directory without symlinks: ${destinationDir}`);
  }
  if ((await readdir(destinationDir)).length > 0) {
    throw new Error(`${input.label} restore destination must be empty: ${destinationDir}`);
  }

  const treeDir = join(input.backupDir, input.treeDirName);
  const manifest = await readTreeManifest(
    join(input.backupDir, input.manifestName),
    treeDir,
    input.label,
  );
  try {
    for (const entry of manifest.files) {
      const destinationPath = resolveManifestEntryPath(destinationDir, entry.path, input.label);
      await mkdir(dirname(destinationPath), { recursive: true });
      await copyFileWithDigest(
        resolveManifestEntryPath(treeDir, entry.path, input.label),
        destinationPath,
      );
    }
    fsyncTreeSync(destinationDir);
    const expectedPaths = new Set(manifest.files.map(entry => entry.path));
    const presentPaths = await listTreePaths(destinationDir);
    if (presentPaths.some(path => !expectedPaths.has(path))
      || presentPaths.length !== expectedPaths.size) {
      throw new Error(`${input.label} restored destination does not match its manifest`);
    }
    let totalBytes = 0;
    for (const entry of manifest.files) {
      const actual = await hashVerifiedManifestFile(
        resolveManifestEntryPath(destinationDir, entry.path, input.label),
        destinationDir,
        entry.path,
        input.label,
      );
      if (actual.sha256 !== entry.sha256 || actual.sizeBytes !== entry.sizeBytes) {
        throw new Error(`${input.label} restored destination hash mismatch for ${entry.path}`);
      }
      totalBytes += actual.sizeBytes;
    }
    return { verifiedFileCount: manifest.files.length, totalBytes };
  } catch (error) {
    throw new Error(
      `${input.label} restore failed; discard the partially restored fresh destination ${destinationDir}: ${String(error)}`,
    );
  }
}

/**
 * Verifies a captured companion tree against its manifest: every manifest
 * entry must exist with a matching sha256, and no unmanifested files may be
 * present in the captured tree.
 */
export async function verifyCompanionTreeSnapshot(
  backupDir: string,
): Promise<CompanionTreeVerificationResult> {
  return await verifyTreeSnapshot(
    backupDir,
    COMPANION_TREE_DIR_NAME,
    COMPANION_TREE_MANIFEST_NAME,
    'Companion tree',
  );
}

/**
 * Verifies a captured workspace tree against its manifest.
 */
export async function verifyWorkspaceTreeSnapshot(
  backupDir: string,
): Promise<WorkspaceTreeVerificationResult> {
  return await verifyTreeSnapshot(
    backupDir,
    WORKSPACE_TREE_DIR_NAME,
    WORKSPACE_TREE_MANIFEST_NAME,
    'Workspace tree',
  );
}
