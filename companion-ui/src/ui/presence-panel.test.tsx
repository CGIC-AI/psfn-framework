import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialHubStreamState, type HubStreamMessage, type HubStreamState } from '../lib/stream/hub-stream.js';
import { PresencePanel, presenceOf, turnOf, type Presence } from './presence-panel.js';

const message = (role: 'assistant' | 'user', content: string, fields: Partial<HubStreamMessage> = {}): HubStreamMessage =>
  ({ id: `${role}:${content}`, role, content, live: false, final: true, sequence: 1, receivedAt: new Date().toISOString(), ...fields });
const ready = (fields: Partial<HubStreamState> = {}): HubStreamState =>
  ({ ...createInitialHubStreamState(), connection: 'ready', phase: 'listening', ...fields });
const microphone = { phase: 'idle', detail: 'Microphone is off.', handsFree: false, wakeLockHeld: false } as const;

function panel(presence: Presence, fields: Partial<Parameters<typeof PresencePanel>[0]> = {}) {
  const props = {
    label: 'Canopy', presence, stream: ready(), speaking: false, microphone, voiceAvailable: true, readAloud: false,
    composer: { input: '', setInput: vi.fn(), clearInput: vi.fn() },
    onToggleVoice: vi.fn(), onSend: vi.fn(), onSignIn: vi.fn(), ...fields,
  };
  const view = render(<PresencePanel {...props} />);
  return { ...view, props, again: (next: Partial<typeof props>) => { view.rerender(<PresencePanel {...props} {...next} />); } };
}

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('what is going on between her and the person', () => {
  const now = { access: 'signed_in', connecting: false, hearing: false, speaking: false, playing: false, stream: ready() } as const;
  const reply = message('assistant', 'Well', { live: true, final: false });
  const heard = message('user', 'And also', { live: true, final: false });

  it.each<[string, Partial<Parameters<typeof presenceOf>[0]>, Presence]>([
    ['nothing happens', {}, 'here'],
    ['the microphone is on', { hearing: true }, 'listening'],
    ['a message waits for its answer', { hearing: true, stream: ready({ phase: 'responding' }) }, 'thinking'],
    ['her words arrive', { hearing: true, stream: ready({ phase: 'responding', liveAssistant: reply }) }, 'speaking'],
    ['her voice outlasts the reply', { speaking: true, playing: true }, 'speaking'],
    ['her next sentence is on its way', { speaking: true }, 'speaking'],
    ['somebody talks while she speaks', { hearing: true, speaking: true, playing: true, stream: ready({ liveUser: heard }) }, 'speaking'],
    ['her answer waits until somebody has finished', { hearing: true, speaking: true, stream: ready({ liveUser: heard }) }, 'listening'],
    ['she writes the answer that waits for them', { hearing: true, speaking: true, stream: ready({ phase: 'responding', liveUser: heard, liveAssistant: reply }) }, 'thinking'],
    ['the companion is switched', { connecting: true, speaking: true }, 'connecting'],
    ['the session is being read', { access: 'loading' }, 'connecting'],
    ['the connection broke', { stream: ready({ connection: 'disconnected' }) }, 'apart'],
    ['the device is offline', { access: 'offline' }, 'apart'],
    ['nobody is signed in', { access: 'signed_out', connecting: true }, 'signed_out'],
  ])('when %s', (_name, fields, presence) => {
    expect(presenceOf({ ...now, ...fields })).toBe(presence);
  });

  it('moves her body only as far as a conversation takes place', () => {
    expect((['signed_out', 'apart', 'connecting', 'here', 'listening', 'thinking', 'speaking'] as const).map(turnOf))
      .toEqual(['idle', 'idle', 'idle', 'idle', 'listening', 'thinking', 'talking']);
  });
});

