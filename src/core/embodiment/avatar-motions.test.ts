import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AvatarMotions, motionsByName } from './avatar-motions.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../shared/logger.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../shared/logger.js')>();
  return {
    ...original,
    createComponentLogger: (component: string) => {
      const logger = original.createComponentLogger(component);
      return component === 'AvatarMotions' ? { ...logger, warn } : logger;
    },
  };
});

type Listed = Record<string, unknown> & { id: string };

function manifestOf(...motions: Listed[]): string {
  return JSON.stringify({
    schema: 'psfn.avatar/1',
    name: 'Test figure',
    models: [],
    motions: motions.map((motion, index) => ({
      kind: 'gesture',
      ...(motion.kind === undefined ? { gesture: 'wave' } : {}),
      loop: false,
      file: `motions/${motion.id}.vrma`,
      sha256: String(index).padStart(64, '0'),
      bytes: 100,
      ...motion,
    })),
  });
}

describe('AvatarMotions', () => {
  let companionData: string;
  let folder: string;
  let motions: AvatarMotions;

  beforeEach(() => {
    warn.mockClear();
    companionData = mkdtempSync(join(tmpdir(), 'avatar-motions-'));
    folder = join(companionData, 'avatar');
    mkdirSync(folder);
    motions = new AvatarMotions(companionData);
  });

  afterEach(() => {
    rmSync(companionData, { recursive: true, force: true });
  });

  /** The way the documentation asks an operator to do it. */
  function install(manifest: string): void {
    writeFileSync(join(folder, 'manifest.next'), manifest);
    renameSync(join(folder, 'manifest.next'), join(folder, 'manifest.json'));
  }

  const ids = (): string[] => motions.list().map(({ id }) => id);

  it('lists what the manifest says at this moment and reads it again only after a change', () => {
    install(manifestOf({ id: 'stretch' }, { id: 'slow-dance', loop: true }));
    const first = motions.list();
    expect(first).toMatchObject([{ id: 'stretch', loop: false }, { id: 'slow-dance', loop: true }]);
    expect(motions.list()).toBe(first);

    install(manifestOf({ id: 'bow' }));
    expect(ids()).toEqual(['bow']);

    rmSync(folder, { recursive: true });
    expect(ids()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['is no JSON', () => { install('{'); }],
    ['breaks the contract', () => { install(manifestOf({ id: 'Moon Walk' })); }],
    ['is too large', () => { install(`${manifestOf()}${' '.repeat(256 * 1024)}`); }],
    ['is a symbolic link', () => {
      writeFileSync(join(companionData, 'elsewhere.json'), manifestOf({ id: 'bow' }));
      symlinkSync(join(companionData, 'elsewhere.json'), join(folder, 'manifest.json'));
    }],
    ['lies behind a symbolic link', () => {
      install(manifestOf({ id: 'bow' }));
      renameSync(folder, join(companionData, 'elsewhere'));
      symlinkSync(join(companionData, 'elsewhere'), folder);
    }],
  ])('names no motion when the manifest %s, says so once, and recovers', (_case, breakIt) => {
    breakIt();
    expect(ids()).toEqual([]);
    expect(ids()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);

    rmSync(folder, { recursive: true });
    mkdirSync(folder);
    install(manifestOf({ id: 'bow' }));
    expect(ids()).toEqual(['bow']);
  });
});

describe('motionsByName', () => {
  it('leaves out what an expression, a pose or a gesture brings anyway', () => {
    const hash = { sha256: 'a'.repeat(64), bytes: 1 };
    const offered = motionsByName([
      { id: 'breathing', kind: 'idle', loop: true, ...hash },
      { id: 'look-around', kind: 'idle', loop: false, ...hash },
      { id: 'attentive', kind: 'listening', loop: true, ...hash },
      { id: 'pondering', kind: 'thinking', loop: true, ...hash },
      { id: 'chatting', kind: 'talking', loop: true, ...hash },
      { id: 'mood-joy', kind: 'mood', expression: 'joy', loop: true, ...hash },
      { id: 'gesture-wave', kind: 'gesture', gesture: 'wave', loop: false, ...hash },
      { id: 'gesture-head-shake', kind: 'gesture', gesture: 'head_shake', loop: false, ...hash },
      { id: 'gesture-wave-both-hands', kind: 'gesture', gesture: 'wave', loop: false, ...hash },
      { id: 'slow-dance', kind: 'gesture', gesture: 'celebrate', loop: true, ...hash },
    ]);

    expect(offered.map(({ id }) => id)).toEqual(['look-around', 'gesture-wave-both-hands', 'slow-dance']);
  });
});
