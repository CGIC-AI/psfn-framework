import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { runInThisContext } from 'node:vm';
import { Worker, type MessagePort } from 'node:worker_threads';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { JournalEntry } from '../../../core/session/types.js';
import { createFilesystemSessionArchivePort } from '../../../persistence/journals/journal/port.js';
import {
  buildSessionHmacKeyring,
  signJournalEntry,
  verifyJournalEntryIntegrity,
  type SessionHmacKeyring,
} from '../../../persistence/journals/journal-utils.js';
import type { SessionIntegrityProvider } from '../../../persistence/sessions/store.js';
import { SessionJournalRuntime } from '../../../persistence/sessions/store/journal-runtime.js';
import type { SessionIntegrityFailureEvent } from '../../../shared/contracts/session-integrity.js';
import {
  SESSION_INTEGRITY_VERIFY_CACHE_MAX_ENTRIES,
  SESSION_INTEGRITY_WORKER_SOURCE,
} from '../session-integrity-worker-source.js';
import { GATEWAY_RPC_MAX_FRAME_BYTES } from '../transport-framing.js';
import {
  GatewayClientSessionIntegrityRuntime,
  type SessionIntegritySyncRequest,
} from './session-integrity-runtime.js';

/**
 * psfn-framework-ebjki regression: the synchronous session-integrity bridge
 * once copied each worker reply into a fixed 64 KiB SharedArrayBuffer and
 * silently truncated larger replies, so signing a large journal entry failed
 * with "Unterminated string in JSON". Its Unix-socket reader also decoded each
 * chunk independently, corrupting a multibyte character split across chunks.
 *
 * The gateway side runs in a child process because `sign`/`verify` block this
 * thread in `Atomics.wait`. It uses the real NDJSON socket server, the real
 * `session.hmac.*` handlers and the real limits of a connection; this side uses
 * the real runtime and worker. A line may tell it to fail once, or to stand
 * still: then it takes everything from that line on at once, when a signature is
 * asked for the second time.
 */
const GATEWAY_CHILD_SOURCE = `
(async () => {
  const env = process.env;
  const { createSocketServer } = await import(env.TRANSPORT_MODULE_URL);
  const { registerSessionHmacMethods } = await import(env.SESSION_HMAC_MODULE_URL);
  const { buildSessionHmacKeyring } = await import(env.JOURNAL_UTILS_MODULE_URL);
  const { GatewayConnectionWork } = await import(env.CONNECTION_WORK_MODULE_URL);
  const { GatewayRpcWorkBudget } = await import(env.WORK_BUDGET_MODULE_URL);
  const { JSONRPCClient, JSONRPCServer, JSONRPCServerAndClient } = await import('json-rpc-2.0');
  const sessionHmacKeyring = buildSessionHmacKeyring({ singleKey: env.SESSION_HMAC_TEST_KEY });
  const budget = new GatewayRpcWorkBudget();
  const failures = new Set([env.HANG_UP_ONCE, env.STAY_SILENT_ONCE]);
  const server = createSocketServer(env.GATEWAY_SOCKET_PATH, (conn) => {
    const target = new JSONRPCServerAndClient(
      new JSONRPCServer({ errorListener: () => {} }),
      new JSONRPCClient((payload) => {
        conn.send(payload);
      }),
    );
    target.addMethod('gateway.client.identify', () => ({ ok: true }));
    registerSessionHmacMethods({ target, sessionHmacKeyring });
    const work = new GatewayConnectionWork(
      budget,
      (message) => target.receiveAndSend(message),
      () => () => {},
      () => conn.destroy(),
    );
    conn.on('close', () => work.close());
    let waiting = null;
    conn.onMessage((message, bytes) => {
      const content = message.params?.entry?.content;
      if (failures.delete(content)) {
        if (content === env.HANG_UP_ONCE) conn.destroy();
        return;
      }
      if (content === env.STAND_STILL) waiting ??= [];
      const frames = waiting ?? [];
      frames.push([message, bytes]);
      if (waiting && frames.filter(([{ method }]) => method === 'session.hmac.sign').length < 2) return;
      waiting = null;
      for (const [frame, size] of frames) work.accept(frame, size, 'request');
    });
  });
  server.once('listening', () => process.stdout.write('ready\\n'));
})().catch((error) => {
  process.stdout.write('child_setup_failed ' + String(error) + '\\n');
  process.exit(3);
});
`;

