import { createHash, randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// Only the external provider is a wire-protocol fixture. Browser requests,
// cookies, WebSockets, gateway, agent, Garden and Postgres are real services.
const COMPANION_ID = '11111111-1111-4111-8111-111111111111';
const SOCKET_PATH = `/companion-ui/companions/${COMPANION_ID}/ws`;
const UNKNOWN_SOCKET_PATH = '/companion-ui/companions/22222222-2222-4222-8222-222222222222/ws';
const adminToken = process.env.ADMIN_TOKEN;
if (!adminToken) throw new Error('Runtime browser tests require disposable administrator credentials');

interface Reply {
  content: string;
  channelId: string;
}
interface DurableTurn {
  record: {
    turnId: string;
    requestId: string;
    status: string;
    userMessage: { content: string };
    assistantMessage: { content: string };
  };
}

/** What crossed the wire for one message the page sent. */
interface WireTurn {
  readonly deltas: string[];
  readonly replies: Reply[];
  readonly failures: string[];
}

/** Follows every Companion UI socket the page opens from now on. */
function watchTurns(page: Page) {
  const byMessage = new Map<string, WireTurn>();
  const byRequest = new Map<string, WireTurn>();
  const watch = {
    sockets: 0,
    turn: (message: string): WireTurn => byMessage.get(message) ?? { deltas: [], replies: [], failures: [] },
  };
  page.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== SOCKET_PATH) return;
    watch.sockets += 1;
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload) as { resource?: string; requestId: string; body?: { content?: string } };
      if (frame.resource !== 'conversation.interact') return;
      const turn: WireTurn = { deltas: [], replies: [], failures: [] };
      byMessage.set(frame.body!.content!, turn);
      byRequest.set(frame.requestId, turn);
    });
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload) as {
        type?: string; requestId: string; ok?: boolean; result?: Reply; error?: { code: string }; text?: string;
      };
      const turn = byRequest.get(frame.requestId);
      if (!turn) return;
      if (frame.type === 'delta') turn.deltas.push(frame.text!);
      if (frame.type === 'result' && frame.ok && frame.result) turn.replies.push(frame.result);
      if (frame.type === 'result' && !frame.ok) turn.failures.push(frame.error!.code);
    });
  });
  return watch;
}

async function say(page: Page, message: string): Promise<void> {
  await page.getByRole('textbox', { name: 'Message your companion' }).fill(message);
  await page.getByRole('button', { name: 'Send message' }).click();
}

async function sessionStatus(page: Page): Promise<Record<string, unknown>> {
  return await page.evaluate(async () => {
    const response = await fetch('/v1/fleet-auth/session/status', { cache: 'no-store' });
    if (!response.ok) throw new Error(`Session status returned ${response.status}`);
    return await response.json() as Record<string, unknown>;
  });
}

async function signIn(page: Page): Promise<void> {
  await page.goto('/fleet/login/companion-ui');
  await page.getByLabel('Administrator token').fill(adminToken!);
  await Promise.all([
    page.waitForURL(/\/companion-ui\/$/u, { waitUntil: 'load' }),
    page.getByRole('button', { name: 'Login with administrator token' }).click(),
  ]);
  await expect(page.getByLabel('Connection ready', { exact: true })).toBeVisible();
  expect(await sessionStatus(page)).toMatchObject({
    state: 'signed_in', guestMode: 'disabled', websocketPath: SOCKET_PATH,
    human: { provider: 'admin_token', role: 'owner' },
  });
}

