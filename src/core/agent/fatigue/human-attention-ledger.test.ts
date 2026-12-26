import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EventBus } from '../../../shared/event-bus.js';
import { recordFileIo } from '../../../test-support/recorded-file-io.js';
import type { HumanAttentionPressureEvent } from './human-attention-pressure.js';
import { HumanAttentionPressureLedger } from './human-attention-ledger.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const NOW_MS = 1_800_000_000_000;
const WINDOW_MS = 30 * MINUTE_MS;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'psfn-human-attention-ledger-'));
  tempDirs.push(dir);
  return dir;
}

function event(overrides: Partial<HumanAttentionPressureEvent> = {}): HumanAttentionPressureEvent {
  return {
    schemaVersion: 1,
    timestampMs: 1_000,
    localCompanionId: 'companion',
    contactId: 'human-a',
    channelId: 'channel-a',
    trustLevel: 'public',
    relationshipType: 'stranger',
    channelContext: 'direct_mention',
    weight: 2,
    pressureInWindow: 4,
    threshold: 3,
    decision: 'boundary_alert',
    reason: 'threshold_reached',
    suppressTurn: false,
    sourceMessageId: 'discord-message-1',
    turnId: 'turn-1',
    ...overrides,
  };
}

/** One message every ten minutes until now, the newest ten minutes ago. */
function writeHistory(path: string, messages: number): void {
  const rows: string[] = [];
  for (let ago = messages; ago > 0; ago -= 1) {
    const atMs = NOW_MS - ago * 10 * MINUTE_MS;
    rows.push(JSON.stringify({
      schemaVersion: 1,
      recordType: 'human_attention_pressure_event',
      eventId: `event-${ago}`,
      recordedAtMs: atMs,
      event: event({ timestampMs: atMs, sourceMessageId: `message-${ago}`, turnId: `turn-${ago}` }),
    }));
  }
  writeFileSync(path, `${rows.join('\n')}\n`, 'utf-8');
}

function openLedger(path: string, clock: { nowMs: number } = { nowMs: NOW_MS }): HumanAttentionPressureLedger {
  return new HumanAttentionPressureLedger(path, null, () => clock.nowMs, { windowMs: WINDOW_MS });
}

const CONVERSATION = {
  localCompanionId: 'companion',
  contactId: 'human-a',
  channelId: 'channel-a',
};