describe('the panel in front of her', () => {
  it('starts and stops the voice from one control', () => {
    const { getByRole, props, again } = panel('here');
    fireEvent.click(getByRole('button', { name: 'Start hands-free voice' }));
    expect(props.onToggleVoice).toHaveBeenCalledOnce();
    again({ presence: 'listening', voiceAvailable: false, microphone: { ...microphone, phase: 'active', wakeLockHeld: true } });
    const stop = getByRole('button', { name: 'Stop hands-free voice' });
    expect(stop.getAttribute('aria-pressed')).toBe('true');
    expect(stop.hasAttribute('disabled')).toBe(false);
    expect(getByRole('status').textContent).toBe('Listening…');
  });

  it('has the same switch for reading replies aloud, and keeps it beside Stop', () => {
    const onToggleReadAloud = vi.fn();
    const { getByRole, queryByRole, again } = panel('here');
    expect(queryByRole('button', { name: 'Read replies aloud' })).toBeNull();
    again({ presence: 'speaking', speaking: true, readAloud: true, onToggleReadAloud, onStop: vi.fn() });
    const button = getByRole('button', { name: 'Read replies aloud' });
    expect(button.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(button);
    expect(onToggleReadAloud).toHaveBeenCalledOnce();
    expect(getByRole('button', { name: 'Stop Canopy speaking' })).toBeTruthy();
  });

  it('says why the microphone does not work', () => {
    const { getByText, getByRole } = panel('here', {
      voiceAvailable: false, microphone: { ...microphone, phase: 'error', detail: 'Microphone permission was denied.' },
    });
    expect(getByText('Microphone permission was denied.')).toBeTruthy();
    expect(getByRole('button', { name: 'Start hands-free voice' }).hasAttribute('disabled')).toBe(true);
  });

  it('offers to stop only what is going on', () => {
    const onStop = vi.fn();
    const { getByRole, queryByRole, again } = panel('here');
    expect(queryByRole('button', { name: /^Stop/ })).toBeNull();
    again({ presence: 'speaking', speaking: true, onStop });
    fireEvent.click(getByRole('button', { name: 'Stop Canopy speaking' }));
    expect(onStop).toHaveBeenCalledOnce();
    again({ presence: 'thinking', onStop });
    expect(getByRole('button', { name: 'Stop this reply' })).toBeTruthy();
  });

  it('sends what was written with Enter, but not in the middle of composing a character', () => {
    const { getByRole, getByLabelText, props, again } = panel('here');
    fireEvent.click(getByRole('button', { name: 'Write a message' }));
    again({ composer: { ...props.composer, input: ' Good morning ' } });
    const field = getByLabelText('Write to Canopy');
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(field, { key: 'Enter', shiftKey: true });
    expect(props.onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(props.onSend).toHaveBeenCalledExactlyOnceWith('Good morning');
    expect(props.composer.clearInput).toHaveBeenCalledOnce();
    expect(getByLabelText('Write to Canopy')).toBeTruthy();
  });

  it('puts the keyboard of a phone away after sending', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const { getByRole, queryByLabelText, again, props } = panel('here');
    fireEvent.click(getByRole('button', { name: 'Write a message' }));
    again({ composer: { ...props.composer, input: 'Hello' } });
    fireEvent.click(getByRole('button', { name: 'Send to Canopy' }));
    expect(queryByLabelText('Write to Canopy')).toBeNull();
  });

  it('keeps a draft while there is nobody to send it to', () => {
    const { getByRole, again, props } = panel('here');
    fireEvent.click(getByRole('button', { name: 'Write a message' }));
    again({ presence: 'apart', composer: { ...props.composer, input: 'Are you there?' } });
    expect(getByRole('status').textContent).toBe('Not connected');
    expect(getByRole('button', { name: 'Send to Canopy' }).hasAttribute('disabled')).toBe(true);
    fireEvent.keyDown(getByRole('textbox'), { key: 'Enter' });
    expect(props.onSend).not.toHaveBeenCalled();
    expect(props.composer.clearInput).not.toHaveBeenCalled();
  });

  it('offers only to sign in when nobody is signed in', () => {
    const { getByRole, getAllByRole, props } = panel('signed_out');
    fireEvent.click(getByRole('button', { name: 'Sign in' }));
    expect(props.onSignIn).toHaveBeenCalledOnce();
    expect(getAllByRole('button')).toHaveLength(1);
  });

  it('shows what it hears and what waits for an answer', () => {
    const { getByText, queryByText, again } = panel('listening', { stream: ready({ liveUser: message('user', 'Do you rem', { live: true, final: false }) }) });
    expect(getByText('Do you rem')).toBeTruthy();
    const asked = ready({ messages: [message('user', 'Do you remember?')] });
    again({ presence: 'thinking', stream: asked });
    expect(getByText('Do you remember?')).toBeTruthy();
    again({ presence: 'here', stream: asked });
    expect(queryByText('Do you remember?')).toBeNull();
  });
});

describe('subtitles', () => {
  const said = (receivedAt: string) => ready({ messages: [message('assistant', 'I do.', { receivedAt })] });

  it('follow her words while they arrive', () => {
    const { getByRole, again } = panel('speaking', { stream: ready({ liveAssistant: message('assistant', 'I', { live: true, final: false }) }) });
    expect(getByRole('region', { name: 'Canopy says' }).textContent).toBe('I');
    again({ stream: ready({ liveAssistant: message('assistant', 'I do', { live: true, final: false }) }) });
    expect(getByRole('region', { name: 'Canopy says' }).textContent).toBe('I do');
  });

  it('stay long enough to be read, and then leave her alone', () => {
    vi.useFakeTimers();
    const { queryByRole } = panel('here', { stream: said(new Date().toISOString()) });
    act(() => { vi.advanceTimersByTime(2_900); });
    expect(queryByRole('region')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(queryByRole('region')).toBeNull();
  });

  it('stay for as long as her voice lasts, and a moment longer', () => {
    vi.useFakeTimers();
    const stream = said(new Date().toISOString());
    const { queryByRole, again } = panel('speaking', { stream, speaking: true });
    act(() => { vi.advanceTimersByTime(20_000); });
    expect(queryByRole('region')).toBeTruthy();
    again({ presence: 'here', stream, speaking: false });
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(queryByRole('region')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(queryByRole('region')).toBeNull();
  });

  it('do not bring back what was said long ago', () => {
    expect(panel('here', { stream: said('2020-01-01T00:00:00.000Z') }).queryByRole('region')).toBeNull();
  });
});
