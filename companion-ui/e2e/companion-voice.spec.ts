import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { startDevServer } from './fixtures/dev-server.js';

/** Speaking with her in a real browser: its own microphone beeps once a second, its own audio device plays her. */
test.use({
  permissions: ['microphone', 'camera'],
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
});

const COMPANION = '11111111-1111-4111-8111-111111111111';
const PATH = `/companion-ui/companions/${COMPANION}/ws`;
const RATE_HZ = 24_000;

let server: Awaited<ReturnType<typeof startDevServer>>;
test.beforeAll(async () => { server = await startDevServer(); });
test.afterAll(async () => { await server?.close(); });

/** What one connection of the page has asked for, and how much it was heard. */
interface Connection {
  readonly socket: WebSocketRoute;
  readonly controls: Array<{ type: string; requestId: string }>;
  /** Messages, and what she was shown, in the order they came. */
  readonly said: Array<{ type?: string; views?: Array<{ source: string; jpegBase64: string }>; resource?: string }>;
  /** The last `session.configure` asked for her voice. */
  hears: boolean;
  chunks: number;
  /** The stream has failed; sound that was on its way is not answered. */
  deaf: boolean;
  /** What was being said when the microphone goes off. */
  lastWords: string;
  emit(event: unknown): void;
  send(frame: Record<string, unknown>): void;
}

/** A gateway with ears and a voice, as far as the page can tell. */
async function openPage(page: Page, idleMs = 3_600_000, sees = false) {
  const connections: Connection[] = [];
  const state = { person: 'a'.repeat(64) };
  await page.route('**/v1/fleet-auth/**', async route => {
    const name = new URL(route.request().url()).pathname.replace('/v1/fleet-auth/', '');
    const csrfToken = 'c'.repeat(43);
    const answers: Record<string, () => unknown> = {
      'session/status': () => ({
        schemaVersion: 1, state: 'signed_in', displayStateBinding: state.person, guestMode: 'disabled', websocketPath: PATH,
        human: { provider: 'discord', label: 'Partner', role: 'owner' },
      }),
      'session/csrf': () => ({ csrfToken }),
      'session/refresh': () => ({
        csrfToken, principalStatus: 'active',
        idleExpiresAt: new Date(Date.now() + idleMs).toISOString(), absoluteExpiresAt: new Date(Date.now() + 7_200_000).toISOString(),
      }),
      companions: () => ({ schemaVersion: 1, companions: [{ companionId: COMPANION, displayName: 'Canopy', websocketPath: PATH }] }),
      approvals: () => ({ schemaVersion: 1, approvals: [] }),
    };
    await route.fulfill({ json: answers[name]!(), headers: { 'Cache-Control': 'no-store' } });
  });
  await page.routeWebSocket('**/companion-ui/companions/*/ws', socket => {
    const send = (frame: Record<string, unknown>) => { socket.send(JSON.stringify({ schemaVersion: 1, ...frame })); };
    const connection: Connection = {
      socket, controls: [], said: [], hears: false, chunks: 0, deaf: false, lastWords: '', send, emit: event => { send({ type: 'event', event }); },
    };
    connections.push(connection);
    socket.onMessage(raw => {
      if (typeof raw !== 'string') {
        if (connection.deaf) return;
        connection.chunks += 1;
        send({ type: 'audio.ack', requestId: connection.controls.at(-1)!.requestId, sequence: raw.readUInt32BE(5) });
        return;
      }
      const frame = JSON.parse(raw);
      if (frame.type === 'session.configure') {
        connection.hears = frame.eventCapabilities.includes('speech.v1');
        send({
          type: 'session.ready', device: { id: 'browser', label: 'Browser' }, telemetryScopes: ['status', 'approvals'],
          capabilities: ['text', 'touch', 'audio_input', 'speech_to_text', 'audio_output', ...(sees ? ['vision', 'avatar'] : [])],
          eventCapabilities: frame.eventCapabilities,
        });
      } else if (frame.type === 'session.sight') {
        connection.said.push(frame);
      } else if (frame.type?.startsWith('audio.')) {
        connection.controls.push(frame);
        connection.deaf = false;
        const answer = { 'audio.start': 'audio.ready', 'audio.stop': 'audio.stopped' }[frame.type as string];
        if (frame.type === 'audio.stop' && connection.lastWords) {
          connection.emit({ type: 'message', data: { role: 'user', content: connection.lastWords, live: true } });
        }
        if (answer) send({ type: answer, requestId: frame.requestId });
      } else {
        if (frame.resource === 'conversation.interact') connection.said.push(frame);
        const results: Record<string, unknown> = {
          'conversation.interact': { content: 'I was thinking of you.', channelId: 'thread', inputTokens: 1, outputTokens: 1 },
        };
        send({ type: 'result', requestId: frame.requestId, ok: true, result: results[frame.resource] ?? [] });
      }
    });
  });
  // The page has one listener on everything she says; the test reads the level where her mouth does.
  await page.addInitScript(() => {
    const { createAnalyser } = AudioContext.prototype;
    AudioContext.prototype.createAnalyser = function record(this: AudioContext) {
      const analyser = createAnalyser.call(this);
      Object.assign(window, {
        heardLevel: () => {
          const samples = new Float32Array(analyser.fftSize);
          analyser.getFloatTimeDomainData(samples);
          return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
        },
      });
      return analyser;
    };
  });
  await page.goto(`${server.origin}/companion-ui/`);
  await expect(page.getByLabel('Message your companion', { exact: true })).toBeEnabled();
  return { connections, state };
}