describe('HumanAttentionPressureLedger', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads as much for a long history as for a short one, at a start and at a message', async () => {
    const io: unknown[] = [];
    for (const messages of [1_000, 10_000]) {
      const path = join(makeTempDir(), 'human-attention-ledger.jsonl');
      writeHistory(path, messages);
      let ledger!: HumanAttentionPressureLedger;
      const start = await recordFileIo(() => { ledger = openLedger(path); });
      const message = await recordFileIo(() => {
        expect(ledger.findHumanAttentionPressureEvent({
          ...CONVERSATION,
          sourceMessageId: 'message-new',
          sourceMessageAtMs: NOW_MS - 1_000,
        })).toBeNull();
        expect(ledger.listHumanAttentionPressureEvents({
          ...CONVERSATION,
          sinceMs: NOW_MS - WINDOW_MS,
        }).map(entry => entry.sourceMessageId)).toEqual(['message-3', 'message-2', 'message-1']);
      });
      io.push({ start: start.bytesRead, message: message.bytesRead });
    }

    expect(io[1]).toEqual(io[0]);
    expect(io[1]).toMatchObject({ message: 0 });
  });

  it('still knows a message that is delivered again days later', () => {
    const path = join(makeTempDir(), 'human-attention-ledger.jsonl');
    writeHistory(path, 1_000);
    const ledger = openLedger(path);

    expect(ledger.findHumanAttentionPressureEvent({
      ...CONVERSATION,
      sourceMessageId: 'message-600',
      sourceMessageAtMs: NOW_MS - 600 * 10 * MINUTE_MS,
    })).toMatchObject({ turnId: 'turn-600' });
    expect(ledger.listHumanAttentionPressureEvents({
      ...CONVERSATION,
      sinceMs: NOW_MS - WINDOW_MS,
    })).toHaveLength(3);
  });

  it('knows a message although the clock of its platform is ahead', () => {
    const path = join(makeTempDir(), 'human-attention-ledger.jsonl');
    writeHistory(path, 1_000);

    expect(openLedger(path).findHumanAttentionPressureEvent({
      ...CONVERSATION,
      sourceMessageId: 'message-600',
      sourceMessageAtMs: NOW_MS - 600 * 10 * MINUTE_MS + 5 * MINUTE_MS,
    })).toMatchObject({ turnId: 'turn-600' });
  });

  it('lets go of what the rules no longer look at', async () => {
    const path = join(makeTempDir(), 'human-attention-ledger.jsonl');
    const clock = { nowMs: NOW_MS };
    const ledger = openLedger(path, clock);
    ledger.recordHumanAttentionPressureEvent(event({ timestampMs: clock.nowMs, sourceMessageId: 'first' }));
    clock.nowMs += DAY_MS;
    ledger.recordHumanAttentionPressureEvent(event({ timestampMs: clock.nowMs, sourceMessageId: 'second' }));

    const io = await recordFileIo(() => {
      expect(ledger.listHumanAttentionPressureEvents({ ...CONVERSATION, sinceMs: NOW_MS }))
        .toHaveLength(2);
    });
    expect(io.bytesRead).toBeGreaterThan(0);
  });

  it('reads for a page only as far back as the page asks, and lets others in between', async () => {
    const bytes: number[] = [];
    for (const messages of [1_000, 10_000]) {
      const path = join(makeTempDir(), 'human-attention-ledger.jsonl');
      writeHistory(path, messages);
      const ledger = openLedger(path);
      const io = await recordFileIo(async () => {
        const data = await ledger.getData({ sinceMs: NOW_MS - DAY_MS, limit: 2 });
        expect(data.aggregates.eventCount).toBe(144);
        expect(data.events.map(entry => entry.eventId)).toEqual(['event-1', 'event-2']);
      });
      bytes.push(io.bytesRead);

      let turns = 0;
      const others = setImmediate(function next() {
        turns += 1;
        waiting = setImmediate(next);
      });
      let waiting = others;
      const everything = await ledger.getData();
      clearImmediate(waiting);
      expect(everything.aggregates.eventCount).toBe(messages);
      expect(turns).toBeGreaterThanOrEqual(Math.floor(messages / 512));
    }

    expect(bytes[1]).toBe(bytes[0]);
  });

  it('starts although an old line is damaged, and says so where the line is asked for', async () => {
    const path = join(makeTempDir(), 'human-attention-ledger.jsonl');
    writeHistory(path, 200);
    writeFileSync(path, `{"schemaVersion":1,"recor\n${readFileSync(path, 'utf-8')}`, 'utf-8');

    const ledger = openLedger(path);
    await expect(ledger.getData()).rejects.toThrow('at line 201 from the end');

    appendFileSync(path, '{"schemaVersion":1,"recor', 'utf-8');
    expect(() => openLedger(path)).toThrow('at line 1 from the end');
  });

  it('persists and reloads privacy-minimal per-contact and per-channel events', async () => {
    const path = join(makeTempDir(), 'state', 'human-attention-ledger.jsonl');
    const ledger = new HumanAttentionPressureLedger(path);
    ledger.recordHumanAttentionPressureEvent(event());
    ledger.recordHumanAttentionPressureEvent(event({
      timestampMs: 2_000,
      contactId: 'human-b',
      decision: 'clear',
      reason: 'below_threshold',
    }));

    expect(readFileSync(path, 'utf-8')).not.toContain('messageText');
    const rebooted = new HumanAttentionPressureLedger(path);
    expect(rebooted.listHumanAttentionPressureEvents({
      localCompanionId: 'companion',
      contactId: 'human-a',
      channelId: 'channel-a',
      sinceMs: 0,
    })).toEqual([expect.objectContaining({
      contactId: 'human-a',
      decision: 'boundary_alert',
    })]);
    expect((await rebooted.getData()).aggregates).toMatchObject({
      eventCount: 2,
      boundaryAlertCount: 1,
    });
  });

  it('allowlists persisted event fields and rejects unknown fields on reload', () => {
    const path = join(makeTempDir(), 'state', 'human-attention-ledger.jsonl');
    const ledger = new HumanAttentionPressureLedger(path);
    ledger.recordHumanAttentionPressureEvent({
      ...event(),
      messageText: 'private message body',
    } as HumanAttentionPressureEvent);

    expect(readFileSync(path, 'utf-8')).not.toContain('private message body');
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    const eventValue = raw.event as Record<string, unknown>;
    eventValue.messageText = 'injected private text';
    const malformedPath = join(makeTempDir(), 'human-attention-ledger.jsonl');
    writeFileSync(malformedPath, `${JSON.stringify(raw)}\n`, 'utf-8');

    expect(() => new HumanAttentionPressureLedger(malformedPath))
      .toThrow('event contains unknown keys: messageText');
  });

  it('deduplicates the same physical source message after a ledger reload', () => {
    const path = join(makeTempDir(), 'state', 'human-attention-ledger.jsonl');
    const ledger = new HumanAttentionPressureLedger(path);
    ledger.recordHumanAttentionPressureEvent(event());
    const rebooted = new HumanAttentionPressureLedger(path);

    expect(rebooted.findHumanAttentionPressureEvent({
      localCompanionId: 'companion',
      contactId: 'human-a',
      channelId: 'channel-a',
      sourceMessageId: 'discord-message-1',
      sourceMessageAtMs: 1_000,
    })).toMatchObject({
      decision: 'boundary_alert',
      turnId: 'turn-1',
    });
  });

  it('subscribes to the typed event bus and stops after close', async () => {
    const eventBus = new EventBus();
    const ledger = new HumanAttentionPressureLedger(
      join(makeTempDir(), 'human-attention-ledger.jsonl'),
      eventBus,
    );

    await eventBus.emit('agent.human_attention_pressure', event());
    expect((await ledger.getData()).events).toHaveLength(1);
    ledger.close();
    await eventBus.emit('agent.human_attention_pressure', event({ timestampMs: 2_000 }));
    expect((await ledger.getData()).events).toHaveLength(1);
  });
});
