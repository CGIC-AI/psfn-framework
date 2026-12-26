import { evaluateProactiveOutboundTimeGate } from '../../core/intention/proactive-time-gate.js';
import { createFleetOutwardQuietHoursResolver } from '../../core/scheduler/quiet-hours-release-stagger.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { SchedulerRuntimeConfig } from '../../system/config/scheduler-config.js';

/**
 * Whether quiet hours let a companion speak on a shared device now. Each one of
 * a fleet is held to the window her own lanes keep, so that the gateway never
 * releases her earlier: it ends later by her place in the fleet
 * (psfn-framework-m7jf2), and 'local' means the clock she has chosen.
 */
export function createSharedDeviceQuietHours(input: {
  /** Asked every time, to follow the live scheduler settings. */
  settings: () => Pick<SchedulerRuntimeConfig, 'episodicProcessing' | 'fleetStagger'>;
  fleet?: {
    companionIds: readonly string[];
    configForCompanion: (companionId: string) => SubstrateConfig;
  };
}): (nowMs: number, companionId: string) => boolean {
  const { fleet, settings } = input;
  return (nowMs, companionId) => {
    const { episodicProcessing, fleetStagger } = settings();
    let quietHours = episodicProcessing;
    if (fleet && quietHours.enabled) {
      let { timeZone } = quietHours;
      if (timeZone === 'local') {
        try {
          timeZone = fleet.configForCompanion(companionId).activeTimezone ?? timeZone;
        } catch {
          // Her settings are broken, so nobody knows her clock. The others on the device are still asked.
          return false;
        }
      }
      quietHours = createFleetOutwardQuietHoursResolver({
        quietHours: { ...quietHours, timeZone },
        fleetCompanionIds: fleet.companionIds,
        windowMs: fleetStagger.windowMs,
      })(companionId);
    }
    return evaluateProactiveOutboundTimeGate({ nowMs, quietHours }).allowed;
  };
}
