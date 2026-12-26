// The agent's screening service as `main.ts` gets it: real policy file, real
// first layer, and a receipt store that answers as the test says.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubstrateAgent } from '../../../core/agent/substrate-agent.js';
import type { CogSecReceiptStorePort } from '../../../core/cogsec/receipts/contracts.js';
import type { SessionManager } from '../../../core/session/manager.js';
import type { CogSecMode } from '../../../shared/contracts/cogsec-mode.js';
import type { CogSecReceipt } from '../../../shared/contracts/cogsec-receipt.js';
import { EventBus } from '../../../shared/event-bus.js';
import { INTAKE_POLICY_FILE_NAME } from '../../../system/config/intake-policy-config.js';
import { createAgentObservations } from './cogsec-observation-wiring.js';
import { wireAgentCognitionIntake } from './cognition-intake-wiring.js';

const NEVER = new Promise<never>(() => undefined);
const DOCUMENT = {
  sourceClass: 'document',
  origin: { ref: 'file:///notes/trams.md' },
  scope: 'context',
} as const;

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-intake-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function wire(mode: CogSecMode, record: CogSecReceiptStorePort['record']) {
  const systemDataDir = join(root, 'system');
  const companionDataDir = join(root, 'companion');
  mkdirSync(systemDataDir, { recursive: true });
  mkdirSync(companionDataDir, { recursive: true });
  const seed = JSON.parse(
    readFileSync(join(process.cwd(), 'config', 'intake-policy.seed.json'), 'utf8'),
  ) as Record<string, unknown>;
  writeFileSync(join(systemDataDir, INTAKE_POLICY_FILE_NAME), JSON.stringify({ ...seed, mode }));
  const cogSecReceiptStore = {
    record: vi.fn(record),
  } as unknown as CogSecReceiptStorePort;
  const observations = createAgentObservations(mode);
  const { intakeScreening } = wireAgentCognitionIntake({
    systemDataDir,
    companionDataDir,
    eventBus: new EventBus(),
    humanEscalationControlPlane: {} as never,
    humanEscalationStore: {} as never,
    cogSecReceiptStore,
    observations,
    sessionManager: { intakeScreening: null } as unknown as SessionManager,
    agentLoop: {} as unknown as SubstrateAgent,
    log: { info: vi.fn(), error: vi.fn() },
  });
  return { screening: intakeScreening!, record: cogSecReceiptStore.record, observations };
}

describe('the agent\'s screening service in shadow', () => {
  it('admits a message although its receipt is never written', async () => {
    const { screening, record } = wire('shadow', () => NEVER);

    const first = await screening.screen('The tram was on time.', DOCUMENT);
    const second = await screening.screen('And so was the next one.', DOCUMENT);

    await vi.waitFor(() => { expect(record).toHaveBeenCalled(); });
    expect(first.effectiveText).toBe('The tram was on time.');
    expect(first.snapshot.receiptId).toBe(first.receipt?.receiptId);
    expect(second.snapshot.receiptId).toBe(second.receipt?.receiptId);
  });

  it('writes the receipts it handed out, one after the other', async () => {
    const written: CogSecReceipt[] = [];
    const { screening, observations } = wire('shadow', async receipt => { written.push(receipt); });

    const first = await screening.screen('The tram was on time.', DOCUMENT);
    const second = await screening.screen('And so was the next one.', DOCUMENT);
    await observations!.settled();

    expect(written).toEqual([first.receipt, second.receipt]);
  });

  it('admits a message whose receipt cannot be written', async () => {
    const { screening, observations } = wire('shadow', async () => {
      throw new Error('receipt store unavailable');
    });

    const result = await screening.screen('The tram was on time.', DOCUMENT);
    await observations!.settled();

    expect(result).toMatchObject({ withheld: false, effectiveText: 'The tram was on time.' });
    expect(result.receiptIssuanceError).toBeUndefined();
  });
});

describe.each(['boundary', 'strict'] as const)('the agent\'s screening service in %s', mode => {
  it('waits for the receipt', async () => {
    let finish = (): void => undefined;
    const { screening, record, observations } = wire(mode, () => new Promise<void>(resolve => {
      finish = resolve;
    }));
    const answered = vi.fn();

    const result = screening.screen('The tram was on time.', DOCUMENT);
    void result.then(answered);
    await vi.waitFor(() => { expect(record).toHaveBeenCalled(); });
    await new Promise(resolve => { setImmediate(resolve); });
    expect(answered).not.toHaveBeenCalled();

    finish();
    expect((await result).receipt).toBeDefined();
    expect(observations).toBeNull();
  });

  it('says when the receipt could not be written', async () => {
    const { screening } = wire(mode, async () => { throw new Error('receipt store unavailable'); });

    const result = await screening.screen('The tram was on time.', DOCUMENT);

    expect(result.receipt).toBeUndefined();
    expect(result.receiptIssuanceError).toBe('receipt store unavailable');
  });
});