const microphone = (page: Page) => page.getByRole('button', { name: /hands-free voice$/u });

async function handsFree(page: Page) {
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await page.getByRole('button', { name: 'Start hands-free voice', exact: true }).click();
  await expect(microphone(page)).toHaveAttribute('aria-pressed', 'true');
}

/** A WAV file of a voice: 200 Hz where she speaks, silence between words. */
function clip(...parts: ReadonlyArray<readonly [seconds: number, level: number]>): string {
  const pcm = Buffer.concat(parts.map(([seconds, level]) => {
    const part = Buffer.alloc(Math.round(seconds * RATE_HZ) * 2);
    for (let index = 0; index < part.length / 2; index += 1) {
      part.writeInt16LE(Math.round(level * 32_767 * Math.sin((2 * Math.PI * 200 * index) / RATE_HZ)), index * 2);
    }
    return part;
  }));
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE_HZ, 24);
  header.writeUInt32LE(RATE_HZ * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]).toString('base64');
}

function say(connection: Connection, wav: string) {
  connection.emit({ type: 'text', data: 'audio-init' });
  connection.emit({ type: 'audio', data: wav });
  connection.emit({ type: 'text', data: 'audio-end' });
}

/** Every 20 ms, how loud she is and whether her mouth is open, until the page says that she has stopped. */
async function watchHer(page: Page) {
  return await page.evaluate(async () => {
    const seen: Array<{ level: number; open: boolean }> = [];
    const speaking = () => document.querySelector('.presence-stop') !== null;
    const look = window as unknown as { heardLevel?: () => number };
    for (let quiet = 0; quiet < 10 && seen.length < 500;) {
      await new Promise(resolve => { setTimeout(resolve, 20); });
      seen.push({ level: look.heardLevel?.() ?? 0, open: document.querySelector('.avatar-stage.mouth-open') !== null });
      quiet = speaking() ? 0 : quiet + 1;
    }
    return seen;
  });
}

test('reads a reply aloud when asked to, and her mouth follows the sound', async ({ page }) => {
  const { connections } = await openPage(page);
  const connection = connections[0]!;
  const speaker = page.getByRole('button', { name: 'Read replies aloud', exact: true });
  await expect(speaker).toHaveAttribute('aria-pressed', 'false');
  expect(connection.hears).toBe(false);
  await speaker.click();
  await expect(speaker).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => connection.hears).toBe(true);

  await page.getByLabel('Message your companion', { exact: true }).fill('What are you thinking of?');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByRole('log').getByText('I was thinking of you.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  // The same choice in the view with her body.
  await expect(page.getByRole('button', { name: 'Read replies aloud', exact: true })).toHaveAttribute('aria-pressed', 'true');
  say(connection, clip([0.8, 0.5], [0.6, 0], [0.5, 0.25]));
  await expect(page.getByRole('button', { name: 'Stop Canopy speaking', exact: true })).toBeVisible();
  const seen = await watchHer(page);

  const loud = seen.filter(({ level }) => level > 0.3);
  const soft = seen.filter(({ level }) => level > 0.1 && level < 0.25);
  expect(loud.length).toBeGreaterThan(5);
  expect(soft.length).toBeGreaterThan(5);
  // Open while she speaks, closed between the words and after them.
  const changes = seen.map(({ open }) => open).filter((open, index, all) => open !== all[index - 1]);
  expect(changes.filter(Boolean)).toHaveLength(2);
  expect(changes.at(-1)).toBe(false);
  expect(seen.at(-1)!.level).toBeLessThan(0.001);

  await page.reload();
  await expect(speaker).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => connections.at(-1)!.hears).toBe(true);
  // A phone plays nothing before a touch, and the first one may be a stroke of her hair.
  const canBeHeard = () => page.evaluate(() => 'heardLevel' in window);
  expect(await canBeHeard()).toBe(false);
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  expect(await canBeHeard()).toBe(true);
});

