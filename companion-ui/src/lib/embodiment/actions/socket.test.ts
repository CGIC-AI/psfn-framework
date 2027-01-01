// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { StreamedSpeech } from '../speech/speech.js';
import type { SoundTimeline } from '../speech/timeline.js';
import type { ActionName } from './catalog.js';
import type { CueTrack } from './cues.js';
import type { ControllerResult } from './messages.js';
import type { SoundState } from './performer.js';
import { FakePerformer } from './performer-fixture.js';
import { ActionScheduler } from './scheduler.js';
import { ControllerLink } from './socket.js';

/*
 * Over real sockets, with the example controller of the package and with one that misbehaves, each in a process of its
 * own. Her body is a fake that plays sound on a clock that runs as fast as the real one.
 */
const PEER = resolve(import.meta.dirname, '../../../../../packages/embodiment/peer');
/** Of the line that the controller speaks. */
const SAMPLES = (JSON.parse(readFileSync(resolve(PEER, 'line.spoken.json'), 'utf8')) as { readonly samples: number }).samples;
const PAGE = 'http://127.0.0.1:18441';
const ALL = { commands: true, text: true, contact: true };
/** Complete, or this file does not compile. */
const EVERY: Readonly<Record<ActionName, true>> = { lookAt: true, express: true, gesture: true, say: true, reach: true, moveTo: true, sit: true, stand: true, pickUp: true, place: true };
const ending: (() => void)[] = [];
afterAll(() => { for (const end of ending.splice(0)) end(); });

async function until(holds: () => boolean, ms = 8000): Promise<void> {
  const last = performance.now() + ms;
  while (!holds()) {
    if (performance.now() > last) expect.fail(`never true: ${holds}`);
    await new Promise((done) => { setTimeout(done, 5); });
  }
}

