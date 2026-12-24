import { fromAny } from '@total-typescript/shoehorn';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runWithRequestContext } from '../../../primitives/llm/request-context.js';
import { readUtf8TextFilePage } from '../../integrations/filesystem/text-file-paging.js';
import type { SandboxFileRead } from '../../../shared/contracts/sandbox-analysis-contracts.js';
import { createToolchainCapabilities } from './toolchain.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('createToolchainCapabilities read_file', () => {
  it('reconstructs multi-page UTF-8 content with explicit cursors and makes page-zero retries visible', async () => {
    const root = mkdtempSync(join(tmpdir(), 'psfn-workbench-read-file-'));
    roots.push(root);
    const filePath = join(root, 'large.md');
    const expected = 'prefix🙂漢字 café e\u0301 — line\n'.repeat(15_000);
    writeFileSync(filePath, expected, 'utf8');

    const fileRead = vi.fn<SandboxFileRead>(
      async (_path, options) => readUtf8TextFilePage(
        filePath,
        options?.maxBytes ?? 200_000,
        options?.offsetBytes ?? 0,
      ),
    );
    const { read_file } = createToolchainCapabilities({
      gatewayCaps: {},
      fileRead,
      fsReadMaxBytes: 123_456,
    });

    const first = await read_file('large.md');
    const repeatedFirst = await read_file('large.md');
    expect(first).toEqual(repeatedFirst);
    expect(first).toMatchObject({
      offsetBytes: 0,
      eof: false,
      truncated: true,
    });
    expect('error' in first).toBe(false);
    if ('error' in first || first.nextOffsetBytes === null) {
      throw new Error('Expected a first page with a continuation cursor');
    }

    const pages = [first];
    let cursor: number | null = first.nextOffsetBytes;
    do {
      const page = await read_file('large.md', { offsetBytes: cursor });
      if ('error' in page) {
        throw new Error(page.error);
      }
      pages.push(page);
      cursor = page.nextOffsetBytes;
    } while (cursor !== null);

    expect(pages.length).toBeGreaterThanOrEqual(3);
    expect(pages.map(page => page.content).join('')).toBe(expected);
    expect(pages.every(page => Buffer.byteLength(page.content, 'utf8') <= 123_456)).toBe(true);
    expect(
      pages
        .filter(page => !page.eof)
        .every(page => page.nextOffsetBytes !== null && page.nextOffsetBytes > page.offsetBytes),
    ).toBe(true);
    expect(pages.at(-1)).toMatchObject({
      eof: true,
      truncated: false,
      nextOffsetBytes: null,
    });
    expect(fileRead.mock.calls.map(([, options]) => options)).toEqual([
      { maxBytes: 123_456, offsetBytes: 0 },
      { maxBytes: 123_456, offsetBytes: 0 },
      ...pages.slice(1).map(page => ({
        maxBytes: 123_456,
        offsetBytes: page.offsetBytes,
      })),
    ]);
  });

  it.each([undefined, 0, 200_001, 1.5])(
    'fails closed without a valid configured read cap (%s)',
    async (fsReadMaxBytes) => {
      const fileRead = vi.fn<SandboxFileRead>();
      const { read_file } = createToolchainCapabilities({
        gatewayCaps: {},
        fileRead,
        ...(fsReadMaxBytes !== undefined ? { fsReadMaxBytes } : {}),
      });

      await expect(read_file('held.txt')).resolves.toEqual({
        error: expect.stringContaining('fsReadMaxBytes must be a configured safe integer'),
      });
      expect(fileRead).not.toHaveBeenCalled();
    },
  );

  it('refuses journal paths and hides journal entries (75oi4)', async () => {
    const fileRead = vi.fn();
    const fsWrite = vi.fn();
    const fsList = vi.fn(async () => ({ paths: ['docs/a.md', 'journal/dream-pass-2026-09-25.md'] }));
    const { read_file, write_file, list_files } = createToolchainCapabilities({
      gatewayCaps: fromAny({ fsWrite, fsList }),
      fileRead,
      fsReadMaxBytes: 123_456,
    });
    expect(await read_file('journal/dream-pass-2026-09-25.md')).toEqual({ error: expect.stringContaining('journal tool') });
    expect(await write_file('journal/x.md', 'y')).toEqual({ ok: false, error: expect.stringContaining('journal tool') });
    expect(fileRead).not.toHaveBeenCalled();
    expect(fsWrite).not.toHaveBeenCalled();
    expect(await list_files('**/*.md')).toEqual({ paths: ['docs/a.md'] });
  });

  it('reads and lists no workspace file in a companion DM, whatever the sibling trust (2dkv1)', async () => {
    const page = { content: 'notes', offsetBytes: 0, nextOffsetBytes: null, eof: true, truncated: false };
    const fileRead = vi.fn(async () => fromAny(page));
    const fsList = vi.fn(async () => ({ paths: ['notes/operation.md'] }));
    const { read_file, list_files } = createToolchainCapabilities({
      gatewayCaps: fromAny({ fsList }),
      fileRead,
      fsReadMaxBytes: 123_456,
    });
    const inRoom = (channelId: string, audienceChannelId?: string) => runWithRequestContext({
      callType: 'tool', purpose: 'agent.turn', channelId, viewerTrustLevel: 'primary', viewerChannelPrivacy: 'private',
      ...(audienceChannelId ? { audienceChannelId } : {}),
    }, async () => ({ read: await read_file('notes/operation.md'), list: await list_files() }));

    const companionDm = 'companion-dm:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222';
    const refused = { error: expect.stringContaining('companion DM') };
    expect(await inRoom(companionDm)).toEqual({ read: refused, list: refused });
    expect(await inRoom('subagent:worker', companionDm)).toEqual({ read: refused, list: refused });
    expect(fileRead).not.toHaveBeenCalled();
    expect(fsList).not.toHaveBeenCalled();
    expect(await inRoom('api:owner')).toEqual({ read: page, list: { paths: ['notes/operation.md'] } });
  });
});