const TEST_HMAC_KEY = 'session-integrity-transport-test-key';
// Each content character encodes to three UTF-8 bytes, so replies span many
// socket reads and the leading pad varies where a read boundary falls.
const MULTIBYTE_CHARACTER = 'あ';
const JUST_OVER_RESPONSE_LIMIT_CHARACTERS = 23_000;
const SEVERAL_HUNDRED_KIB_CHARACTERS = 120_000;
const BURST_SIGN_REQUESTS = 2_000;
const SESSION_INTEGRITY_RPC_TIMEOUT_MS = 5_000;
const TALK = 'api:whole-conversation';
const HANG_UP_ONCE = 'hang up once';
const STAY_SILENT_ONCE = 'stay silent once';
const STAND_STILL = 'stand still';

function moduleUrl(relativePath: string): string {
  return new URL(relativePath, import.meta.url).href;
}

function startGatewayChild(socketPath: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', GATEWAY_CHILD_SOURCE], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      GATEWAY_SOCKET_PATH: socketPath,
      SESSION_HMAC_TEST_KEY: TEST_HMAC_KEY,
      HANG_UP_ONCE,
      STAY_SILENT_ONCE,
      STAND_STILL,
      TRANSPORT_MODULE_URL: moduleUrl('../transport.ts'),
      SESSION_HMAC_MODULE_URL: moduleUrl('../methods/session-hmac.ts'),
      CONNECTION_WORK_MODULE_URL: moduleUrl('../server/connection-work.ts'),
      WORK_BUDGET_MODULE_URL: moduleUrl('../server/work-budget.ts'),
      JOURNAL_UTILS_MODULE_URL: moduleUrl('../../../persistence/journals/journal-utils.ts'),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout! });
    lines.on('line', (line) => {
      if (line === 'ready') resolve(child);
      else if (line.startsWith('child_setup_failed')) reject(new Error(line));
    });
    child.once('exit', (code) => reject(new Error(`gateway child exited before ready (code ${code})`)));
  });
}

function largeEntry(id: number, padLength: number, characters: number): JournalEntry {
  return {
    type: 'message',
    id,
    channelId: 'api:large-entry',
    role: 'assistant',
    content: `${'p'.repeat(padLength)}${MULTIBYTE_CHARACTER.repeat(characters)}`,
    timestamp: 1_000 + id,
  };
}

