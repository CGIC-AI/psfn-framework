import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JournalEntry } from '../../../core/session/types.js';
import {
  buildSessionHmacKeyring,
  signJournalEntry,
  type SessionHmacKeyring,
} from '../../../persistence/journals/journal-utils.js';
import { GatewayClientSessionIntegrityRuntime } from './session-integrity-runtime.js';

/**
 * psfn-framework-ebjki regression: the synchronous session-integrity bridge
 * once copied each worker reply into a fixed 64 KiB SharedArrayBuffer and
 * silently truncated larger replies, so signing a large journal entry failed
 * with "Unterminated string in JSON". Its Unix-socket reader also decoded each
 * chunk independently, corrupting a multibyte character split across chunks.
 *
 * The gateway side runs in a child process because `sign`/`verify` block this
 * thread in `Atomics.wait`. It uses the real NDJSON socket server and the real
 * `session.hmac.*` handlers; this side uses the real runtime and worker.
 */
const GATEWAY_CHILD_SOURCE = `
(async () => {
  const env = process.env;
  const { createSocketServer } = await import(env.TRANSPORT_MODULE_URL);
  const { registerSessionHmacMethods } = await import(env.SESSION_HMAC_MODULE_URL);
  const { buildSessionHmacKeyring } = await import(env.JOURNAL_UTILS_MODULE_URL);
  const { JSONRPCClient, JSONRPCServer, JSONRPCServerAndClient } = await import('json-rpc-2.0');
  const sessionHmacKeyring = buildSessionHmacKeyring({ singleKey: env.SESSION_HMAC_TEST_KEY });
  const server = createSocketServer(env.GATEWAY_SOCKET_PATH, (conn) => {
    const target = new JSONRPCServerAndClient(
      new JSONRPCServer(),
      new JSONRPCClient((payload) => {
        conn.send(payload);
      }),
    );
    target.addMethod('gateway.client.identify', () => ({ ok: true }));
    registerSessionHmacMethods({ target, sessionHmacKeyring });
    conn.onMessage((message) => {
      void target.receiveAndSend(message);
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
      TRANSPORT_MODULE_URL: moduleUrl('../transport.ts'),
      SESSION_HMAC_MODULE_URL: moduleUrl('../methods/session-hmac.ts'),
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
  let child: ChildProcess | null = null;
  let runtime: GatewayClientSessionIntegrityRuntime;
  let keyring: SessionHmacKeyring;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'session-integrity-transport-'));
    const socketPath = join(tempDir, 'gateway.sock');
    child = await startGatewayChild(socketPath);
    keyring = buildSessionHmacKeyring({ singleKey: TEST_HMAC_KEY })!;
    runtime = new GatewayClientSessionIntegrityRuntime({
      endpoint: { kind: 'unix', socketPath },
      rpcTimeoutMs: SESSION_INTEGRITY_RPC_TIMEOUT_MS,
    });
  });

  afterAll(() => {
    runtime.destroy();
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
});
