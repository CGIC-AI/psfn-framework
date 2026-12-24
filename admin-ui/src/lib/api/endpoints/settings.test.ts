import { afterEach, expect, it, vi } from 'vitest';
import { updateSettings } from './settings';

afterEach(() => vi.unstubAllGlobals());

it('hands on what the server says about settings that wait for a restart', async () => {
  const saved = {
    ok: true,
    message: 'Settings updated. fsReadMaxBytes: saved, but not in use until you restart the companion.',
    status: {
      status: 'degraded',
      detail: 'fsReadMaxBytes: saved, but not in use until you restart the companion.',
      divergences: [],
    },
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(saved)));

  expect(await updateSettings({ fsReadMaxBytes: 1000 })).toEqual(saved);
});