test('says that nothing can be heard without an audio device, and asks for no voice', async ({ page }) => {
  await page.addInitScript(() => {
    window.AudioContext = class { constructor() { throw new Error('no device'); } } as unknown as typeof AudioContext;
  });
  const { connections } = await openPage(page);
  const speaker = page.getByRole('button', { name: 'Read replies aloud', exact: true });
  const notice = page.getByText('This browser cannot play her voice. Her replies appear as text.', { exact: true });
  await speaker.click();
  await expect(notice).toBeVisible();
  await expect(speaker).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await expect(notice).toBeVisible();
  expect(connections[0]!.hears).toBe(false);
});

test('falls silent when somebody talks over her, and goes on listening', async ({ page }) => {
  const { connections } = await openPage(page);
  const connection = connections[0]!;
  await handsFree(page);
  expect(connection.hears).toBe(true);
  await expect.poll(() => connection.chunks).toBeGreaterThan(20);
  const { requestId } = connection.controls[0]!;
  connection.send({ type: 'audio.turn.started', requestId });
  connection.emit({ type: 'message', data: { role: 'user', content: 'Tell me a story', final: true } });
  connection.emit({ type: 'message', data: { role: 'assistant', content: 'Once upon a time.', final: true } });
  connection.send({ type: 'audio.turn.ended', requestId });
  say(connection, clip([10, 0.5]));
  await expect(page.locator('.avatar-stage.mouth-open')).toBeVisible();
  // No other page renews the session into this.
  expect(await page.evaluate(async () => (await navigator.locks.query()).held?.map(({ name }) => name))).toEqual(['fleet-session-conversation']);

  // The gateway knows which words stop her.
  connection.emit({ type: 'message', data: { role: 'user', content: 'No, wait', live: true } });
  connection.emit({ type: 'action', data: 'pause-audio' });
  await expect(page.locator('.avatar-stage.mouth-open')).toHaveCount(0, { timeout: 1_000 });
  await expect(page.getByRole('button', { name: 'Stop Canopy speaking', exact: true })).toHaveCount(0);
  expect(connection.controls.map(control => control.type)).toEqual(['audio.start']);
  const heard = connection.chunks;
  // It was only noise after all.
  await expect(page.locator('.presence-heard')).toHaveText('No, wait');
  connection.emit({ type: 'message', data: { role: 'user', content: '', live: true } });
  await expect(page.locator('.presence-heard')).toHaveCount(0);
  await expect.poll(() => connection.chunks).toBeGreaterThan(heard + 20);
  expect(connections).toHaveLength(1);
});

test('lets her go on when there was a sound while she is still writing', async ({ page }) => {
  const { connections } = await openPage(page);
  const connection = connections[0]!;
  await handsFree(page);
  const { requestId } = connection.controls[0]!;
  const says = (role: 'user' | 'assistant', content: string, state: { live: true } | { final: true }) => {
    connection.emit({ type: 'message', data: { role, content, ...state } });
  };
  connection.send({ type: 'audio.turn.started', requestId });
  says('user', 'Tell me a story', { final: true });
  says('assistant', 'Once upon ', { live: true });
  const reply = page.locator('.presence-subtitles');
  await expect(reply).toContainText('Once upon');
  says('user', 'Hm', { live: true });
  await expect(page.locator('.presence-heard')).toHaveText('Hm');
  says('user', '', { live: true });
  await expect(page.locator('.presence-heard')).toHaveCount(0);
  says('assistant', 'a time', { live: true });
  await expect(reply).toContainText('Once upon a time');

  say(connection, clip([10, 0.5]));
  await expect(page.locator('.avatar-stage.mouth-open')).toBeVisible();
  says('user', 'Hm', { live: true });
  await expect(page.locator('.presence-heard')).toHaveText('Hm');
  expect(connection.controls.map(control => control.type)).toEqual(['audio.start']);
  await page.getByRole('button', { name: 'Stop Canopy speaking', exact: true }).click();
  await expect(page.locator('.avatar-stage.mouth-open')).toHaveCount(0, { timeout: 1_000 });
  await expect.poll(() => connection.controls.map(control => control.type)).toEqual(['audio.start', 'audio.interrupt']);
});

