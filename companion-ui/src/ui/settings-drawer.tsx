import {
  Activity,
  ChevronDown,
  Heart,
  Users,
  CircleStop,
  Loader2,
  LogIn,
  LogOut,
  Plug,
  Settings,
  UserRoundCog,
} from 'lucide-react';
import type { HubStreamState } from '../lib/stream/hub-stream.js';
import type { FleetRosterCompanion } from '../lib/fleet-roster.js';
import { DrawerHeader } from './overlay-drawer.js';
import type { DeviceLocationStatus } from './use-device-location.js';
import type { Z02LinkState } from './use-z02-link.js';
import { Z02LinkSection } from './z02-link-section.js';
import { HUD_PATH } from './config.js';
import { GlassesSettings } from './glasses-settings.js';
import { AvatarDisplaySettings } from './avatar-display-settings.js';
import { InstallAppSection } from './install-app-section.js';
import type { CompanionDisplayController } from './use-companion-display.js';

export type CompanionUiAccessPresentation = Readonly<{
  state: 'loading' | 'offline' | 'signed_out' | 'signed_in';
  humanLabel: string;
  humanDetail: string;
}>;

export function SettingsDrawer({
  access,
  onOpen,
  pendingElsewhere = 0,
  displayOrigin,
  activeCompanionId,
  companions,
  connecting,
  spriteAnimations,
  display,
  companionLabel,
  locationEnabled,
  locationStatus,
  streamState,
  z02LinkState,
  onClose,
  onConnect,
  onDisconnect,
  onLogin,
  onLogout,
  onCompanionChange,
  onSpriteAnimationsChange,
  onLocationEnabledChange,
  onSwitchUser,
  onZ02Disconnect,
  onZ02Link,
}: {
  access: CompanionUiAccessPresentation;
  onOpen?: (page: 'companions' | 'wishlist' | 'activity') => void;
  pendingElsewhere?: number;
  displayOrigin?: string;
  activeCompanionId: string | null;
  companions: readonly FleetRosterCompanion[];
  connecting: boolean;
  spriteAnimations: boolean;
  display: CompanionDisplayController;
  companionLabel: string;
  locationEnabled: boolean;
  locationStatus: DeviceLocationStatus;
  streamState: HubStreamState;
  z02LinkState: Z02LinkState;
  onClose: () => void;
  onConnect: () => void;
  onDisconnect: () => void;
  onLogin: () => void;
  onLogout: () => void;
  onCompanionChange: (companionId: string) => void;
  onSpriteAnimationsChange: (value: boolean) => void;
  onLocationEnabledChange: (value: boolean) => void;
  onSwitchUser: () => void;
  onZ02Disconnect: () => void;
  onZ02Link: () => void;
}) {
  const attached = streamState.session;
  const companion = companions.find(entry => entry.companionId === activeCompanionId);
  return (
    <aside className="overlay-drawer" aria-label="Settings">
      <DrawerHeader icon={<Settings aria-hidden />} title="Settings" onClose={onClose} />
      <div className="drawer-content">
        {access.state === 'signed_in' && displayOrigin && companion && (
          <GlassesSettings key={companion.companionId} companion={companion} displayOrigin={displayOrigin} />
        )}
        {onOpen && access.state === 'signed_in' && (
          <nav className="settings-links" aria-label="Companion tools">
            <button type="button" aria-label="Choose a companion" onClick={() => onOpen('companions')}>
              <Users aria-hidden />Companions{pendingElsewhere > 0 && <span>{pendingElsewhere} pending</span>}
            </button>
            <button type="button" aria-label="Open wishlist" onClick={() => onOpen('wishlist')}><Heart aria-hidden />Wishlist</button>
            <button type="button" onClick={() => onOpen('activity')}><Activity aria-hidden />Diagnostics</button>
          </nav>
        )}
        <section className="settings-section" aria-label="Account and device authority">
          <h2>Account</h2>
          <ReadOnlyAuthority label="Partner" value={access.humanLabel} detail={access.humanDetail} />
          <ReadOnlyAuthority
            label="Device"
            value={attached?.deviceName ?? 'Not attached'}
            detail={attached?.deviceId ? 'Admitted by the gateway' : 'No current device authority'}
          />
          <ReadOnlyAuthority
            label="Place"
            value={attached?.place?.name ?? 'Not available'}
            detail={attached?.place ? 'Server-owned enrollment place' : 'No current place authority'}
          />
          <p>Partner login and enrolled device/place authority remain separate.</p>
          <div className="drawer-actions">
            {access.state === 'signed_out' && (
              <button className="primary-action" type="button" onClick={onLogin}>
                <LogIn aria-hidden /> Sign in
              </button>
            )}
            {access.state === 'signed_in' && (
              <button type="button" onClick={onSwitchUser}><UserRoundCog aria-hidden /> Switch Partner</button>
            )}
            {access.state === 'signed_in' && (
              <button type="button" onClick={onLogout}><LogOut aria-hidden /> Log out</button>
            )}
          </div>
        </section>

        <Z02LinkSection
          state={z02LinkState}
          onDisconnect={onZ02Disconnect}
          onLink={onZ02Link}
        />

        <section className="settings-section">
          <h2>Connection</h2>
          <p>Current status is {streamState.connection}.</p>
          <p>The WebSocket path, device, place, session, and channel are supplied by the same-origin gateway. They are never editable here.</p>
          <div className="drawer-actions">
            <button
              className="primary-action"
              type="button"
              onClick={onConnect}
              disabled={access.state === 'loading' || access.state === 'offline' || access.state === 'signed_out' || connecting}
            >
              {connecting ? <Loader2 aria-hidden className="spin" /> : <Plug aria-hidden />}
              Reconnect with fresh authority
            </button>
            <button type="button" onClick={onDisconnect} disabled={streamState.connection === 'idle'}>
              <CircleStop aria-hidden /> Close
            </button>
          </div>
        </section>

        <section className="settings-section">
          <h2>Audio</h2>
          <p>The microphone starts voice chat. Spoken turns are sent to the selected companion automatically.</p>
          <p>Use the text composer when you want to review a message before sending it.</p>
        </section>

        <section className="settings-section">
          <h2>Companion</h2>
          {access.state === 'signed_in' && companions.length > 0 && (
            <label className="segmented-field">
              <span>Active companion</span>
              <select
                aria-label="Active companion"
                value={activeCompanionId ?? ''}
                disabled={connecting}
                onChange={(event) => onCompanionChange(event.target.value)}
              >
                {companions.map(companion => (
                  <option value={companion.companionId} key={companion.companionId}>
                    {companion.displayName}
                  </option>
                ))}
              </select>
            </label>
          )}
          <ToggleRow label="Animation enabled" checked={spriteAnimations} onChange={onSpriteAnimationsChange} />
        </section>

        <AvatarDisplaySettings key={activeCompanionId} display={display} label={companionLabel} />
        {!displayOrigin && (
          <section className="settings-section" aria-label="Glasses">
            <h2>Meta Ray-Ban Display</h2>
            <p>Save this link as a glasses shortcut. You can also try it here with the arrow keys and Enter.</p>
            <a href={HUD_PATH}>Open glasses HUD</a>
          </section>
        )}
        <InstallAppSection />

        <section className="settings-section" aria-label="Location awareness">
          <h2>Location</h2>
          <p>
            Share your phone&apos;s location while the app is open so she knows where you are
            as a place (home, out) — never as raw coordinates. Coordinates are geofenced at the
            satellite hub and never reach the runtime. Turns off when the app is backgrounded.
          </p>
          <ToggleRow
            label="Share location while open"
            checked={locationEnabled}
            onChange={onLocationEnabledChange}
          />
          <p className="location-status" role="status">{describeLocationStatus(locationStatus)}</p>
        </section>

        <details className="settings-section advanced-section">
          <summary><span>Advanced</span><ChevronDown aria-hidden /></summary>
          <p>Diagnostics remain redacted. OAuth, session, assertion, enrollment, device, and channel credentials are never written to browser storage or logs.</p>
        </details>
      </div>
    </aside>
  );
}

