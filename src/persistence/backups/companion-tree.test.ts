import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COMPANION_TREE_MANIFEST_NAME,
  WORKSPACE_TREE_MANIFEST_NAME,
  captureCompanionTree,
  captureWorkspaceTree,
  verifyCompanionTreeSnapshot,
  verifyWorkspaceTreeSnapshot,
  type CompanionTreeManifest,
  type WorkspaceTreeManifest,
} from './companion-tree.js';

/** What the companion does right before and after a directory is listed. */
const companion = vi.hoisted(() => ({
  beforeListing: (_directory: string): void => {},
  afterListing: (_directory: string): void => {},
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = async (...args: Parameters<typeof actual.readdir>) => {
    companion.beforeListing(String(args[0]));
    const entries = await actual.readdir(...args);
    companion.afterListing(String(args[0]));
    return entries;
  };
  return { ...actual, readdir };
});

describe('companion tree capture', () => {
  const roots: string[] = [];

  afterEach(() => {
    companion.beforeListing = () => {};
    companion.afterListing = () => {};
    for (const root of roots) {
      rmSync(root, { recursive: true, force: true });
    }
    roots.length = 0;
  });

  function makeRoot(prefix: string): string {
    const root = join(tmpdir(), `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    roots.push(root);
    return root;
  }

  function seedCompanionData(root: string): string {
    const companionDataDir = join(root, 'companion-data');
    mkdirSync(join(companionDataDir, 'state', 'notes', 'reflections'), { recursive: true });
    mkdirSync(join(companionDataDir, 'state', 'sessions'), { recursive: true });
    mkdirSync(join(companionDataDir, 'state', 'repair-backups'), { recursive: true });
    mkdirSync(join(companionDataDir, 'images', '2026-06-01'), { recursive: true });
    mkdirSync(join(companionDataDir, 'vault'), { recursive: true });
    mkdirSync(join(companionDataDir, 'backups'), { recursive: true });
    writeFileSync(join(companionDataDir, 'companion.json'), '{"name":"Companion"}\n', 'utf-8');
    writeFileSync(join(companionDataDir, 'state', 'character-card-history.jsonl'), '{"v":1}\n', 'utf-8');
    writeFileSync(join(companionDataDir, 'state', 'notes', 'memories.jsonl'), '{"id":"m1"}\n', 'utf-8');
    writeFileSync(join(companionDataDir, 'state', 'notes', 'reflections', 'r1.md'), 'reflection\n', 'utf-8');
    writeFileSync(join(companionDataDir, 'state', 'sessions', 'chan.jsonl'), '{"id":1}\n', 'utf-8');
    writeFileSync(join(companionDataDir, 'state', 'repair-backups', 'old.db'), 'repair', 'utf-8');
    writeFileSync(join(companionDataDir, 'images', '2026-06-01', 'selfie.png'), 'png-bytes', 'utf-8');
    writeFileSync(join(companionDataDir, 'vault', 'note.md'), 'vault note\n', 'utf-8');
    writeFileSync(join(companionDataDir, 'backups', 'stale.txt'), 'stale', 'utf-8');
    return companionDataDir;
  }

  it('captures the full tree with hashes, excluding sessions and backup targets', async () => {
    const root = makeRoot('psfn-companion-tree');
    const companionDataDir = seedCompanionData(root);
    const backupDir = join(root, 'backup-snapshot');
    mkdirSync(backupDir, { recursive: true });

    const result = await captureCompanionTree({
      companionDataDir,
      backupDir,
      excludePaths: [
        join(companionDataDir, 'state', 'sessions'),
        'backups',
        'state/repair-backups',
      ],
      now: () => Date.UTC(2026, 5, 10, 1, 2, 3),
    });

    expect(existsSync(join(result.treeDir, 'companion.json'))).toBe(true);
    expect(existsSync(join(result.treeDir, 'images', '2026-06-01', 'selfie.png'))).toBe(true);
    expect(existsSync(join(result.treeDir, 'vault', 'note.md'))).toBe(true);
    expect(existsSync(join(result.treeDir, 'state', 'notes', 'reflections', 'r1.md'))).toBe(true);
    expect(existsSync(join(result.treeDir, 'state', 'sessions'))).toBe(false);
    expect(existsSync(join(result.treeDir, 'backups'))).toBe(false);
    expect(existsSync(join(result.treeDir, 'state', 'repair-backups'))).toBe(false);

    const manifest = JSON.parse(
      readFileSync(join(backupDir, COMPANION_TREE_MANIFEST_NAME), 'utf-8'),
    ) as CompanionTreeManifest;
    expect(manifest.fileCount).toBe(6);
    expect(manifest.files.every(entry => /^[0-9a-f]{64}$/.test(entry.sha256))).toBe(true);
    expect(manifest.excludedPaths).toContain('state/sessions');
    expect(manifest.excludedPaths).toContain('backups');
  });

  it('skips non-regular files and records them in the manifest', async () => {
    const root = makeRoot('psfn-companion-tree-special');
    const companionDataDir = seedCompanionData(root);
    symlinkSync('/etc/hostname', join(companionDataDir, 'vault', 'escape-link'));
    const backupDir = join(root, 'backup-snapshot');
    mkdirSync(backupDir, { recursive: true });

    const result = await captureCompanionTree({ companionDataDir, backupDir });

    expect(result.skippedSpecialPaths).toEqual(['vault/escape-link']);
    expect(existsSync(join(result.treeDir, 'vault', 'escape-link'))).toBe(false);
  });

  it('keeps the rights of every file', async () => {
    const root = makeRoot('psfn-companion-tree-rights');
    const companionDataDir = seedCompanionData(root);
    chmodSync(join(companionDataDir, 'companion.json'), 0o600);
    chmodSync(join(companionDataDir, 'vault', 'note.md'), 0o775);
    const { treeDir } = await captureCompanionTree({
      companionDataDir,
      backupDir: join(root, 'backup-snapshot'),
    });

    expect(statSync(join(treeDir, 'companion.json')).mode & 0o777).toBe(0o600);
    expect(statSync(join(treeDir, 'vault', 'note.md')).mode & 0o777).toBe(0o775);
  });

  it('looks again when a file or a directory has got another name since it was listed', async () => {
    const root = makeRoot('psfn-companion-tree-renamed');
    const companionDataDir = seedCompanionData(root);
    const vaultDir = join(companionDataDir, 'vault');
    const newNotePath = join(vaultDir, 'plans.md');
    writeFileSync(`${newNotePath}.tmp`, 'plans\n', 'utf-8');
    companion.afterListing = (directory) => {
      if (directory === vaultDir && existsSync(`${newNotePath}.tmp`)) {
        renameSync(`${newNotePath}.tmp`, newNotePath);
      }
      if (directory === companionDataDir && existsSync(join(companionDataDir, 'images'))) {
        renameSync(join(companionDataDir, 'images'), join(companionDataDir, 'pictures'));
      }
    };

    const backupDir = join(root, 'backup-snapshot');
    const { treeDir, manifestPath } = await captureCompanionTree({ companionDataDir, backupDir });

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as CompanionTreeManifest;
    expect(manifest.files.map(entry => entry.path).sort()).toEqual([
      'backups/stale.txt',
      'companion.json',
      'pictures/2026-06-01/selfie.png',
      'state/character-card-history.jsonl',
      'state/notes/memories.jsonl',
      'state/notes/reflections/r1.md',
      'state/repair-backups/old.db',
      'state/sessions/chan.jsonl',
      'vault/note.md',
      'vault/plans.md',
    ]);
    expect(readFileSync(join(treeDir, 'vault', 'plans.md'), 'utf-8')).toBe('plans\n');
    await expect(verifyCompanionTreeSnapshot(backupDir)).resolves
      .toMatchObject({ verifiedFileCount: 10 });
  });

  it('takes no file a second time when its directory was away for a moment', async () => {
    const root = makeRoot('psfn-companion-tree-away');
    const companionDataDir = seedCompanionData(root);
    const vaultDir = join(companionDataDir, 'vault');
    const awayDir = join(root, 'away');
    writeFileSync(join(vaultDir, 'plans.md.tmp'), 'plans\n', 'utf-8');
    let vaultListings = 0;
    companion.beforeListing = (directory) => {
      if (existsSync(awayDir)) renameSync(awayDir, vaultDir);
      if (directory !== vaultDir) return;
      vaultListings += 1;
      if (vaultListings === 2) renameSync(vaultDir, awayDir);
    };
    companion.afterListing = (directory) => {
      if (directory === vaultDir && vaultListings === 1) {
        renameSync(join(vaultDir, 'plans.md.tmp'), join(vaultDir, 'plans.md'));
      }
    };

    const backupDir = join(root, 'backup-snapshot');
    const { manifestPath } = await captureCompanionTree({ companionDataDir, backupDir });

    expect(vaultListings).toBe(3);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as CompanionTreeManifest;
    expect(manifest.files.map(entry => entry.path).filter(path => path.startsWith('vault/')))
      .toEqual(['vault/note.md', 'vault/plans.md']);
    await expect(verifyCompanionTreeSnapshot(backupDir)).resolves
      .toMatchObject({ verifiedFileCount: manifest.fileCount });
  });

  it('fails when files go on disappearing', async () => {
    const root = makeRoot('psfn-companion-tree-restless');
    const companionDataDir = seedCompanionData(root);
    const vaultDir = join(companionDataDir, 'vault');
    let round = 0;
    writeFileSync(join(vaultDir, 'draft-0.md'), 'draft\n', 'utf-8');
    companion.afterListing = (directory) => {
      if (directory !== vaultDir) return;
      renameSync(join(vaultDir, `draft-${round}.md`), join(vaultDir, `draft-${round + 1}.md`));
      round += 1;
    };

    await expect(captureCompanionTree({
      companionDataDir,
      backupDir: join(root, 'backup-snapshot'),
    })).rejects.toMatchObject({ code: 'ENOENT', path: join(vaultDir, 'draft-1.md') });
    expect(round).toBe(2);
  });

  it('verifies a healthy capture and detects tampering', async () => {
    const root = makeRoot('psfn-companion-tree-verify');
    const companionDataDir = seedCompanionData(root);
    const backupDir = join(root, 'backup-snapshot');
    mkdirSync(backupDir, { recursive: true });

    const capture = await captureCompanionTree({
      companionDataDir,
      backupDir,
      excludePaths: ['state/sessions', 'backups', 'state/repair-backups'],
    });

    const healthy = await verifyCompanionTreeSnapshot(backupDir);
    expect(healthy.verifiedFileCount).toBe(capture.fileCount);

    writeFileSync(join(capture.treeDir, 'vault', 'note.md'), 'tampered\n', 'utf-8');
    await expect(verifyCompanionTreeSnapshot(backupDir)).rejects
      .toThrow('hash mismatch for vault/note.md');
  });

  it('rejects manifest entries that traverse outside the capture root', async () => {
    const root = makeRoot('psfn-companion-tree-escape');
    const companionDataDir = seedCompanionData(root);
    const backupDir = join(root, 'backup-snapshot');
    mkdirSync(backupDir, { recursive: true });
    await captureCompanionTree({ companionDataDir, backupDir });

    // Plant a real file outside the tree so a traversal entry would resolve,
    // hash cleanly, and pass verification without the containment check.
    const escapeContent = 'outside the capture root\n';
    writeFileSync(join(backupDir, 'escape.txt'), escapeContent, 'utf-8');
    const manifestPath = join(backupDir, COMPANION_TREE_MANIFEST_NAME);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as CompanionTreeManifest;
    manifest.files.push({
      path: '../escape.txt',
      sizeBytes: escapeContent.length,
      sha256: createHash('sha256').update(escapeContent).digest('hex'),
    });
    manifest.fileCount += 1;
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf-8');

    await expect(verifyCompanionTreeSnapshot(backupDir)).rejects
      .toThrow('Companion tree manifest entry escapes the capture root: ../escape.txt');
  });

  it('rejects absolute manifest entry paths', async () => {
    const root = makeRoot('psfn-companion-tree-absolute');
    const companionDataDir = seedCompanionData(root);
    const backupDir = join(root, 'backup-snapshot');
    mkdirSync(backupDir, { recursive: true });
    await captureCompanionTree({ companionDataDir, backupDir });

    const absoluteTarget = join(root, 'absolute-escape.txt');
    const absoluteContent = 'absolute escape\n';
    writeFileSync(absoluteTarget, absoluteContent, 'utf-8');
    const manifestPath = join(backupDir, COMPANION_TREE_MANIFEST_NAME);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as CompanionTreeManifest;
    manifest.files.push({
      path: absoluteTarget,
      sizeBytes: absoluteContent.length,
      sha256: createHash('sha256').update(absoluteContent).digest('hex'),
    });
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf-8');

    await expect(verifyCompanionTreeSnapshot(backupDir)).rejects
      .toThrow(`Companion tree manifest entry escapes the capture root: ${absoluteTarget}`);
  });

  it('rejects manifest entries that resolve through symlinks outside the capture root', async () => {
    const root = makeRoot('psfn-companion-tree-symlink-escape');
    const companionDataDir = seedCompanionData(root);
    const backupDir = join(root, 'backup-snapshot');
    mkdirSync(backupDir, { recursive: true });
    const capture = await captureCompanionTree({ companionDataDir, backupDir });

    const outsideContent = 'outside through symlink\n';
    const outsidePath = join(root, 'outside-target.txt');
    writeFileSync(outsidePath, outsideContent, 'utf-8');
    symlinkSync(outsidePath, join(capture.treeDir, 'vault', 'escape-link'));
    const manifestPath = join(backupDir, COMPANION_TREE_MANIFEST_NAME);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as CompanionTreeManifest;
    manifest.files.push({
      path: 'vault/escape-link',
      sizeBytes: outsideContent.length,
      sha256: createHash('sha256').update(outsideContent).digest('hex'),
    });
    manifest.fileCount += 1;
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf-8');

    await expect(verifyCompanionTreeSnapshot(backupDir)).rejects
      .toThrow('Companion tree manifest entry escapes the capture root: vault/escape-link');
  });

  it('fails when a file of the manifest is missing or has become a link', async () => {
    const root = makeRoot('psfn-companion-tree-replaced');
    const companionDataDir = seedCompanionData(root);
    const backupDir = join(root, 'backup-snapshot');
    const { treeDir } = await captureCompanionTree({ companionDataDir, backupDir });
    const notePath = join(treeDir, 'vault', 'note.md');

    rmSync(notePath);
    await expect(verifyCompanionTreeSnapshot(backupDir)).rejects
      .toThrow('Manifested file missing from companion tree capture: vault/note.md');
    symlinkSync(join(root, 'nowhere'), notePath);
    await expect(verifyCompanionTreeSnapshot(backupDir)).rejects
      .toThrow('Manifested file missing from companion tree capture: vault/note.md');
    rmSync(notePath);
    symlinkSync(join(treeDir, 'companion.json'), notePath);
    await expect(verifyCompanionTreeSnapshot(backupDir)).rejects
      .toThrow('Companion tree manifest entry is not a regular file: vault/note.md');
  });

  it('lets other work run while it checks the paths of a long manifest', async () => {
    const root = makeRoot('psfn-companion-tree-long');
    const companionDataDir = seedCompanionData(root);
    const backupDir = join(root, 'backup-snapshot');
    await captureCompanionTree({ companionDataDir, backupDir });
    const manifestPath = join(backupDir, COMPANION_TREE_MANIFEST_NAME);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as CompanionTreeManifest;
    manifest.files = Array.from({ length: 10_000 }, (_, index) => ({
      path: `pages/${index}.md`,
      sizeBytes: 0,
      sha256: '',
    }));
    // Everything before it is only looked at in memory.
    manifest.files.push({ path: '../escape.txt', sizeBytes: 0, sha256: '' });
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf-8');

    let turns = 0;
    let checking = true;
    const takeTurn = (): void => {
      if (!checking) return;
      turns += 1;
      setImmediate(takeTurn);
    };
    takeTurn();
    await expect(verifyCompanionTreeSnapshot(backupDir)).rejects
      .toThrow('Companion tree manifest entry escapes the capture root: ../escape.txt');
    checking = false;
    expect(turns).toBeGreaterThan(20);
  });

  it('fails when unmanifested files appear in the capture', async () => {
    const root = makeRoot('psfn-companion-tree-unmanifested');
    const companionDataDir = seedCompanionData(root);
    const backupDir = join(root, 'backup-snapshot');
    mkdirSync(backupDir, { recursive: true });

    const capture = await captureCompanionTree({ companionDataDir, backupDir });
    writeFileSync(join(capture.treeDir, 'sneaky.txt'), 'not in manifest', 'utf-8');

    await expect(verifyCompanionTreeSnapshot(backupDir)).rejects
      .toThrow('Unmanifested file present in companion tree capture: sneaky.txt');
  });

  it('fails closed when the companion data directory is missing', async () => {
    const root = makeRoot('psfn-companion-tree-missing');
    mkdirSync(root, { recursive: true });

    await expect(captureCompanionTree({
      companionDataDir: join(root, 'nope'),
      backupDir: join(root, 'backup-snapshot'),
    })).rejects.toThrow('Companion data directory missing');
  });

  it('captures workspace wiki and personal files while excluding dependency, VCS, cache, and temp directories', async () => {
    const root = makeRoot('psfn-workspace-tree');
    const workspacePath = join(root, 'workspace');
    const backupDir = join(root, 'backup-snapshot');
    mkdirSync(join(workspacePath, 'knowledge', 'wiki', 'documents'), { recursive: true });
    mkdirSync(join(workspacePath, 'docs'), { recursive: true });
    mkdirSync(join(workspacePath, 'downloads'), { recursive: true });
    mkdirSync(join(workspacePath, 'images'), { recursive: true });
    mkdirSync(join(workspacePath, 'journal'), { recursive: true });
    mkdirSync(join(workspacePath, 'scratchpad'), { recursive: true });
    mkdirSync(join(workspacePath, 'skills'), { recursive: true });
    mkdirSync(join(workspacePath, 'modules'), { recursive: true });
    mkdirSync(join(workspacePath, 'experiments'), { recursive: true });
    mkdirSync(join(workspacePath, '.git'), { recursive: true });
    mkdirSync(join(workspacePath, 'project', 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(workspacePath, '.cache'), { recursive: true });
    mkdirSync(join(workspacePath, 'tmp'), { recursive: true });
    mkdirSync(join(workspacePath, '.psfn', 'temp-artifacts'), { recursive: true });
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(workspacePath, 'knowledge', 'wiki', 'documents', 'internal.md'), 'wiki\n', 'utf-8');
    writeFileSync(join(workspacePath, 'docs', 'note.md'), 'doc\n', 'utf-8');
    writeFileSync(join(workspacePath, 'downloads', 'source.pdf'), 'pdf\n', 'utf-8');
    writeFileSync(join(workspacePath, 'images', 'saved.png'), 'png\n', 'utf-8');
    writeFileSync(join(workspacePath, 'journal', 'entry.md'), 'journal\n', 'utf-8');
    writeFileSync(join(workspacePath, 'scratchpad', 'scratch.md'), 'scratch\n', 'utf-8');
    writeFileSync(join(workspacePath, 'skills', 'personal.md'), 'skill\n', 'utf-8');
    writeFileSync(join(workspacePath, 'modules', 'module.ts'), 'module\n', 'utf-8');
    writeFileSync(join(workspacePath, 'experiments', 'exp.md'), 'experiment\n', 'utf-8');
    writeFileSync(join(workspacePath, '.git', 'config'), 'git\n', 'utf-8');
    writeFileSync(join(workspacePath, 'project', 'node_modules', 'pkg', 'index.js'), 'dependency\n', 'utf-8');
    writeFileSync(join(workspacePath, '.cache', 'cached'), 'cache\n', 'utf-8');
    writeFileSync(join(workspacePath, 'tmp', 'temp.txt'), 'temp\n', 'utf-8');
    writeFileSync(join(workspacePath, '.psfn', 'temp-artifacts', 'generated.tmp'), 'temp\n', 'utf-8');

    const result = await captureWorkspaceTree({
      workspacePath,
      backupDir,
      now: () => Date.UTC(2026, 5, 28, 1, 2, 3),
    });

    expect(existsSync(join(result.treeDir, 'knowledge', 'wiki', 'documents', 'internal.md'))).toBe(true);
    expect(existsSync(join(result.treeDir, 'docs', 'note.md'))).toBe(true);
    expect(existsSync(join(result.treeDir, '.git'))).toBe(false);
    expect(existsSync(join(result.treeDir, 'project', 'node_modules'))).toBe(false);
    expect(existsSync(join(result.treeDir, '.cache'))).toBe(false);
    expect(existsSync(join(result.treeDir, 'tmp'))).toBe(false);
    expect(existsSync(join(result.treeDir, '.psfn', 'temp-artifacts'))).toBe(false);

    const manifest = JSON.parse(
      readFileSync(join(backupDir, WORKSPACE_TREE_MANIFEST_NAME), 'utf-8'),
    ) as WorkspaceTreeManifest;
    expect(manifest.files.map(entry => entry.path)).toEqual([
      'docs/note.md',
      'downloads/source.pdf',
      'experiments/exp.md',
      'images/saved.png',
      'journal/entry.md',
      'knowledge/wiki/documents/internal.md',
      'modules/module.ts',
      'scratchpad/scratch.md',
      'skills/personal.md',
    ]);
    expect(manifest.excludedPaths).toEqual([
      '.cache',
      '.git',
      '.psfn/temp-artifacts',
      'project/node_modules',
      'tmp',
    ]);
    expect((await verifyWorkspaceTreeSnapshot(backupDir)).verifiedFileCount).toBe(9);
  });
});