test('renews the session in a pause of the conversation and goes on listening', async ({ page }) => {
  const { connections } = await openPage(page, 8_000);
  await handsFree(page);
  await expect.poll(() => connections[0]!.chunks).toBeGreaterThan(20);
  // Due after four seconds. A page that thought a microphone too busy for it would wait for ten.
  await expect.poll(() => connections.length, { timeout: 8_000 }).toBe(2);
  // What was said so far had been written down first.
  expect(connections[0]!.controls.map(control => control.type)).toEqual(['audio.start', 'audio.stop']);
  await expect.poll(() => connections[1]!.chunks).toBeGreaterThan(50);
  expect(connections[1]!.controls.map(control => control.type)).toEqual(['audio.start']);
  expect(connections[1]!.hears).toBe(true);
  await expect(microphone(page)).toHaveAttribute('aria-pressed', 'true');

  await microphone(page).click();
  await expect(microphone(page)).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => connections[1]!.controls.at(-1)!.type).toBe('audio.stop');
  // Off stays off.
  await expect.poll(() => connections.length, { timeout: 12_000 }).toBe(3);
  await expect(page.getByRole('button', { name: 'Start hands-free voice', exact: true })).toBeEnabled();
  expect(connections[2]!.controls).toEqual([]);
});

test('answers words that were being said when the session was due, and renews after that', async ({ page }) => {
  const { connections } = await openPage(page, 8_000);
  const connection = connections[0]!;
  await handsFree(page);
  connection.lastWords = 'What day is it';
  const types = () => connection.controls.map(control => control.type);
  await expect.poll(types, { timeout: 8_000 }).toEqual(['audio.start', 'audio.stop', 'audio.start']);
  expect(connections).toHaveLength(1);
  const heard = connection.chunks;
  const { requestId } = connection.controls[0]!;
  connection.send({ type: 'audio.turn.started', requestId });
  connection.emit({ type: 'message', data: { role: 'user', content: 'What day is it', final: true } });
  connection.emit({ type: 'message', data: { role: 'assistant', content: 'It is Friday.', final: true } });
  connection.send({ type: 'audio.turn.ended', requestId });
  connection.lastWords = '';
  // It goes on listening on the same connection meanwhile.
  await expect.poll(() => connection.chunks).toBeGreaterThan(heard + 20);
  await expect.poll(() => connections.length, { timeout: 8_000 }).toBe(2);
  await expect.poll(() => connections[1]!.chunks).toBeGreaterThan(20);
  await expect(microphone(page)).toHaveAttribute('aria-pressed', 'true');
});

