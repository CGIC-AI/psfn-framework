import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { resetActiveTimezone, setActiveTimezone } from '../../shared/time/active-timezone.js';
import type { SchedulerRuntimeConfig } from '../../system/config/scheduler-config.js';
import { createGatewayCompanionConfigResolver } from './companion-config-resolver.js';
import { createSharedDeviceQuietHours } from './shared-device-quiet-hours.js';

const FIRST = createCompanionId('11111111-1111-4111-8111-111111111111');
const SECOND = createCompanionId('22222222-2222-4222-8222-222222222222');
const environmentClock = process.env.TZ;

const settings = fromPartial<SchedulerRuntimeConfig>({
  episodicProcessing: {
    enabled: true, startLocalTime: '00:00', endLocalTime: '09:00', timeZone: 'local',
  },
  fleetStagger: { windowMs: 3_600_000 },
});
const at = (utc: string) => Date.parse(`2026-09-24T${utc}:00.000Z`);

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'quiet-hours-'));
  setActiveTimezone('UTC');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  resetActiveTimezone();
  if (environmentClock === undefined) delete process.env.TZ;
  else process.env.TZ = environmentClock;
});

/** The quiet hours of a gateway for two companions with these overlay files. */
function quietHoursOfTwo(overlays: Record<string, string>, scheduler = settings) {
  const companions = [FIRST, SECOND].map((companionId) => {
    const companionDataDir = join(root, companionId);
    mkdirSync(companionDataDir);
    const overlay = overlays[companionId];
    if (overlay !== undefined) writeFileSync(join(companionDataDir, 'settings.overlay.json'), overlay);
    return { companionId, companionDataDir };
  });
  return createSharedDeviceQuietHours({
    settings: () => scheduler,
    fleet: {
      companionIds: [FIRST, SECOND],
      configForCompanion: createGatewayCompanionConfigResolver({
        config: fromPartial({ activeTimezone: 'UTC' }),
        sharedSettings: { activeTimezone: 'UTC' },
        companions,
      }),
    },
  });
}

describe('createSharedDeviceQuietHours', () => {
  it('keeps each companion quiet by the clock she has chosen', () => {
    const allows = quietHoursOfTwo({ [SECOND]: '{ "activeTimezone": "Asia/Tokyo" }' });

    // Three at night for the first one, noon for the second.
    expect([FIRST, SECOND].map(id => allows(at('03:00'), id))).toEqual([false, true]);
    // Six in the evening for the first one, three at night for the second.
    expect([FIRST, SECOND].map(id => allows(at('18:00'), id))).toEqual([true, false]);
  });

  it('ends her window later by her place in the fleet, on her clock too', () => {
    const allows = quietHoursOfTwo({ [SECOND]: '{ "activeTimezone": "Asia/Tokyo" }' });

    expect(allows(at('00:15'), SECOND)).toBe(false);
    expect(allows(at('00:30'), SECOND)).toBe(true);
    expect(allows(at('09:00'), FIRST)).toBe(true);
  });

  it('leaves a window with a time zone of its own as it is', () => {
    const allows = quietHoursOfTwo({ [SECOND]: '{ "activeTimezone": "Asia/Tokyo" }' }, {
      ...settings, episodicProcessing: { ...settings.episodicProcessing, timeZone: 'UTC' },
    });

    expect([FIRST, SECOND].map(id => allows(at('03:00'), id))).toEqual([false, false]);
    expect([FIRST, SECOND].map(id => allows(at('18:00'), id))).toEqual([true, true]);
  });

  it('does not ask a companion whose clock nobody knows, and asks the others', () => {
    const allows = quietHoursOfTwo({ [FIRST]: '{ "activeTimezone": ' });

    expect([FIRST, SECOND].map(id => allows(at('18:00'), id))).toEqual([false, true]);
  });

  it('asks nobody for a clock while quiet hours are off', () => {
    const allows = quietHoursOfTwo({ [FIRST]: '{ "activeTimezone": ' }, {
      ...settings, episodicProcessing: { ...settings.episodicProcessing, enabled: false },
    });

    expect([FIRST, SECOND].map(id => allows(at('03:00'), id))).toEqual([true, true]);
  });

  it('goes by the clock of the process where one companion is served, and by the live settings', () => {
    let live = settings;
    const allows = createSharedDeviceQuietHours({ settings: () => live });

    expect(allows(at('03:00'), FIRST)).toBe(false);
    expect(allows(at('09:00'), FIRST)).toBe(true);
    live = { ...settings, episodicProcessing: { ...settings.episodicProcessing, endLocalTime: '02:00' } };
    expect(allows(at('03:00'), FIRST)).toBe(true);
  });
});