describe('GatewayClientSessionIntegrityRuntime over a real gateway socket', () => {
  let tempDir: string;
  let socketPath: string;
  let child: ChildProcess | null = null;
  let runtime: GatewayClientSessionIntegrityRuntime;
  let keyring: SessionHmacKeyring;
  const startedRuntimes: GatewayClientSessionIntegrityRuntime[] = [];

  function startRuntime(rpcTimeoutMs = SESSION_INTEGRITY_RPC_TIMEOUT_MS): GatewayClientSessionIntegrityRuntime {
    const started = new GatewayClientSessionIntegrityRuntime({
      endpoint: { kind: 'unix', socketPath },
      rpcTimeoutMs,
      signMaxRetries: 3,
      signRetryBaseDelayMs: 1,
    });
    startedRuntimes.push(started);
    return started;
  }

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'session-integrity-transport-'));
    socketPath = join(tempDir, 'gateway.sock');
    child = await startGatewayChild(socketPath);
    keyring = buildSessionHmacKeyring({ singleKey: TEST_HMAC_KEY })!;
    runtime = startRuntime();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    for (const started of startedRuntimes) started.destroy();
    child?.kill('SIGKILL');
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each([
    { label: 'just over 64 KiB', characters: JUST_OVER_RESPONSE_LIMIT_CHARACTERS, minimumBytes: 64 * 1024 },
    { label: 'several hundred KiB', characters: SEVERAL_HUNDRED_KIB_CHARACTERS, minimumBytes: 256 * 1024 },
  ])('signs and verifies a chain of $label journal entries without altering them', ({ characters, minimumBytes }) => {
    const provider = runtime.createProvider();
    let previousHmac: string | null = null;

    for (const padLength of [0, 1, 2]) {
      const entry = largeEntry(characters + padLength, padLength, characters);
      expect(Buffer.byteLength(JSON.stringify(entry), 'utf8')).toBeGreaterThan(minimumBytes);

      const signed = provider.sign(entry, previousHmac);

      expect(signed).toEqual(signJournalEntry(entry, keyring, previousHmac));
      expect(signed.content).toBe(entry.content);
      expect(provider.verify(signed, previousHmac)).toMatchObject({ verified: true, observedHmac: signed._hmac });
      previousHmac = signed._hmac ?? null;
    }
  });

  it('delivers every reply of a synchronous burst of small signing requests', () => {
    const provider = runtime.createProvider();
    let previousHmac: string | null = null;

    for (let id = 1; id <= BURST_SIGN_REQUESTS; id += 1) {
      const entry: JournalEntry = {
        type: 'message',
        id,
        channelId: 'api:burst',
        role: 'user',
        content: `burst ${id}`,
        timestamp: 1_000 + id,
      };
      const signed = provider.sign(entry, previousHmac);
      expect(signed._hmac).toBe(signJournalEntry(entry, keyring, previousHmac)._hmac);
      previousHmac = signed._hmac ?? null;
    }
  });

  describe('loading a whole conversation', () => {
    const FIRST_FILE_LINES = 200;

    function signTalk(changes: ReadonlyMap<number, Record<string, unknown>> = new Map()): string[] {
      let previousHmac: string | null = null;
      return Array.from({ length: 300 }, (_, index) => {
        const entry = {
          type: 'message',
          id: index + 1,
          channelId: TALK,
          role: 'user',
          content: `line ${index}`,
          timestamp: 1_000 + index,
          ...changes.get(index),
        } as JournalEntry;
        const signed = signJournalEntry(entry, keyring, previousHmac);
        previousHmac = signed._hmac ?? null;
        return JSON.stringify(signed);
      });
    }

    function load(lines: readonly string[], loading: GatewayClientSessionIntegrityRuntime, lookAhead = true) {
      const files = [lines.slice(0, FIRST_FILE_LINES), lines.slice(FIRST_FILE_LINES)].map((part, index) => {
        const file = join(tempDir, `talk-${index}.jsonl`);
        writeFileSync(file, `${part.join('\n')}\n`, 'utf8');
        return file;
      });
      const singleChecks = vi.spyOn(loading, 'requestSync');
      const { sign, verify, verifyAhead } = loading.createProvider();
      const incidents: SessionIntegrityFailureEvent[] = [];
      const journals = new SessionJournalRuntime(
        lookAhead && verifyAhead ? { sign, verify, verifyAhead } : { sign, verify },
        createFilesystemSessionArchivePort(),
        { recordIntegrityFailure: event => { incidents.push({ ...event, detectedAtMs: 0 }); } },
      );
      let talk: unknown;
      try {
        const { entries, lastHmac } = journals.loadChannelChain(files.map(file => journals.openArchive(TALK, file)));
        talk = { contents: entries.map(entry => entry.content), lastHmac };
      } catch (error) {
        talk = error;
      }
      return {
        result: { talk, incidents },
        checkedAlone: singleChecks.mock.calls.map(([, { entry }]) => (entry as JournalEntry).id),
      };
    }

    it('does not wait for every line', () => {
      const { result, checkedAlone } = load(signTalk(), startRuntime());

      expect(result).toEqual({
        talk: { contents: Array.from({ length: 300 }, (_, index) => `line ${index}`), lastHmac: expect.any(String) },
        incidents: [],
      });
      // The first line of a file shows that the gateway answers.
      expect(checkedAlone).toEqual([1, FIRST_FILE_LINES + 1]);
    });

    it.each([0, 1, 127, 128, 199, 200, 299])('fences and reports a changed line %i as single checks do', (index) => {
      const lines = signTalk();
      lines[index] = lines[index]!.replace(`line ${index}`, 'another text');

      const { result, checkedAlone } = load(lines, startRuntime());

      expect(result).toEqual(load(lines, startRuntime(), false).result);
      expect(result.incidents).toMatchObject([{ firstFailedEntryId: index + 1 }]);
      // Only a check of its own may condemn a line.
      expect(new Set(checkedAlone)).toEqual(new Set([1, FIRST_FILE_LINES + 1, index + 1]));
    });

    it.each([0, 127, 128, 199, 200, 299])('treats a broken line %i as single checks do', (index) => {
      const lines = signTalk();
      lines[index] = lines[index]!.slice(0, 40);

      expect(load(lines, startRuntime()).result).toEqual(load(lines, startRuntime(), false).result);
    });

    it('fails on a line that the gateway refuses as single checks do', () => {
      const lines = signTalk(new Map([[150, { surprise: true }]]));

      const { result } = load(lines, startRuntime());

      expect(result.talk).toBeInstanceOf(Error);
      expect(result).toEqual(load(lines, startRuntime(), false).result);
    });

    it.each([
      { gateway: 'hangs up', content: HANG_UP_ONCE },
      { gateway: 'does not answer', content: STAY_SILENT_ONCE },
    ])('goes on line by line when the gateway $gateway', ({ content }) => {
      const lines = signTalk(new Map([[150, { content }]]));

      const { result, checkedAlone } = load(lines, startRuntime(1_000));

      expect(result).toEqual(load(lines, startRuntime(), false).result);
      expect(result.incidents).toEqual([]);
      expect(checkedAlone).toContain(151);
      expect(checkedAlone.length).toBeLessThan(FIRST_FILE_LINES);
    });

    it.each([0, 150])('keeps the connection for the next message when the gateway stands still from line %i on', (index) => {
      const lines = signTalk(new Map([[index, { content: STAND_STILL }]]));
      const standing = startRuntime(500);

      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(load(lines, standing).result.talk).toBeInstanceOf(Error);
      }
      const next = largeEntry(301, 0, 1);
      expect(standing.createProvider().sign(next, null)).toEqual(signJournalEntry(next, keyring, null));
    });

    it('asks together for what a slow gateway did not get to', () => {
      vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(({ stateBuffer, replyPort, calls }: {
        stateBuffer: SharedArrayBuffer;
        replyPort: MessagePort;
        calls: ReadonlyArray<{ entry: JournalEntry; previousHmac: string | null }>;
      }) => {
        const responses = calls.slice(0, 30)
          .map(({ entry, previousHmac }) => ({ result: verifyJournalEntryIntegrity(entry, keyring, previousHmac) }));
        replyPort.postMessage({ ok: true, responses });
        Atomics.store(new Int32Array(stateBuffer), 0, 1);
      });

      const { result, checkedAlone } = load(signTalk(), startRuntime());

      expect(result.incidents).toEqual([]);
      expect(result.talk).toMatchObject({ contents: { length: 300 } });
      expect(checkedAlone).toEqual([1, FIRST_FILE_LINES + 1]);
    });

    it('leaves a line that is too long to go with others to its own check', () => {
      const content = 'x'.repeat(GATEWAY_RPC_MAX_FRAME_BYTES / 4);

      const { result, checkedAlone } = load(signTalk(new Map([[150, { content }]])), startRuntime());

      expect(result.incidents).toEqual([]);
      expect(checkedAlone).toEqual([1, 151, FIRST_FILE_LINES + 1]);
    });
  });
});

