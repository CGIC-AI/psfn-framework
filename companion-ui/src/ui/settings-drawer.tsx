import { Activity, CircleStop, Heart, Loader2, LogIn, LogOut, Plug, Settings, Users } from 'lucide-react';
import type { FleetRosterCompanion } from '../lib/fleet-roster.js';
import type { AccessState } from './companion-access.js';
import { DrawerHeader } from './overlay-drawer.js';
import type { DeviceLocationStatus } from './use-device-location.js';
import { HUD_PATH } from './config.js';
import { GlassesSettings } from './glasses-settings.js';
import { AvatarDisplaySettings } from './avatar-display-settings.js';
import { InstallAppSection } from './install-app-section.js';
import type { CompanionDisplayController } from './use-companion-display.js';

export function SettingsDrawer({
  access,
  onOpen,
  pendingElsewhere = 0,
  displayOrigin,
  activeCompanionId,
  companions,
  connecting,
  connected,
  spriteAnimations,
  display,
  canShareLocation,
  locationEnabled,
  locationStatus,
  onClose,
  onConnect,
  onDisconnect,
  onLogin,
  onLogout,
  onSpriteAnimationsChange,
  onLocationEnabledChange,
}: {
  access: AccessState['state'];
  onOpen: (page: 'companions' | 'wishlist' | 'activity') => void;
  pendingElsewhere?: number;
  displayOrigin?: string;
  activeCompanionId: string | null;
  companions: readonly FleetRosterCompanion[];
  connecting: boolean;
  connected: boolean;
  spriteAnimations: boolean;
  display: CompanionDisplayController;
  canShareLocation: boolean;
  locationEnabled: boolean;
  locationStatus: DeviceLocationStatus;
  onClose: () => void;
  onConnect: () => void;
  onDisconnect: () => void;
  onLogin: () => void;
  onLogout: () => void;
  onSpriteAnimationsChange: (value: boolean) => void;
  onLocationEnabledChange: (value: boolean) => void;
}) {
  const companion = companions.find(entry => entry.companionId === activeCompanionId);
  const signedIn = access === 'signed_in';
  return (
    <aside className="overlay-drawer" aria-label="Settings">
      <DrawerHeader icon={<Settings aria-hidden />} title="Settings" onClose={onClose} />
      <div className="drawer-content">
        {signedIn && (
          <>
            {displayOrigin && companion && (
              <GlassesSettings key={companion.companionId} companion={companion} displayOrigin={displayOrigin} />
            )}
            <nav className="settings-links" aria-label="Companion tools">
              <button type="button" aria-label="Choose a companion" disabled={connecting} onClick={() => onOpen('companions')}>
                <Users aria-hidden />Companions{pendingElsewhere > 0 && <span>{pendingElsewhere} pending</span>}
              </button>
              <button type="button" aria-label="Open wishlist" onClick={() => onOpen('wishlist')}><Heart aria-hidden />Wishlist</button>
              <button type="button" onClick={() => onOpen('activity')}><Activity aria-hidden />Diagnostics</button>
            </nav>
            {!displayOrigin && <a className="settings-section" href={HUD_PATH}>Open glasses HUD</a>}
            {display.available && <AvatarDisplaySettings key={activeCompanionId} display={display} />}
            <div className="settings-section">
              <ToggleRow label="Animation enabled" checked={spriteAnimations} onChange={onSpriteAnimationsChange} />
              {(canShareLocation || locationEnabled) && (
                <ToggleRow label="Share location while open" checked={locationEnabled} onChange={onLocationEnabledChange} />
              )}
              {locationEnabled && locationStatus !== 'off' && (
                <p className="location-status" role="status">{describeLocationStatus(locationStatus)}</p>
              )}
            </div>
          </>
        )}
        <InstallAppSection />
        {signedIn && (
          <div className="settings-session">
            <button type="button" onClick={onConnect} disabled={connecting}>
              {connecting ? <Loader2 aria-hidden className="spin" /> : <Plug aria-hidden />} Reconnect
            </button>
            {connected && (
              <button type="button" onClick={onDisconnect}><CircleStop aria-hidden /> Disconnect</button>
            )}
            <button type="button" onClick={onLogout}><LogOut aria-hidden /> Log out</button>
          </div>
        )}
        {access === 'signed_out' && (
          <button className="primary-action" type="button" onClick={onLogin}><LogIn aria-hidden /> Sign in</button>
        )}
        {access === 'offline' && <p role="status">Offline</p>}
        {access === 'loading' && <p role="status">Connecting…</p>}
      </div>
    </aside>
  );
}

export function describeLocationStatus(status: DeviceLocationStatus): string {
  switch (status) {
    case 'off': return '';
    case 'unsupported': return 'Location unavailable on this device.';
    case 'transport-unavailable': return 'Location unavailable on this connection.';
    case 'suspended': return 'Location paused.';
    case 'watching': return 'Finding your location…';
    case 'located': return 'Sharing your place.';
    case 'unzoned': return 'Outside your saved places.';
    case 'poor-accuracy': return 'Waiting for a clearer location.';
    case 'hub-rejected': return 'Place update failed. Reconnect to retry.';
    case 'denied': return 'Allow location access in Settings, then retry.';
    case 'error': return 'Location unavailable. Retrying…';
  }
}

export function describeLocationNotice(status: DeviceLocationStatus): string | null {
  switch (status) {
    case 'unzoned':
    case 'poor-accuracy':
    case 'hub-rejected':
    case 'denied':
    case 'error':
      return describeLocationStatus(status);
    default:
      return null;
  }
}

function ToggleRow({ checked, label, onChange }: {
  checked: boolean;
  label: string;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="toggle-row">
      <span>{label}</span>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}