async function durableTurn(page: Page, channelId: string, message: string): Promise<DurableTurn | undefined> {
  const session = await page.evaluate(async path => {
    const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Garden returned ${response.status}`);
    return await response.json() as { turns: DurableTurn[] };
  }, `/companions/${COMPANION_ID}/garden/api/admin/sessions/${encodeURIComponent(channelId)}`);
  return session.turns.find(turn => turn.record.userMessage.content === message);
}

async function socketOutcome(page: Page, path: string, sendAction = false): Promise<unknown> {
  return await page.evaluate(({ path, sendAction }) => new Promise(resolve => {
    const socket = new WebSocket(`${location.origin.replace(/^http/u, 'ws')}${path}`);
    const timer = setTimeout(() => finish({ kind: 'timeout' }), 10_000);
    function finish(value: unknown) {
      clearTimeout(timer);
      socket.onclose = null;
      socket.onerror = null;
      socket.onmessage = null;
      socket.close();
      resolve(value);
    }
    socket.onopen = () => {
      if (!sendAction) return finish({ kind: 'opened' });
      socket.send(JSON.stringify({ schemaVersion: 1, type: 'session.configure', eventCapabilities: ['approvals.v2'] }));
    };
    socket.onerror = () => finish({ kind: 'denied' });
    socket.onclose = event => finish({ kind: 'closed', code: event.code });
    socket.onmessage = event => {
      const frame = JSON.parse(String(event.data)) as { type?: string };
      if (frame.type === 'session.ready') {
        socket.send(JSON.stringify({
          schemaVersion: 1, requestId: 'smoke-unknown-companion',
          action: 'companion.interact', resource: 'conversation.interact',
          body: { content: 'This unknown companion must not receive a turn.' },
        }));
      } else if (frame.type === 'result') finish({ kind: 'result', frame });
    };
  }), { path, sendAction });
}

test('key owner streams a real reply, rehydrates the durable transcript after reload, then clears browser authority', async ({ page, context }, testInfo) => {
  // The provider double streams this probe in delayed chunks (SMOKE_PROVIDER_STREAM).
  const probe = randomUUID();
  const message = `Browser durability probe SMOKE_PROVIDER_STREAM ${probe} please acknowledge.`;
  const partial = `Streamed reply ${probe} begins,`;
  const wire = watchTurns(page);
  await signIn(page);
  const authCookie = (await context.cookies()).find(cookie => cookie.name === 'psfn_token');
  expect(authCookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict' });
  await say(page, message);
  // The partial reply is visible in the browser before the terminal result frame.
  await expect(page.getByRole('log')).toContainText(partial, { timeout: 30_000 });
  const { deltas, replies } = wire.turn(message);
  const partialVisibleBeforeResult = replies.length === 0;
  expect(partialVisibleBeforeResult).toBe(true);
  await expect.poll(() => replies.length, { timeout: 30_000 }).toBe(1);
  const reply = replies[0]!;
  expect(reply.content).toBe(`${partial} continues after a pause, and ends here.`);
  expect(deltas.length).toBeGreaterThan(1);
  await expect(page.getByRole('log').getByText(reply.content, { exact: true })).toBeVisible();
  await expect.poll(async () => (await durableTurn(page, reply.channelId, message))?.record.status).toBe('completed');
  const beforeReload = (await durableTurn(page, reply.channelId, message))!.record;
  expect(beforeReload.assistantMessage.content).toBe(reply.content);

  // A reload starts from empty browser memory; the transcript must come back
  // from the gateway's authorized history read, not from browser storage.
  await page.reload();
  await expect(page.getByLabel('Connection ready', { exact: true })).toBeVisible();
  await expect(page.getByRole('log').getByText(message, { exact: true })).toBeVisible();
  await expect(page.getByRole('log').getByText(reply.content, { exact: true })).toBeVisible();
  const storage = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  expect(storage).not.toContain(probe);
  expect((await durableTurn(page, reply.channelId, message))?.record).toMatchObject({
    turnId: beforeReload.turnId, requestId: beforeReload.requestId, status: 'completed',
    userMessage: { content: message }, assistantMessage: { content: reply.content },
  });
  await page.getByRole('textbox', { name: 'Message your companion' }).fill('Unsent private draft');
  await page.getByRole('button', { name: 'Open settings' }).click();
  await page.getByRole('button', { name: 'Log out', exact: true }).click();
  await expect.poll(() => sessionStatus(page)).toMatchObject({ state: 'signed_out', guestMode: 'disabled' });
  expect((await context.cookies()).some(cookie => cookie.name === 'psfn_token')).toBe(false);
  await expect(page.getByRole('textbox', { name: 'Message your companion' })).toHaveValue('');
  await expect(page.getByRole('log')).not.toContainText(reply.content);
  expect(await socketOutcome(page, SOCKET_PATH)).toEqual({ kind: 'denied' });
  await testInfo.attach('durable-browser-turn.json', {
    body: JSON.stringify({
      turnId: beforeReload.turnId, requestId: beforeReload.requestId,
      responseHash: createHash('sha256').update(reply.content).digest('hex'),
      deltaFramesBeforeResult: deltas.length, partialVisibleBeforeResult,
      transcriptHydratedAfterReload: true, durableRereadAfterReload: true, logoutDeniedNewSocket: true,
    }, null, 2), contentType: 'application/json',
  });
});

test('key owner stops a reply that is being written and is answered again over the same socket', async ({ page }) => {
  const probe = randomUUID();
  const message = `Browser stop probe SMOKE_PROVIDER_STREAM ${probe} please acknowledge.`;
  const wire = watchTurns(page);
  await signIn(page);
  const log = page.getByRole('log');
  await say(page, message);
  await expect(log).toContainText(`Streamed reply ${probe} begins,`, { timeout: 30_000 });
  await page.getByRole('button', { name: 'Stop generating' }).click();
  await expect.poll(() => wire.turn(message).failures).toEqual(['cancelled']);
  const deltasUntilStop = wire.turn(message).deltas.length;
  // What she had written by then stays, and shows that she was interrupted.
  const brokenOff = log.getByText(new RegExp(`^Streamed reply ${probe} begins,.* —$`, 'u'));
  await expect(brokenOff).toHaveCount(1);

  // One thread answers one message at a time: a stopped turn that went on would finish before this reply.
  const next = `Browser message after the stop ${probe}.`;
  await say(page, next);
  await expect.poll(() => wire.turn(next).replies.length, { timeout: 30_000 }).toBe(1);
  await expect(log.getByText(wire.turn(next).replies[0]!.content, { exact: true }).last()).toBeVisible();
  await expect(brokenOff).toHaveCount(1);
  expect(wire.turn(message)).toMatchObject({ replies: [], failures: ['cancelled'] });
  expect(wire.turn(message).deltas).toHaveLength(deltasUntilStop);
  expect(wire.sockets).toBe(1);

  // A reload reads the thread from the server, where the same words stand.
  await page.reload();
  await expect(log.getByText(message, { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(brokenOff).toHaveCount(1);
});

test('a reload in the middle of a reply does not lose it', async ({ page }) => {
  const probe = randomUUID();
  const message = `Browser reload probe SMOKE_PROVIDER_STREAM ${probe} please acknowledge.`;
  const wire = watchTurns(page);
  await signIn(page);
  const log = page.getByRole('log');
  await say(page, message);
  await expect(log).toContainText(`Streamed reply ${probe} begins,`, { timeout: 30_000 });
  await page.reload();
  // The page that asked never got the reply; the new one finds it on the thread.
  expect(wire.turn(message).replies).toEqual([]);
  await expect(log.getByText(message, { exact: true })).toBeVisible();
  await expect(log.getByText(`Streamed reply ${probe} begins, continues after a pause, and ends here.`, { exact: true }))
    .toBeVisible({ timeout: 30_000 });
  await expect(log.getByText('is still writing a reply.')).toHaveCount(0);
  expect(wire.sockets).toBe(2);
});

test('signed-out browsers cannot borrow key authority and an unknown companion cannot receive a turn', async ({ page, browser }) => {
  await signIn(page);
  const unsigned = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const other = await unsigned.newPage();
    await other.goto(`${process.env.PSFN_SMOKE_FLEET_ORIGIN}/companion-ui/`);
    await expect(other.getByLabel('Administrator token')).toBeVisible();
    // Probe from the public status document so the login page's connect-src
    // policy cannot substitute for actual server-side WebSocket rejection.
    await other.goto(`${process.env.PSFN_SMOKE_FLEET_ORIGIN}/v1/fleet-auth/session/status`);
    expect(await sessionStatus(other)).toMatchObject({ state: 'signed_out', guestMode: 'disabled' });
    expect(await socketOutcome(other, SOCKET_PATH)).toEqual({ kind: 'denied' });
    const unknown = await socketOutcome(page, UNKNOWN_SOCKET_PATH, true) as { kind: string; frame?: unknown };
    if (unknown.kind === 'result') expect(unknown.frame).toMatchObject({ ok: false });
    else expect(unknown.kind).toBe('denied');
  } finally {
    await unsigned.close();
  }
});
