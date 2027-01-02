import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Connection } from './connection.js';
import { EngineContext } from './context.js';
import type { Engine } from './engine.js';

afterEach(cleanup);

/** The way to a controller, as the page shows it while the link is in this phase. */
function open(link: Engine['link'], approved = true) {
  const connect = vi.fn(() => null);
  const allow = vi.fn();
  const engine = {
    link, actions: { link: { destination: 'wss://studio.example/figure', allow } }, needsApproval: () => !approved, approve: vi.fn(), connect, subscribe: () => () => undefined, getVersion: () => 0,
  } as unknown as Engine;
  render(<EngineContext value={engine}><Connection /></EngineContext>);
  return { connect, allow };
}
const box = (name: string): HTMLInputElement => screen.getByRole('checkbox', { name, hidden: true });

it('sends neither words nor touches unless the person ticks them, and says where it goes before it does', () => {
  const { connect } = open('off', false);
  expect([box('It gets what I write to it').checked, box('It hears where I touch the figure').checked]).toEqual([false, false]);
  fireEvent.change(screen.getByRole('textbox', { name: 'Address', hidden: true }), { target: { value: 'wss://studio.example/figure' } });
  fireEvent.change(screen.getByLabelText('Token that it shows'), { target: { value: 'once' } });
  fireEvent.click(box('It gets what I write to it'));
  fireEvent.click(screen.getByRole('button', { name: 'Connect', hidden: true }));
  expect(screen.getByRole('group', { name: 'Approve this address', hidden: true }).textContent).toContain('studio.example');
  expect(connect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Approve and connect', hidden: true }));
  expect(connect).toHaveBeenCalledWith({ address: 'wss://studio.example/figure', token: 'once', allows: { commands: true, text: true, contact: false } });
});

it('shows where it is connected, and that only this one decides by itself', () => {
  const { allow } = open('ready');
  expect(screen.getByText('wss://studio.example/figure')).toBeTruthy();
  expect(screen.getByText(/only one that decides by itself/u)).toBeTruthy();
  fireEvent.click(box('It hears where I touch the figure'));
  expect(allow).toHaveBeenCalledWith('contact', true);
});