export function describeLocationStatus(status: DeviceLocationStatus): string {
  switch (status) {
    case 'off':
      return 'Location sharing is off.';
    case 'unsupported':
      return 'This device has no geolocation support.';
    case 'transport-unavailable':
      return 'Location needs a satellite hub connection that keeps coordinates on-device; unavailable on this connection.';
    case 'suspended':
      return 'Paused while the app is in the background.';
    case 'watching':
      return 'Waiting for the satellite hub to resolve your first place update.';
    case 'located':
      return 'Sharing your current configured place while the app is open.';
    case 'unzoned':
      return 'Location sharing is working, but you are outside the satellite hub\'s configured places.';
    case 'poor-accuracy':
      return 'Location permission is on. Waiting for a more accurate fix.';
    case 'hub-rejected':
      return 'Location permission is still on, but the satellite hub could not update your place. Reconnect or turn sharing off and on to refresh the place status.';
    case 'denied':
      return 'Location permission is off. Allow it in your browser settings, then turn sharing off and on.';
    case 'error':
      return 'The browser could not get a fix. Permission is still on, and sharing will recover automatically.';
    default:
      return '';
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

function ReadOnlyAuthority({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="authority-row">
      <strong>{label}</strong>
      <span>{value}</span>
      <small>{detail}</small>
    </div>
  );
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
