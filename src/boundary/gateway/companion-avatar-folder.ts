import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveCompanionAvatarDir } from '../../persistence/layout.js';
import {
  parseAvatarManifest,
  type OperatorAvatarManifest,
} from '../../shared/contracts/avatar-manifest.js';
import {
  openContainedFile,
  sameFile,
  type OpenedContainedFile,
} from '../../shared/utils/contained-file.js';
import { toErrorMessage } from '../../shared/utils/errors.js';

const MANIFEST_BYTES = 256 * 1024;
const PIECE_BYTES = 64 * 1024;
/** File times move in steps, on some file systems of a whole second. */
const SETTLED_AFTER_MS = 1_000;

/**
 * The content of an opened file, piece by piece. The last piece comes only if
 * nobody has written to the file since it was opened, so no reader ever gets a
 * complete mixture of two versions.
 */
export async function* contentOf({ handle, stats }: OpenedContainedFile): AsyncGenerator<Buffer> {
  let position = 0;
  while (position < stats.size) {
    const { bytesRead, buffer } = await handle.read({
      buffer: Buffer.allocUnsafe(Math.min(PIECE_BYTES, stats.size - position)),
      position,
    });
    position += bytesRead;
    if (bytesRead === 0 || (position === stats.size && !sameFile(stats, await handle.stat()))) {
      throw new Error('it changed while it was being read');
    }
    yield buffer.subarray(0, bytesRead);
  }
}

/** An fs error names the path in its message. Only its code may travel on, never the error itself. */
function reasonOf(error: unknown): string {
  const { code } = error as NodeJS.ErrnoException;
  return typeof code === 'string' ? code : toErrorMessage(error);
}

/**
 * The avatar folder of one companion. Nothing a caller sends ever becomes a
 * path: a hash selects an entry of the manifest, and the manifest names the
 * file. Every refusal is an error whose message is free of names and paths.
 */
export class CompanionAvatarFolder {
  /** By file name: a replaced file is another file and is hashed again. */
  private readonly hashes = new Map<string, { stats: Stats; sha256: Promise<string> }>();

  constructor(private readonly companionDataDir: string) {}

  /** `undefined` if the operator has not given her an avatar. */
  async readManifest(): Promise<OperatorAvatarManifest | undefined> {
    let opened: OpenedContainedFile;
    try {
      opened = await this.open('manifest.json');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error(`avatar manifest: ${reasonOf(error)}`);
    }
    try {
      if (opened.stats.size > MANIFEST_BYTES) throw new Error('avatar manifest: it is larger than 256 KiB');
      const pieces: Buffer[] = [];
      for await (const piece of contentOf(opened)) pieces.push(piece);
      return parseAvatarManifest(parseJson(Buffer.concat(pieces).toString('utf8')));
    } finally {
      await opened.handle.close();
    }
  }

  /** The file with this hash, checked and open. The caller closes its handle. */
  async openFile(sha256: string): Promise<OpenedContainedFile | undefined> {
    const listed = (await this.readManifest())?.files.get(sha256);
    if (!listed) return undefined;
    let opened: OpenedContainedFile | undefined;
    try {
      opened = await this.open(listed.file);
      if (opened.stats.size !== listed.bytes) throw new Error('its size is not the one in the manifest');
      if (await this.hashOf(listed.file, opened) !== sha256) {
        throw new Error('its content does not have the sha256 in the manifest');
      }
      return opened;
    } catch (error) {
      await opened?.handle.close();
      throw new Error(`avatar file ${listed.id}: ${reasonOf(error)}`);
    }
  }

  private async open(file: string): Promise<OpenedContainedFile> {
    const root = await realpath(this.companionDataDir);
    const path = join(resolveCompanionAvatarDir(root), file);
    const opened = await openContainedFile({ path, root });
    if (opened.canonicalPath !== path) {
      await opened.handle.close();
      throw new Error('a symbolic link leads to it');
    }
    return opened;
  }

  /**
   * Reads the whole file once and remembers the result for as long as the file
   * stays the same. Right after a write another one could leave the same times,
   * so nothing is remembered yet.
   */
  private async hashOf(file: string, opened: OpenedContainedFile): Promise<string> {
    if (Date.now() - opened.stats.ctimeMs < SETTLED_AFTER_MS) return await hashContent(opened);
    const known = this.hashes.get(file);
    if (known && sameFile(known.stats, opened.stats)) return await known.sha256;
    const sha256 = hashContent(opened);
    this.hashes.set(file, { stats: opened.stats, sha256 });
    try {
      return await sha256;
    } catch (error) {
      if (this.hashes.get(file)?.sha256 === sha256) this.hashes.delete(file);
      throw error;
    }
  }
}

async function hashContent(opened: OpenedContainedFile): Promise<string> {
  const hash = createHash('sha256');
  for await (const piece of contentOf(opened)) hash.update(piece);
  return hash.digest('hex');
}

/** V8 quotes the text in its message, and that text holds the file names. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('avatar manifest: manifest.json is not valid JSON');
  }
}