/** Starts a controller on a free port and keeps what it says. */
async function controller(script: 'peer' | 'rude', port = 0) {
  const child: ChildProcess = spawn(process.execPath, [resolve(PEER, `${script}.mjs`), '--port', String(port), '--origin', PAGE, ...(script === 'peer' ? ['--pause', '50'] : [])],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  ending.push(() => { child.kill('SIGKILL'); });
  const lines: string[] = [];
  createInterface({ input: child.stdout! }).on('line', (line) => { lines.push(line); });
  const word = (name: string): string | undefined => lines.filter(line => line.startsWith(`${name} `)).at(-1)?.slice(name.length + 1);
  await until(() => word(script === 'peer' ? 'token' : 'address') !== undefined);
  return { lines, kill: () => child.kill('SIGKILL'), address: () => word('address')!, token: () => word('token')! };
}

/** She, with a voice. */
class SpeakingBody extends FakePerformer {
  readonly tracks: { samples: number; stopped: boolean }[] = [];
  readonly voice: StreamedSpeech;
  constructor() {
    super();
    const now = (): number => performance.now() / 1000;
    const { tracks } = this;
    const timeline: SoundTimeline = {
      get now() { return now(); },
      get heard() { return now() - 0.02; },
      running: true,
      open() {
        const track = { samples: 0, stopped: false };
        tracks.push(track);
        return { play(wave) { expect(track.stopped).toBe(false); track.samples += wave.length; }, stop() { track.stopped = true; } };
      },
    };
    this.voice = new StreamedSpeech(timeline);
  }
  override gesturing(): boolean { return false; }
  override startSound(text: string, cues: CueTrack): void { super.startSound(text, cues); this.voice.start(text, cues); }
  override sound(): SoundState { return this.voice.state(); }
  override stopSound(): void { super.stopSound(); this.voice.stop(); }
}

function page(origin = PAGE) {
  const body = new SpeakingBody();
  const scheduler = new ActionScheduler(body, (error) => { throw error; });
  const results: ControllerResult[] = [];
  const calls: string[] = [];
  const link = new ControllerLink(scheduler, {
    addresses: [], page: PAGE, speech: () => body.voice, onResult: (result) => { results.push(result); },
    // Node names no origin by itself, a browser does.
    open: (address) => { calls.push(address); return new WebSocket(address, { headers: { origin } } as unknown as string[]); },
  });
  let owed = performance.now();
  const clock = setInterval(() => { for (; owed < performance.now(); owed += 1000 / 60) { scheduler.step(); link.tend(); } }, 5);
  ending.push(() => { clearInterval(clock); link.disconnect(); });
  const told = (): string[] => results.map(result => `${result.id} ${result.status}${'reason' in result ? ` ${result.reason}` : ''}`);
  return { body, scheduler, link, results, told, calls };
}

describe.concurrent('the example controller at the other end of a socket', () => {
  it('speaks a streamed line to its end, tries again what was blocked, and hears what the person writes', async () => {
    const peer = await controller('peer');
    const { body, link } = page();
    body.way = 'blocked';
    body.work = false;
    expect(link.connect({ address: peer.address(), token: peer.token(), allows: ALL })).toBeNull();
    expect(link.phase).toBe('opening');
    expect(link.destination).toBe(peer.address());
    await until(() => peer.lines.includes('line succeeded'));
    expect(peer.lines).toContain('gesture succeeded');
    expect(body.tracks).toEqual([{ samples: SAMPLES, stopped: true }]);
    expect(body.mouths.some(mouth => mouth !== null && mouth.oh! > 0.7)).toBe(true);
    expect(body.mouths.at(-1)).toBeNull();
    await until(() => peer.lines.filter(line => line === 'sit failed blocked').length === 2);
    body.way = false;
    await until(() => peer.lines.includes('done'));
    expect(peer.lines.slice(peer.lines.indexOf('sit succeeded'), -1)).toEqual(['sit succeeded', 'stand succeeded', 'moveTo succeeded', 'pickUp succeeded', 'place succeeded']);
    expect(link.tell('reach')).toBe(true);
    await until(() => peer.lines.includes('reach succeeded'));
    expect(body.mistakes).toEqual([]);
    for (const action of Object.keys(EVERY)) expect(peer.lines, action).toContain(`${action} succeeded`);
    // What it writes down is how things went. The words of a line, its sound and what the person wrote are not in it.
    for (const line of peer.lines) expect(line).toMatch(/^(?:address ws:\/\/127\.0\.0\.1:\d+\/|token [0-9a-f]{32}|connected|done|[a-zA-Z]+ (?:succeeded|(?:failed|cancelled|rejected) [a-zA-Z]+))$/u);
  }, 15_000);

  it('takes back what is under way when the person writes so, and does not go on with its plan', async () => {
    const peer = await controller('peer');
    const { body, link, told } = page();
    link.connect({ address: peer.address(), token: peer.token(), allows: ALL });
    await until(() => body.voice.state().phase === 'playing');
    expect(link.tell('Stop')).toBe(true);
    await until(() => peer.lines.includes('line cancelled interrupted') && peer.lines.includes('done'));
    expect(body.going.size).toBe(0);
    expect(body.tracks[0]!.stopped).toBe(true);
    expect(told().filter(line => line.endsWith('cancelled interrupted')).length).toBeGreaterThanOrEqual(2);
    expect(peer.lines.some(line => line.startsWith('sit '))).toBe(false);
    expect(link.tell('reach')).toBe(true);
    await until(() => peer.lines.includes('reach succeeded'));
  }, 15_000);

  it('falls silent when the controller is lost in the middle of a line, and begins anew with the next one', async () => {
    const peer = await controller('peer');
    const { body, link, told, calls } = page();
    link.connect({ address: peer.address(), token: peer.token(), allows: ALL });
    await until(() => body.voice.state().phase === 'playing');
    peer.kill();
    await until(() => link.phase === 'off');
    expect(link.ending).toBe('connection lost');
    expect(body.going.size).toBe(0);
    expect(body.tracks[0]!.stopped).toBe(true);
    await until(() => told().filter(line => line.endsWith('cancelled disconnected')).length >= 2);
    expect(link.tell('hello')).toBe(false);
    // Long enough for anybody who would try again by himself.
    await new Promise((done) => { setTimeout(done, 1500); });
    expect(calls).toHaveLength(1);
    expect(link.phase).toBe('off');

    const next = await controller('peer');
    link.connect({ address: next.address(), token: next.token(), allows: ALL });
    await until(() => next.lines.includes('line succeeded'));
    expect(body.tracks.map(({ samples }) => samples)[1]).toBe(SAMPLES);
    expect(body.tracks[0]!.samples).toBeLessThan(SAMPLES);
    expect(body.mistakes).toEqual([]);
  }, 15_000);

  it('does not get in from another page, without the token, or with one that was used', async () => {
    const peer = await controller('peer');
    const stranger = page('http://127.0.0.1:18442');
    const token = peer.token();
    stranger.link.connect({ address: peer.address(), token, allows: ALL });
    await until(() => stranger.link.phase === 'off');
    const { link, results } = page();
    link.connect({ address: peer.address(), token: 'wrong', allows: ALL });
    await until(() => link.phase === 'off');
    link.connect({ address: peer.address(), token, allows: ALL });
    await until(() => link.phase === 'ready');
    const second = page();
    second.link.connect({ address: peer.address(), token, allows: ALL });
    await until(() => second.link.phase === 'off');
    expect(second.results).toEqual([]);
    await until(() => results.length > 0);
    expect(link.phase).toBe('ready');
  });

  it('is gone when the person says so or chooses another one, with everything it had under way', async () => {
    const [one, two] = [await controller('peer'), await controller('peer')];
    const { body, link, told } = page();
    link.connect({ address: one.address(), token: one.token(), allows: ALL });
    await until(() => body.voice.state().phase === 'playing');
    link.connect({ address: two.address(), token: two.token(), allows: ALL });
    expect(body.going.size).toBe(0);
    await until(() => one.lines.includes('disconnected') && link.phase === 'ready');
    await until(() => told().some(line => line.endsWith('disconnected')));
    link.disconnect();
    expect(link.phase).toBe('off');
    expect(link.ending).toBe('closed');
    expect(link.connect({ address: 'ws://controller.example/', token: 'x', allows: ALL })).toBe('insecure');
    expect(link.connect({ address: one.address(), token: 'two words', allows: ALL })).toBe('token');
    expect(link.phase).toBe('off');
  });
});

describe.concurrent('a controller that misbehaves', () => {
  it('is hung up on, and she goes on living', async () => {
    const log = vi.spyOn(console, 'error');
    const rude = await controller('rude');
    const codes = {
      garbage: 4002, binary: 4002, gap: 4002, repeat: 4002, version: 4002, session: 4002, direction: 4002, double: 4002, large: 4009, flood: 4008, loud: 4008, hasteful: 4002,
    };
    await Promise.all(Object.entries(codes).map(async ([way, code]) => {
      const { body, link, scheduler, told } = page();
      link.connect({ address: rude.address(), token: way, allows: ALL });
      await until(() => rude.lines.includes(`${way} ${code}`));
      expect(link.phase, way).toBe('off');
      expect(link.ending, way).toBe({ 4002: 'protocol error', 4008: 'limit exceeded', 4009: 'message too large' }[code]);
      // A step between two loud messages ends the line for coming too fast, before the connection ends for it.
      const ends = ['line cancelled disconnected', ...(way === 'loud' ? ['line failed streamError'] : [])];
      if (way !== 'hasteful') await until(() => told().some(line => ends.includes(line)));
      expect(body.going.size).toBe(0);
      const own: string[] = [];
      scheduler.connect(({ status }) => { own.push(status); }).submit({ id: 'mine', action: 'express', name: 'joy', weight: 1, durationMs: 50 });
      await until(() => own.includes('succeeded'));
    }));
    expect(log).not.toHaveBeenCalled();
  }, 15_000);

  it('cannot send her on to another address', async () => {
    const asked: string[] = [];
    const listen = async (name: string, answer: string): Promise<number> => {
      const server = createServer((_request, response) => { asked.push(name); response.end(); });
      server.on('upgrade', (_request, socket) => { asked.push(name); socket.end(answer); });
      await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
      ending.push(() => { server.close(); });
      return (server.address() as AddressInfo).port;
    };
    const other = await listen('other', 'HTTP/1.1 400 Bad Request\r\n\r\n');
    const first = await listen('first', `HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:${other}/\r\nContent-Length: 0\r\n\r\n`);
    const { link, body } = page();
    link.connect({ address: `ws://127.0.0.1:${first}/`, token: 'secret', allows: ALL });
    await until(() => link.phase === 'off');
    await new Promise((done) => { setTimeout(done, 300); });
    expect(asked).toEqual(['first']);
    expect(link.ending).toBe('connection lost');
    expect(body.begun).toBe(0);
  });

  it('is given up after five seconds without a welcome', async () => {
    const rude = await controller('rude');
    const { link } = page();
    const began = performance.now();
    link.connect({ address: rude.address(), token: 'silent', allows: ALL });
    await until(() => link.phase === 'greeting');
    await until(() => link.phase === 'off');
    expect(performance.now() - began).toBeGreaterThan(4900);
    expect(link.ending).toBe('limit exceeded');
  });

  it('ends only the line when its sound has a hole, comes too fast, stops or belongs to an older one', async () => {
    const rude = await controller('rude');
    const calls = await Promise.all((['hole', 'hasty', 'stall', 'late'] as const).map(async (way) => {
      const call = page();
      call.link.connect({ address: rude.address(), token: way, allows: ALL });
      await until(() => call.told().includes(way === 'late' ? 'next failed streamError' : 'line failed streamError'));
      return { way, ...call };
    }));
    for (const { link, body } of calls) {
      expect(link.phase).toBe('ready');
      expect(body.mistakes).toEqual([]);
    }
    const late = calls.at(-1)!;
    expect(late.told()).toContain('line cancelled interrupted');
    // Nothing of the old line reached the new one, which waited in vain for sound of its own.
    expect(late.body.tracks.map(({ samples }) => samples)).toEqual([12_000, 0]);
    expect(rude.lines.filter(line => line === 'late problem invalid')).toHaveLength(3);
  });
});
