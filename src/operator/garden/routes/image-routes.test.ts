import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer, get, type IncomingHttpHeaders, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePersonalImagesDir } from '../../../persistence/layout.js';
import { DEFAULT_REMOTE_IMAGE_MAX_BYTES } from '../../../primitives/images/inline-image.js';
import { openFilesBelow } from '../../../test-support/open-files.js';
import { AdminImagesDataService } from '../services/images-service.js';
import type { AdminGeneratedImageListData } from '../services/types.js';
import { buildAdminImageRoutes } from './image-routes.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../../shared/logger.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../shared/logger.js')>();
  return {
    ...original,
    createComponentLogger: (component: string) => {
      const logger = original.createComponentLogger(component);
      return component === 'GardenImages' ? { ...logger, warn } : logger;
    },
  };
});

/** More than the sockets between us can swallow. */
const LARGE = Buffer.alloc(DEFAULT_REMOTE_IMAGE_MAX_BYTES, 7);

describe('the gallery behind its routes', () => {
  let box: string;
  let server: Server;
  let origin: string;

  beforeEach(async () => {
    warn.mockClear();
    box = mkdtempSync(join(tmpdir(), 'psfn-gallery-routes-'));
    const routes = buildAdminImageRoutes({
      imagesService: new AdminImagesDataService({
        companionDataDir: join(box, 'companion'),
        config: fromAny({ workspacePath: join(box, 'workspace') }),
      }),
      withBody: () => undefined,
    });
    server = createServer((req, res) => {
      const { pathname } = new URL(req.url!, 'http://garden.example.test');
      const route = routes.find(candidate => candidate.method === req.method && candidate.match(pathname))!;
      route.handle(req, res, route.match(pathname)!);
    });
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await vi.waitFor(() => { expect(openFilesBelow(box)).toBe(0); });
    await new Promise(resolve => { server.close(resolve); });
    rmSync(box, { recursive: true, force: true });
  });

  function store(relativePath: string, content: string | Buffer, createdAt = '2026-12-24T10:00:00.000Z'): string {
    const path = join(resolvePersonalImagesDir(join(box, 'workspace')), relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    writeFileSync(`${path}.image-meta.json`, JSON.stringify({ schemaVersion: 1, createdAt }));
    return path;
  }

  const answerOf = async (path: string, headers: Record<string, string> = {}): Promise<IncomingMessage> => (
    await new Promise((resolve, reject) => {
      get(`${origin}${path}`, { headers, agent: false }, resolve).on('error', reject);
    })
  );

  async function ask(
    path: string,
    headers?: Record<string, string>,
  ): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
    const answer = await answerOf(path, headers);
    const body = Buffer.concat(await Array.fromAsync(answer as AsyncIterable<Buffer>)).toString('utf8');
    return { status: answer.statusCode!, headers: answer.headers, body };
  }

  async function list(query = ''): Promise<AdminGeneratedImageListData> {
    const answer = await ask(`/api/admin/images/generated${query}`);
    expect(answer.status).toBe(200);
    return JSON.parse(answer.body) as AdminGeneratedImageListData;
  }

  const urlOfOnlyImage = async (): Promise<string> => (await list()).images[0]!.url;

  it('answers "not changed" for an image the browser has, without reading it', async () => {
    const path = store('2026-12-24/lighthouse.png', 'a lighthouse');
    const url = await urlOfOnlyImage();

    const first = await ask(url);
    expect(first).toMatchObject({
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': '12', 'cache-control': 'private, max-age=60' },
      body: 'a lighthouse',
    });
    const { etag } = first.headers;
    expect(etag).toBeDefined();

    const probe = await open(path);
    const read = vi.spyOn(Object.getPrototypeOf(probe) as typeof probe, 'read');
    await probe.close();
    try {
      expect(await ask(url, { 'If-None-Match': etag! })).toMatchObject({
        status: 304,
        headers: { etag, 'cache-control': 'private, max-age=60' },
        body: '',
      });
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it('sends the image that lies at an address now, not the one the browser has', async () => {
    const path = store('2026-12-24/lighthouse.png', 'the first image');
    const url = await urlOfOnlyImage();
    const { etag } = (await ask(url)).headers;

    writeFileSync(`${path}.new`, 'the other image');
    renameSync(`${path}.new`, path);

    const answer = await ask(url, { 'If-None-Match': etag! });
    expect(answer).toMatchObject({ status: 200, body: 'the other image' });
    expect(answer.headers.etag).not.toBe(etag);
  });

  it('sends an image whose name fits into no header', async () => {
    store('2026-12-24/Leuchtturm 灯台 "am Abend".png', 'a lighthouse');

    expect(await ask(await urlOfOnlyImage())).toMatchObject({ status: 200, body: 'a lighthouse' });
  });

  it('closes an image nobody waits for any more', async () => {
    store('2026-12-24/lighthouse.png', LARGE);
    const answer = await answerOf(await urlOfOnlyImage());
    expect(openFilesBelow(box)).toBe(1);

    answer.destroy();

    await vi.waitFor(() => { expect(openFilesBelow(box)).toBe(0); });
    expect(warn).not.toHaveBeenCalled();
  });

  it('breaks off when an image changes while it is sent', async () => {
    const path = store('2026-12-24/lighthouse.png', LARGE);
    const answer = await answerOf(await urlOfOnlyImage());

    appendFileSync(path, 'and somebody writes on');

    await expect(Array.fromAsync(answer)).rejects.toThrow('aborted');
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(
        'A generated image broke off while it was being sent',
        { reason: 'it changed while it was being read' },
      );
    });
  });

  it.each(['folder.png', '.hidden.png', '../outside.png', '2026-12-24/missing.png'])(
    'answers "not found" for an id made up to reach %s',
    async (relativePath) => {
      store('folder.png/inside.png', 'an image');
      store('.hidden.png', 'an unfinished image');
      store('../outside.png', 'an image outside');
      const id = Buffer.from(JSON.stringify({ rootKind: 'personal', relativePath })).toString('base64url');

      expect(await ask(`/api/admin/images/generated/${id}/blob`)).toMatchObject({
        status: 404,
        body: '{"error":"Generated image not found"}',
      });
    },
  );

  it('hands the list out in pages, newest first', async () => {
    const names = Array.from({ length: 70 }, (_, index) => `image-${index}.png`);
    for (const [index, name] of names.entries()) {
      store(`2026-12-24/attempt-${index}/${name}`, name, new Date(Date.UTC(2026, 11, 24, 0, index)).toISOString());
    }

    const pages = [await list()];
    for (let page = pages[0]!; page.nextCursor; pages.push(page)) {
      page = await list(`?cursor=${encodeURIComponent(page.nextCursor)}`);
    }

    expect(pages.map(({ images }) => images.length)).toEqual([30, 30, 10]);
    expect(pages.map(({ total }) => total)).toEqual([70, 70, 70]);
    expect(pages.flatMap(({ images }) => images.map(({ fileName }) => fileName))).toEqual(names.toReversed());
  });

  it.each(['', 'somewhere', Buffer.from('[1,2]').toString('base64url'), Buffer.from('{}').toString('base64url')])(
    'refuses a cursor it never gave out: "%s"',
    async (cursor) => {
      expect(await ask(`/api/admin/images/generated?cursor=${cursor}`)).toMatchObject({ status: 400 });
    },
  );
});
