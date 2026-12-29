import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { startDevServer } from './fixtures/dev-server.js';

/** Speaking with her in a real browser: its own microphone beeps once a second, its own audio device plays her. */
test.use({
  permissions: async ({ browserName }, use) => use(browserName === 'chromium' ? ['microphone', 'camera'] : []),
  launchOptions: async ({ browserName }, use) => use(browserName === 'chromium'
    ? { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] }
    : {}),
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
  /** So many of them are in messages already. */
  taken: number;
  /** The sound itself, in the order it came. */
  readonly pcm: string[];
  /** The stream has failed; sound that was on its way is not answered. */
  deaf: boolean;
  emit(event: unknown): void;
  send(frame: Record<string, unknown>): void;
}

/** A gateway with ears and a voice, as far as the page can tell. */
async function openPage(page: Page, idleMs = 3_600_000, sees = false, hud = false) {
  const connections: Connection[] = [];
  const state = { person: 'a'.repeat(64), renews: true, refused: 0, answersAfterMs: 0 };
  await page.route('**/v1/fleet-auth/**', async route => {
    const name = new URL(route.request().url()).pathname.replace('/v1/fleet-auth/', '');
    const csrfToken = 'c'.repeat(43);
    if (name === 'session/status') await new Promise(resolve => { setTimeout(resolve, state.answersAfterMs); });
    if (name === 'session/refresh' && !state.renews) {
      state.refused += 1;
      await route.fulfill({ status: 503 });
      return;
    }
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
      socket, controls: [], said: [], hears: false, chunks: 0, taken: 0, pcm: [], deaf: false, send, emit: event => { send({ type: 'event', event }); },
    };
    connections.push(connection);
    socket.onMessage(raw => {
      if (typeof raw !== 'string') {
        if (connection.deaf) return;
        connection.chunks += 1;
        connection.pcm.push(raw.subarray(9).toString('base64'));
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
        const former = connections.find(({ controls }) => controls[0] && frame.requestId.endsWith(`:after:${controls[0].requestId.split(':')[0]}`));
        if (answer) send({ type: answer, requestId: frame.requestId, ...(former ? { taken: former.taken } : {}) });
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
  await page.goto(`${server.origin}/companion-ui/${hud ? 'hud' : ''}`);
  if (hud) await expect(page.getByText('Here', { exact: true })).toBeVisible();
  else await expect(page.getByLabel('Message your companion', { exact: true })).toBeEnabled();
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

function say(connection: Connection, wav: string, caption?: string) {
  connection.emit({ type: 'text', data: 'audio-init' });
  connection.emit({ type: 'audio', data: wav });
  connection.emit({ type: 'text', data: 'audio-end', caption });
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
  const notice = page.getByText('Voice playback unavailable.', { exact: true });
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

/** A microphone in the rain: no two moments of it sound the same. */
async function hearRain(page: Page) {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      const rain = context.createBuffer(1, context.sampleRate * 60, context.sampleRate);
      const samples = rain.getChannelData(0);
      for (let index = 0; index < samples.length; index += 1) samples[index] = Math.random() - 0.5;
      const source = new AudioBufferSourceNode(context, { buffer: rain, loop: true });
      const line = context.createMediaStreamDestination();
      source.connect(line);
      source.start();
      return line.stream;
    };
  });
}

/** What the second connection hears first is the end of what the first one heard. */
function goesOnWith(first: Connection, second: Connection): number {
  const from = first.pcm.indexOf(second.pcm[0]!);
  expect(from).toBeGreaterThanOrEqual(0);
  const again = first.pcm.length - from;
  expect(second.pcm.slice(0, again)).toEqual(first.pcm.slice(from));
  return again;
}

test('renews the session in a pause of the conversation, and what was said just then is heard again', async ({ page }) => {
  await hearRain(page);
  const { connections } = await openPage(page, 8_000);
  await handsFree(page);
  await expect.poll(() => connections[0]!.chunks).toBeGreaterThan(20);
  // Due after four seconds. A page that thought a microphone too busy for it would wait for ten.
  await expect.poll(() => connections.length, { timeout: 8_000 }).toBe(2);
  await expect.poll(() => connections[1]!.chunks).toBeGreaterThan(300);
  // Nobody had to end the stream for it.
  expect(connections[0]!.controls.map(control => control.type)).toEqual(['audio.start']);
  expect(goesOnWith(connections[0]!, connections[1]!)).toBeGreaterThan(100);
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

test('waits with the renewal for words that are being said, and hears them again where it cannot wait', async ({ page }) => {
  await hearRain(page);
  const { connections } = await openPage(page, 16_000);
  const connection = connections[0]!;
  await handsFree(page);
  const { requestId } = connection.controls[0]!;
  connection.send({ type: 'audio.turn.started', requestId });
  connection.emit({ type: 'message', data: { role: 'user', content: 'Good morning', final: true } });
  connection.emit({ type: 'message', data: { role: 'assistant', content: 'Good morning to you.', final: true } });
  connection.send({ type: 'audio.turn.ended', requestId });
  await expect(page.locator('.presence-subtitles')).toContainText('Good morning to you.');
  const understood = connection.chunks;
  connection.taken = understood;
  connection.emit({ type: 'message', data: { role: 'user', content: 'What day', live: true } });
  // Due after eight seconds, and after twelve it is time.
  await page.waitForTimeout(8_500);
  expect(connections).toHaveLength(1);
  await expect.poll(() => connections.length, { timeout: 12_000 }).toBe(2);
  expect(connection.controls.map(control => control.type)).toEqual(['audio.start']);
  await expect.poll(() => connections[1]!.chunks).toBeGreaterThan(600);
  const again = goesOnWith(connection, connections[1]!);
  // Twelve seconds, with what was heard between the two connections.
  expect(again).toBeGreaterThan(550);
  expect(again).toBeLessThanOrEqual(600);
  // What she has answered is not said to her again.
  expect(connection.chunks - again).toBeGreaterThanOrEqual(understood);
});

test('says words again that another page has cut off with its renewal, also after some seconds without a connection', async ({ page }) => {
  await hearRain(page);
  const { connections, state } = await openPage(page);
  await handsFree(page);
  await expect.poll(() => connections[0]!.chunks).toBeGreaterThan(50);
  connections[0]!.emit({ type: 'message', data: { role: 'user', content: 'What day', live: true } });
  // The page asks three times on its way back.
  state.answersAfterMs = 1_000;
  await connections[0]!.socket.close({ code: 4401, reason: 'authority changed' });
  await expect.poll(() => connections[1]?.chunks ?? 0, { timeout: 20_000 }).toBeGreaterThan(400);
  expect(connections).toHaveLength(2);
  // From the first moment on, and with what was said while nobody was there to hear it.
  expect(goesOnWith(connections[0]!, connections[1]!)).toBe(connections[0]!.chunks);
});

test('leaves the microphone alone while the renewal keeps failing', async ({ page }) => {
  const { connections, state } = await openPage(page, 8_000);
  state.renews = false;
  await handsFree(page);
  await expect.poll(() => state.refused, { timeout: 25_000 }).toBeGreaterThan(2);
  expect(connections).toHaveLength(1);
  expect(connections[0]!.controls.map(control => control.type)).toEqual(['audio.start']);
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
  await expect(page.getByText('Speech could not be transcribed. Try again.', { exact: true })).toBeVisible();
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

test('glasses HUD only captures after consent and stops both inputs when hidden', async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 600 });
  const { connections } = await openPage(page, undefined, true, true);
  const connection = connections[0]!;
  const press = (key: string) => page.keyboard.press(key);
  const start = async (kind: 'Camera' | 'Talk') => {
    await press('ArrowRight');
    await press('ArrowRight');
    if (kind === 'Camera') await press('ArrowRight');
    await expect(page.getByRole('button', { name: kind, exact: true })).toBeVisible();
    await press('Enter');
    await expect(page.getByRole('button', { name: kind === 'Camera' ? 'Start camera' : 'Start listening' })).toBeVisible();
    expect(connection.controls.at(-1)?.type).not.toBe('audio.start');
    await press('Enter');
  };
  const video = page.locator('video');
  await expect(video).toHaveCount(0);
  await start('Camera');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
  const track = await video.evaluateHandle((v: HTMLVideoElement) => (v.srcObject as MediaStream).getVideoTracks()[0]!);
  await expect(page.getByRole('button', { name: 'Stop camera' })).toBeVisible();
  expect(connection.said).toHaveLength(0);
  await press('ArrowRight');
  await press('Enter');
  await page.getByRole('textbox').fill('What is here?');
  await press('Enter');
  await expect.poll(() => connection.said.map(frame => frame.type ?? frame.resource)).toEqual(['session.sight', 'conversation.interact']);
  expect(connection.said[0]!.views).toMatchObject([{ source: 'back_camera' }]);
  await start('Talk');
  await expect.poll(() => connection.chunks).toBeGreaterThan(0);
  await expect(page.getByRole('button', { name: 'Stop mic and camera' })).toBeVisible();
  const before = connection.said.length;
  await press('Enter');
  await expect(page.getByRole('button', { name: 'What do you see?' })).toBeVisible();
  expect(connection.controls.at(-1)?.type).toBe('audio.start');
  expect(connection.said.slice(before).some(frame => frame.views?.length === 0)).toBe(false);
  await press('Enter');
  await expect.poll(() => connection.said.filter(frame => frame.resource === 'conversation.interact').length).toBe(2);
  expect(await track.evaluate(value => value.readyState)).toBe('live');
  await expect(page.getByRole('button', { name: 'Stop mic and camera' })).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => connection.controls.at(-1)?.type).toBe('audio.stop');
  expect(await track.evaluate(value => value.readyState)).toBe('ended');
  await expect(video).toHaveCount(0);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.getByText('Here', { exact: true })).toBeVisible();
  await start('Camera');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
  await press('Enter');
  await expect(page.getByRole('button', { name: 'What do you see?' })).toBeVisible();
  await press('Enter');
  await expect.poll(() => connection.said.slice(-2).map(frame => frame.type ?? frame.resource))
    .toEqual(['session.sight', 'conversation.interact']);
  expect((await look(page, connection.said.at(-2)!.views![0]!.jpegBase64)).light).toBeGreaterThan(70);
  await press('Enter');
  await press('ArrowLeft');
  await press('Enter');
  await expect(video).toHaveCount(0);
});

test('the sprite HUD follows the playing clip even when all the text has arrived', async ({ page }) => {
  const { connections } = await openPage(page, undefined, true, true);
  const connection = connections[0]!;
  const caption = page.locator('.hud-caption');
  await page.keyboard.press('Enter');
  for (let i = 0; i < 10 && !await page.getByRole('button', { name: /Hear replies|Mute replies/ }).isVisible(); i++) {
    await page.keyboard.press('ArrowRight');
  }
  if (await page.getByRole('button', { name: 'Hear replies' }).isVisible()) await page.keyboard.press('Enter');
  else await page.keyboard.press('Escape');
  await expect.poll(() => connection.hears).toBe(true);
  const first = 'Here I am.';
  const second = 'I see you.';
  const last = 'Good night.';
  connection.emit({ type: 'message', data: { role: 'assistant', content: `*She waves.* “${first} ${second} ${last}”`, final: true } });
  say(connection, clip([0.7, 0.3], [0.5, 0], [0.7, 0.3]), first + ' ' + second);
  say(connection, clip([0.9, 0.3]), last);
  await expect(caption).toHaveText(first);
  await expect(caption).toHaveText(second);
  await expect(caption).toHaveText(last);
  await expect(caption).toBeEmpty({ timeout: 7000 });
});

test('the sprite HUD only shows dialogue in the subtitle and Last reply', async ({ page }) => {
  const { connections } = await openPage(page, undefined, true, true);
  const caption = page.locator('.hud-caption');
  connections[0]!.emit({ type: 'message', data: { role: 'assistant', content: '*She looks up.', live: true } });
  await expect(caption).toBeEmpty();
  connections[0]!.emit({ type: 'message', data: { role: 'assistant', content: '*She looks up.* “Good night.” _She smiles._', final: true } });
  await expect(caption).toHaveText('Good night.');
  await page.keyboard.press('Enter');
  for (let i = 0; i < 8 && !await page.getByRole('button', { name: 'Last reply' }).isVisible(); i++) {
    await page.keyboard.press('ArrowRight');
  }
  await expect(page.getByRole('button', { name: 'Last reply' })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(caption).toHaveText('Good night.');
});

test('keeps the draft when the camera has no picture and sends a fresh one on retry', async ({ page }) => {
  const { connections } = await openPage(page, undefined, true);
  const { said } = connections[0]!;
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await page.getByRole('button', { name: 'Show her something' }).click();
  await page.getByRole('button', { name: 'Use the camera' }).click();
  await expect(page.getByText('A still goes with your message')).toBeVisible();
  const video = page.locator('.sight-tile video');
  await video.evaluate(v => { Object.defineProperty(v, 'readyState', { configurable: true, value: 1 }); });
  await page.getByRole('button', { name: 'Thread', exact: true }).click();
  const draft = page.getByLabel('Message your companion', { exact: true });
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  await draft.fill('What is here?');
  await send.click();
  await expect(page.getByText(/No picture/)).toBeVisible();
  await expect(draft).toHaveValue('What is here?');
  await expect.poll(() => said.map(frame => frame.views)).toEqual([[]]);
  await video.evaluate(v => { Reflect.deleteProperty(v, 'readyState'); });
  await send.click();
  await expect.poll(() => said.slice(1).map(frame => frame.type ?? frame.resource))
    .toEqual(['session.sight', 'conversation.interact']);
  expect((await look(page, said[1]!.views![0]!.jpegBase64)).light).toBeGreaterThan(70);
  await expect(draft).toHaveValue('');
  await page.getByRole('button', { name: 'What do you see?' }).click();
  await expect.poll(() => said.slice(3).map(frame => frame.type ?? frame.resource))
    .toEqual(['session.sight', 'conversation.interact']);
  expect(said[4]).toMatchObject({ body: { content: 'What do you see?' } });
});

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
  await expect(tiles.getByText('A still goes with your message')).toHaveCount(1);
  await page.getByRole('button', { name: 'Show her something', exact: true }).click();
  await page.getByRole('button', { name: 'Share your screen', exact: true }).click();
  await expect(tiles.getByText('A still goes with your message')).toHaveCount(2);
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

test('carries live iPhone mic and reply audio together and stops them independently', async ({ page }) => {
  await page.addInitScript(() => {
    let mic = '';
    let end: (() => void) | undefined;
    const actions: string[] = [];
    const companionVoice = {
      async postMessage({ action, id, samples }: { action: string; id: string; samples?: string }) {
        actions.push(action);
        document.body.dataset.actions = actions.join(',');
        if (action === 'listen') mic = id;
        if (action === 'unlisten' && mic === id) mic = '';
        if (action === 'play') {
          const bytes = Uint8Array.from(atob(samples!), char => char.charCodeAt(0));
          const signal = new Float32Array(bytes.buffer);
          document.body.dataset.reply = [signal.length, Math.round(100 * signal[30]!)].join(',');
          await new Promise<void>(resolve => { end = resolve; });
        }
        if (action === 'stop') end?.();
      },
    };
    Object.assign(window, { webkit: { messageHandlers: { companionVoice } } });
    window.addEventListener('test-input', () => {
      const detail = { id: mic, pcm: btoa('a'.repeat(640) + 'b'.repeat(640)) };
      window.dispatchEvent(new CustomEvent('psfn-voice', { detail }));
    });
    // Any accidental live Web Audio use would compete with the phone's duplex session.
    window.AudioContext = class { constructor() { throw new Error('Unexpected second device'); } } as unknown as typeof AudioContext;
  });
  const { connections } = await openPage(page);
  const connection = connections[0]!;
  const speak = () => page.evaluate(() => window.dispatchEvent(new Event('test-input')));
  await handsFree(page);
  expect(connection.hears).toBe(true);
  await speak();
  await expect.poll(() => connection.pcm).toEqual([Buffer.alloc(640, 97).toString('base64'), Buffer.alloc(640, 98).toString('base64')]);
  say(connection, clip([4, 0.5]), 'Hello.');
  const body = page.locator('body');
  await expect(body).toHaveAttribute('data-reply', '96000,50');
  await expect(page.locator('.avatar-stage.mouth-open')).toBeVisible();
  await speak();
  await expect.poll(() => connection.chunks).toBe(4);
  connection.emit({ type: 'action', data: 'pause-audio' });
  await expect(body).toHaveAttribute('data-actions', 'listen,play,stop');
  await expect(page.locator('.avatar-stage.mouth-open')).toHaveCount(0);
  await speak();
  await expect.poll(() => connection.chunks).toBe(6);
  await microphone(page).click();
  await expect(body).toHaveAttribute('data-actions', 'listen,play,stop,unlisten');
  await expect.poll(() => connection.controls.at(-1)?.type).toBe('audio.stop');
});