describe('the worker of GatewayClientSessionIntegrityRuntime', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops asking a slow gateway while the last answers can still arrive in time', async () => {
    vi.useFakeTimers();
    const timeoutMs = 3_000;
    const socket = Object.assign(new EventEmitter(), {
      setEncoding: () => {},
      write: (frame: string) => {
        const { id } = JSON.parse(frame) as { id: string };
        setTimeout(() => { socket.emit('data', `${JSON.stringify({ id, result: {} })}\n`); }, 400);
      },
    });
    const parentPort = new EventEmitter();
    const modules: Record<string, unknown> = {
      'node:net': {
        createConnection: () => {
          queueMicrotask(() => { socket.emit('connect'); });
          return socket;
        },
      },
      'node:worker_threads': { parentPort },
      ws: {},
    };
    // The code of the worker runs on this thread, where the test sets the clock.
    const startWorker = runInThisContext(`(require) => {${SESSION_INTEGRITY_WORKER_SOURCE}}`) as (
      require: (name: string) => unknown,
    ) => void;
    startWorker(name => modules[name]);

    const replyPort = { postMessage: vi.fn() };
    parentPort.emit('message', {
      stateBuffer: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
      replyPort,
      endpoint: { kind: 'unix', socketPath: 'gateway.sock' },
      method: 'session.hmac.verify',
      calls: Array.from({ length: 128 }, () => ({})),
      requestId: 1,
      timeoutMs,
    });
    await vi.advanceTimersByTimeAsync(timeoutMs);

    expect(replyPort.postMessage).toHaveBeenCalledWith({ ok: true, responses: expect.any(Array) });
    const [{ responses }] = replyPort.postMessage.mock.calls[0] as [{ responses: unknown[] }];
    expect(responses.length).toBeGreaterThan(8);
    expect(responses.length).toBeLessThan(128);
  });
});

