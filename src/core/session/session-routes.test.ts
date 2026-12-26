import { describe, expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { recordFileIo } from '../../test-support/recorded-file-io.js';
import { SessionRouteStore } from './session-routes.js';

describe('SessionRouteStore', () => {
  async function withTempFile(test: (filePath: string) => void | Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'psfn-session-routes-'));
    try {
      await test(join(dir, 'state', 'session-routes.json'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('persists active logical routes and retired session quarantine state', async () => {
    await withTempFile((filePath) => {
      const store = new SessionRouteStore(filePath, {
        now: () => new Date('2026-06-30T12:00:00.000Z'),
      });

      const result = store.resetSourceChannel({
        sourceChannelId: 'discord:guild:room',
        actor: 'operator',
        reason: 'poisoned context reset',
        mode: 'break_glass_quarantine',
      });

      expect(result.oldLogicalSessionId).toBe('discord:guild:room');
      expect(result.newLogicalSessionId).toMatch(
        /^discord:guild:room:session:20260630T120000Z-[0-9a-f-]{8}$/,
      );
      expect(store.resolve('discord:guild:room')).toBe(result.newLogicalSessionId);
      expect(store.resolveSourceChannelId(result.newLogicalSessionId)).toBe('discord:guild:room');
      expect(store.resolveSourceChannelId('discord:guild:room')).toBe('discord:guild:room');
      expect(store.isRetiredOrQuarantined('discord:guild:room')).toBe(true);
      expect(store.getRetiredLogicalSessionIds()).toEqual(new Set(['discord:guild:room']));

      const reloaded = new SessionRouteStore(filePath);
      expect(reloaded.resolve('discord:guild:room')).toBe(result.newLogicalSessionId);
      expect(reloaded.resolveSourceChannelId(result.newLogicalSessionId)).toBe('discord:guild:room');
      expect(reloaded.isRetiredOrQuarantined('discord:guild:room')).toBe(true);
      expect(reloaded.getRoute('discord:guild:room')?.retiredSessions[0]).toMatchObject({
        logicalSessionId: 'discord:guild:room',
        actor: 'operator',
        reason: 'poisoned context reset',
        mode: 'break_glass_quarantine',
      });
    });
  });

  it('fails closed when persisted route state contains unknown fields', async () => {
    await withTempFile((filePath) => {
      mkdirSync(join(filePath, '..'), { recursive: true });
      writeFileSync(filePath, JSON.stringify({
        version: 1,
        updatedAt: '2026-06-30T12:00:00.000Z',
        routes: {},
        legacyShortcut: true,
      }), 'utf-8');

      expect(() => new SessionRouteStore(filePath)).toThrow(
        'session route state contains unknown field "legacyShortcut"',
      );
    });
  });

  it('reloads routes written by another process before resolving', async () => {
    await withTempFile((filePath) => {
      const garden = new SessionRouteStore(filePath);
      const agent = new SessionRouteStore(filePath, {
        now: () => new Date('2026-08-10T17:55:08.000Z'),
      });

      const reset = agent.resetSourceChannel({
        sourceChannelId: 'discord:guild:room',
        actor: 'operator',
        reason: 'start a clean conversation',
      });

      expect(garden.resolve('discord:guild:room')).toBe(reset.newLogicalSessionId);
      expect(garden.getRoute('discord:guild:room')?.activeLogicalSessionId)
        .toBe(reset.newLogicalSessionId);
    });
  });

  it('answers from memory while the file stays the same', async () => {
    await withTempFile(async (filePath) => {
      const writer = new SessionRouteStore(filePath);
      const store = new SessionRouteStore(filePath);
      const reset = () => writer.resetSourceChannel({
        sourceChannelId: 'discord:guild:room',
        actor: 'operator',
        reason: 'start a clean conversation',
      });
      const askAboutATurn = () => {
        for (let entry = 0; entry < 50; entry += 1) store.isRetiredOrQuarantined('discord:guild:room');
        store.resolve('discord:guild:room');
        store.resolveSourceChannelId('discord:guild:room');
        store.listRoutes();
      };

      reset();
      const once = (await recordFileIo(() => store.resolve('discord:guild:room'))).bytesRead;
      expect(once).toBeGreaterThan(0);
      expect((await recordFileIo(askAboutATurn)).bytesRead).toBe(0);

      const { newLogicalSessionId } = reset();
      const again = (await recordFileIo(askAboutATurn)).bytesRead;
      expect(again).toBeGreaterThan(once);
      expect(again).toBeLessThan(2 * once);
      expect(store.resolve('discord:guild:room')).toBe(newLogicalSessionId);
    });
  });

  it('does not act on a reset that could not be saved', async () => {
    await withTempFile((filePath) => {
      const { newLogicalSessionId } = new SessionRouteStore(filePath).resetSourceChannel({
        sourceChannelId: 'discord:guild:room',
        actor: 'operator',
        reason: 'start a clean conversation',
      });
      // The file itself can be read, but the name of its temporary file is too long to be written.
      const unwritablePath = join(dirname(filePath), `${'r'.repeat(240)}.json`);
      copyFileSync(filePath, unwritablePath);
      const store = new SessionRouteStore(unwritablePath);

      expect(() => store.resetSourceChannel({
        sourceChannelId: 'discord:guild:room',
        actor: 'operator',
        reason: 'once more',
      })).toThrow('ENAMETOOLONG');
      expect(store.resolve('discord:guild:room')).toBe(newLogicalSessionId);
    });
  });
});
