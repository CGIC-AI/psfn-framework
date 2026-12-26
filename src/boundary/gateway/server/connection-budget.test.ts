import { fromPartial } from '@total-typescript/shoehorn';
import { describe, expect, it } from 'vitest';
import type { GatewayRpcConnection } from '../transport.js';
import { GatewayConnectionBudget } from './connection-budget.js';

describe('Gateway topology connection ceiling', () => {
  it('fits two role slots per companion plus two pending sockets under a hard ceiling of 64', () => {
    expect(new GatewayConnectionBudget(false, 1).total).toBe(4);
    expect(new GatewayConnectionBudget(true, 2).total).toBe(6);
    expect(new GatewayConnectionBudget(true, 31).total).toBe(64);
    expect(() => new GatewayConnectionBudget(true, 32)).toThrow('fleet topology exceeds');
    expect(() => new GatewayConnectionBudget(true, 0)).toThrow('fleet topology exceeds');
  });

  it('knows who was let in, in either role, until the connection is released', () => {
    const budget = new GatewayConnectionBudget(true, 1);
    const [agent, signing, stranger] = [0, 1, 2].map(() => fromPartial<GatewayRpcConnection>({}));

    budget.reserve(agent!, 'agent', 'first');
    budget.reserve(signing!, 'internal_session_integrity', 'first');
    expect([agent!, signing!, stranger!].map(connection => budget.has(connection))).toEqual([true, true, false]);

    budget.release(agent!);
    expect(budget.has(agent!)).toBe(false);
  });
});
