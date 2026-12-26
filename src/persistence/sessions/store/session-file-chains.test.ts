import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileCalls } from '../../../test-support/recorded-file-calls.js';
import { makeRolledFilePath } from './channel-filenames.js';
import { fingerprintArchivePaths } from './channel-index-storage.js';
import { discoverSessionFileChains, type NamedChannels } from './session-file-chains.js';

vi.mock('node:fs', async (importOriginal) => {
  const { recordFileCalls } = await import('../../../test-support/recorded-file-calls.js');
  return recordFileCalls(await importOriginal<typeof import('node:fs')>());
});

const roots: string[] = [];

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.length = 0;
});

describe('discoverSessionFileChains', () => {
  it('inherits the root channel for an empty materialized active segment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-file-chain-'));
    roots.push(dir);
    const rootPath = join(dir, '20260325_api-empty-segment_user_000001.jsonl');
    const segmentPath = makeRolledFilePath(rootPath, 2);
    writeFileSync(rootPath, `${JSON.stringify({
      type: 'message',
      id: 1,
      channelId: 'api:empty-segment',
      role: 'assistant',
      content: 'completed turn',
      timestamp: 1,
    })}\n`, 'utf8');
    writeFileSync(segmentPath, '', 'utf8');

    const discovered = discoverSessionFileChains(dir);

    expect(discovered.incompleteChains).toEqual([]);
    expect(discovered.chains).toEqual([{
      channelId: 'api:empty-segment',
      rootFilename: basename(rootPath),
      filenames: [basename(rootPath), basename(segmentPath)],
      filePaths: [rootPath, segmentPath],
      archiveFingerprint: fingerprintArchivePaths([rootPath, segmentPath]),
    }]);
  });

  it('opens a file again only when it has changed, and believes the file every time it does', () => {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-file-chain-'));
    roots.push(dir);
    const line = (channelId: string): string => `${JSON.stringify({
      type: 'message', id: 1, channelId, role: 'user', content: 'hello', timestamp: 1,
    })}\n`;
    const [first, second, unnamed] = ['first', 'second', 'unnamed'].map(name => join(dir, `20260325_api-${name}_user_000001.jsonl`));
    writeFileSync(first!, line('api:first'));
    writeFileSync(second!, line('api:second'));
    writeFileSync(unnamed!, '');
    const namedChannels: NamedChannels = new Map();
    const listed = new Map([[basename(unnamed!), 'api:from-the-list']]);
    const ask = () => {
      fileCalls.clear();
      const { chains } = discoverSessionFileChains(dir, listed, { namedChannels });
      return { channels: chains.map(chain => chain.channelId), opened: [...fileCalls.opened], listings: fileCalls.listed.length };
    };

    expect(ask()).toEqual({
      channels: ['api:first', 'api:second', 'api:from-the-list'], opened: [first, second, unnamed], listings: 1,
    });
    // A file that names no channel is asked again every time: until it does, only the list says where it belongs.
    listed.set(basename(unnamed!), 'api:corrected-in-the-list');
    expect(ask()).toEqual({
      channels: ['api:first', 'api:second', 'api:corrected-in-the-list'], opened: [unnamed], listings: 1,
    });

    writeFileSync(unnamed!, line('api:third'));
    appendFileSync(first!, line('api:first'));
    writeFileSync(join(dir, 'beside'), line('api:other!'));
    renameSync(join(dir, 'beside'), second!);
    expect(ask()).toEqual({
      channels: ['api:first', 'api:other!', 'api:third'], opened: [first, second, unnamed], listings: 1,
    });
    rmSync(second!);
    expect(ask()).toEqual({ channels: ['api:first', 'api:third'], opened: [], listings: 1 });
    expect([...namedChannels.keys()]).toEqual([basename(first!), basename(unnamed!)]);
  });
});
