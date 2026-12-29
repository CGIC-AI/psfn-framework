import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GlassesSettings } from './glasses-settings.js';

const companionId = '11111111-1111-4111-8111-111111111111';
const companion = { companionId, displayName: 'Canopy', websocketPath: '/companion-ui/companions/' + companionId + '/ws' };
const glasses = <GlassesSettings companion={companion} displayOrigin="https://display.example.test" />;
const sockets: Control[] = [];
const sprite = new Uint8Array([1, 2, 3]).buffer;
const picture = () => new Response(sprite, {
  headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(sprite.byteLength) },
});

class Control extends EventTarget {
  static readonly OPEN = 1;
  readyState = 1;
  readonly sent: unknown[] = [];
  constructor(readonly url: string) {
    super();
    sockets.push(this);
  }
  receive(state: unknown) {
    act(() => { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(state) })); });
  }
  send(frame: string | ArrayBuffer) {
    this.sent.push(typeof frame === 'string' ? JSON.parse(frame) : frame);
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const open = () => {
  render(glasses);
  return sockets.at(-1)!;
};

beforeEach(() => {
  sockets.length = 0;
  vi.stubGlobal('WebSocket', Control);
  vi.stubGlobal('fetch', vi.fn(async () => picture()));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('pairs through this site and leaves the gateway connected after Settings closes', async () => {
  const socket = open();
  expect(socket.url).toBe('ws://' + window.location.host + '/companion-ui/companions/' + companionId + '/display');
  socket.receive({ type: 'idle' });
  expect(socket.sent).toEqual([]);
  press('Generate pairing code');
  expect(socket.sent).toEqual([{ type: 'start' }]);
  const expiresAt = Date.now() + 120_000;
  socket.receive({ type: 'code', code: '012345', expiresAt });
  expect(screen.getByLabelText('Pairing code').textContent).toBe('012345');
  expect(screen.getByText('display.example.test')).toBeTruthy();
  expect(screen.getByRole('timer').textContent).toBe('2:00 left');
  await act(async () => { await Promise.resolve(); });
  expect(fetch).toHaveBeenCalledTimes(1);
  socket.receive({ type: 'match', match: '0012', expiresAt });
  expect(screen.getByLabelText('Match number').textContent).toBe('0012');
  expect(socket.sent).toEqual([{ type: 'start' }]);
  await act(async () => { press('Connect glasses'); });
  expect(fetch).toHaveBeenCalledWith('/companion-ui/hud-sprites.bin', expect.objectContaining({
    mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-cache',
  }));
  expect(socket.sent).toEqual([{ type: 'start' }, sprite, { type: 'confirm', match: '0012' }]);
  const linked = { type: 'linked', expiresAt: Date.now() + 1_800_000 };
  socket.receive(linked);
  expect(screen.getByText(/lock your phone/u)).toBeTruthy();
  cleanup();
  expect(socket.readyState).toBe(3);
  expect(socket.sent.at(-1)).toEqual({ type: 'confirm', match: '0012' });
  const again = open();
  again.receive(linked);
  press('Disconnect glasses');
  expect(again.sent).toEqual([{ type: 'stop' }]);
});

it('expires codes and cancels a mismatched request without sending artwork', async () => {
  vi.useFakeTimers();
  const socket = open();
  socket.receive({ type: 'code', code: '011123', expiresAt: Date.now() + 120_000 });
  act(() => { vi.advanceTimersByTime(120_000); });
  expect(screen.queryByLabelText('Pairing code')).toBeNull();
  press('Generate pairing code');
  socket.receive({ type: 'match', match: '0012', expiresAt: Date.now() + 120_000 });
  await act(async () => { press('Cancel'); });
  expect(socket.sent).toEqual([{ type: 'start' }, { type: 'stop' }]);
});

it('recovers after the phone sleeps, and a missing sprite bundle does not block confirmation', async () => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
  const socket = open();
  act(() => { socket.close(); });
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  const again = sockets.at(-1)!;
  expect(again).not.toBe(socket);
  again.receive({ type: 'match', match: '0234', expiresAt: Date.now() + 120_000 });
  await act(async () => { press('Connect glasses'); });
  expect(again.sent).toEqual([{ type: 'confirm', match: '0234' }]);
});

it('sends confirmation on the tap even if the phone sleeps before artwork arrives', async () => {
  let resolve!: (value: Response) => void;
  const sprites = new Promise<Response>(done => { resolve = done; });
  vi.stubGlobal('fetch', () => sprites);
  const socket = open();
  socket.receive({ type: 'match', match: '1234', expiresAt: Date.now() + 120_000 });
  press('Connect glasses');
  expect(socket.sent).toEqual([{ type: 'confirm', match: '1234' }]);
  cleanup();
  const again = open();
  again.receive({ type: 'code', code: '000000', expiresAt: Date.now() + 120_000 });
  await act(async () => { resolve(picture()); });
  expect(socket.sent).toEqual([{ type: 'confirm', match: '1234' }]);
  expect(again.sent).toEqual([]);
  again.receive({ type: 'match', match: 'bad', expiresAt: Date.now() + 120_000 });
  expect(again.readyState).toBe(3);
  expect(screen.getByRole('alert')).toBeTruthy();
});