describe('finished checks of GatewayClientSessionIntegrityRuntime', () => {
  function countChecks() {
    const asked = vi.fn((_method: string, params: Record<string, unknown>) => (
      { verified: true, observedHmac: (params.entry as JournalEntry)._hmac }
    ));
    const provider = new GatewayClientSessionIntegrityRuntime({ endpoint: null, rpcTimeoutMs: 1_000 })
      .createProvider(asked as SessionIntegritySyncRequest);
    return { asked, provider };
  }

  function line(id: number, other: Record<string, unknown> = {}): JournalEntry {
    return {
      type: 'message', id, channelId: TALK, role: 'user', content: 'text', timestamp: 1_000, _hmac: `hmac-${id}`, ...other,
    } as JournalEntry;
  }

  function checkAll(provider: SessionIntegrityProvider, lineCount: number): void {
    for (let id = 1; id <= lineCount; id += 1) provider.verify(line(id), id > 1 ? `hmac-${id - 1}` : null);
  }

  it('asks once for every line of a long conversation that is read again and again', () => {
    const { asked, provider } = countChecks();

    checkAll(provider, 9_055);
    checkAll(provider, 9_055);

    expect(asked).toHaveBeenCalledTimes(9_055);
  });

  it('asks again for a line that differs in anything, or stands behind another one', () => {
    const { asked, provider } = countChecks();
    const checks: Array<[JournalEntry, string | null]> = [
      [line(1), 'hmac-0'],
      [line(1), 'hmac-9'],
      [line(1), ''],
      [line(1), null],
      [line(1, { content: 'other text' }), 'hmac-0'],
      [line(1, { _hmac: 'hmac-9' }), 'hmac-0'],
      [line(1, { _hmacKeyVersion: 'v2' }), 'hmac-0'],
      [line(1, { authorId: null }), 'hmac-0'],
      [line(1, { surprise: true }), 'hmac-0'],
    ];

    for (const [entry, previousHmac] of [...checks, ...checks]) provider.verify(entry, previousHmac);

    expect(asked.mock.calls.map(([, params]) => [params.entry, params.previousHmac])).toEqual(checks);
  });

  it('forgets the check that was not needed for longest when it has too many', () => {
    const { asked, provider } = countChecks();
    checkAll(provider, SESSION_INTEGRITY_VERIFY_CACHE_MAX_ENTRIES);
    provider.verify(line(1), null);
    provider.verify(line(1), 'one more');
    asked.mockClear();

    provider.verify(line(1), null);
    expect(asked).not.toHaveBeenCalled();
    provider.verify(line(2), 'hmac-1');
    expect(asked).toHaveBeenCalledTimes(1);
  });
});