test('listens again after a short loss of the network, to the same person only', async ({ page, context }) => {
  const { connections, state } = await openPage(page);
  await handsFree(page);
  await expect.poll(() => connections[0]!.chunks).toBeGreaterThan(20);
  await context.setOffline(true);
  await expect(page.getByText('The connection was lost. The microphone goes on when it is back.', { exact: true })).toBeVisible();
  await context.setOffline(false);
  await expect.poll(() => connections[1]?.chunks ?? 0, { timeout: 10_000 }).toBeGreaterThan(50);
  await expect(microphone(page)).toHaveAttribute('aria-pressed', 'true');

  // The gateway restarts, and somebody else has signed in by the time it is back.
  state.person = 'b'.repeat(64);
  await connections[1]!.socket.close({ code: 1012, reason: 'service restart' });
  await expect.poll(() => connections.length, { timeout: 10_000 }).toBe(3);
  await expect(page.getByLabel('Message your companion', { exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await expect(microphone(page)).toHaveAttribute('aria-pressed', 'false');
  expect(connections[2]!.controls).toEqual([]);
});

test('says so when speech cannot be transcribed, and can be switched on again', async ({ page }) => {
  const { connections } = await openPage(page);
  const connection = connections[0]!;
  await handsFree(page);
  await expect.poll(() => connection.chunks).toBeGreaterThan(5);
  connection.emit({ type: 'message', data: { role: 'user', content: 'Do you', live: true } });
  await expect(page.locator('.presence-heard')).toHaveText('Do you');
  connection.deaf = true;
  connection.send({ type: 'audio.failed', requestId: connection.controls[0]!.requestId });
  await expect(page.getByText('Speech could not be transcribed. If you said something just now, switch the microphone on and say it again, or write it.', { exact: true })).toBeVisible();
  await expect(page.locator('.presence-heard')).toHaveCount(0);
  await expect(microphone(page)).toHaveAttribute('aria-pressed', 'false');

  await microphone(page).click();
  await expect(microphone(page)).toHaveAttribute('aria-pressed', 'true');
  expect(connections).toHaveLength(1);
  expect(connection.controls.map(control => control.type)).toEqual(['audio.start', 'audio.start']);
});

/** Width, height and the mean brightness of a JPEG, as this browser decodes it. */
async function look(page: Page, jpegBase64: string) {
  return await page.evaluate(async base64 => {
    const picture = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${base64}`)).blob());
    const context = Object.assign(document.createElement('canvas'), { width: picture.width, height: picture.height }).getContext('2d')!;
    context.drawImage(picture, 0, 0);
    const { data } = context.getImageData(0, 0, picture.width, picture.height);
    return { width: picture.width, height: picture.height, light: data.reduce((sum, value) => sum + value, 0) / data.length };
  }, jpegBase64);
}

test('shows her the camera and the screen with each message, and nothing once they are off', async ({ page }) => {
  const { connections } = await openPage(page, undefined, true);
  const { said } = connections[0]!;
  const send = async (text: string) => {
    await page.getByLabel('Message your companion', { exact: true }).fill(text);
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
  };
  await send('Can you see me?');
  await expect.poll(() => said.map(frame => frame.type ?? frame.resource)).toEqual(['conversation.interact']);

  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await page.getByRole('button', { name: 'Show her something', exact: true }).click();
  await page.getByRole('button', { name: 'Use the camera', exact: true }).click();
  const tiles = page.getByRole('complementary', { name: 'What Canopy can see', exact: true });
  await expect(tiles.getByText('Canopy can see this')).toHaveCount(1);
  await page.getByRole('button', { name: 'Show her something', exact: true }).click();
  await page.getByRole('button', { name: 'Share your screen', exact: true }).click();
  await expect(tiles.getByText('Canopy can see this')).toHaveCount(2);
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll<HTMLVideoElement>('.sight-tile video')].map(video => video.videoWidth > 0))).toEqual([true, true]);
  // On is not the same as looked at.
  expect(said).toHaveLength(1);

  await page.getByRole('button', { name: 'Thread', exact: true }).click();
  await expect(tiles).toBeVisible();
  await send('And now?');
  await expect.poll(() => said.map(frame => frame.type ?? frame.resource)).toEqual(['conversation.interact', 'session.sight', 'conversation.interact']);
  const { views } = said[1]!;
  expect(views!.map(view => view.source)).toEqual(['desktop', 'front_camera']);
  for (const view of views!) {
    const picture = await look(page, view.jpegBase64);
    expect(Math.min(picture.width, picture.height)).toBeGreaterThan(200);
    expect(picture.light).toBeGreaterThan(70);
  }

  await page.getByRole('button', { name: 'Turn the camera off', exact: true }).click();
  await page.getByRole('button', { name: 'Stop sharing your screen', exact: true }).click();
  await expect(tiles).toHaveCount(0);
  const before = said.length;
  await send('Good night.');
  await expect.poll(() => said.at(-1)!.resource).toBe('conversation.interact');
  await expect.poll(() => said.length).toBeGreaterThan(before);
  expect(said.slice(3).flatMap(frame => frame.views ?? [])).toEqual([]);
});

test('shows her the camera while somebody speaks to her, and not in silence', async ({ page }) => {
  const { connections } = await openPage(page, undefined, true);
  const { said } = connections[0]!;
  await handsFree(page);
  await expect.poll(() => connections[0]!.chunks).toBeGreaterThan(60);
  expect(said).toEqual([]);
  await page.getByRole('button', { name: 'Show her something', exact: true }).click();
  await page.getByRole('button', { name: 'Use the camera', exact: true }).click();
  // The fake microphone beeps once a second.
  await expect.poll(() => said.filter(frame => frame.views?.[0]?.source === 'front_camera').length, { timeout: 15_000 }).toBeGreaterThan(1);
  await page.getByRole('button', { name: 'Turn the camera off', exact: true }).click();
  await expect.poll(() => said.at(-1)!.views).toEqual([]);
});
