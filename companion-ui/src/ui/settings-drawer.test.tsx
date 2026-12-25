import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { createInitialHubStreamState } from '../lib/stream/hub-stream.js';
import { SettingsDrawer } from './settings-drawer.js';
import type { CompanionDisplayController } from './use-companion-display.js';

it('offers no other companion while one is still being connected', () => {
  const ignore = vi.fn();
  const drawer = (connecting: boolean) => (
    <SettingsDrawer
      access={{ state: 'signed_in', humanLabel: 'Partner', humanDetail: 'owner' }}
      activeCompanionId="one"
      companions={['one', 'two'].map(companionId => ({ companionId, displayName: companionId, websocketPath: `/${companionId}` }))}
      connecting={connecting}
      spriteAnimations
      display={{ mode: 'none', available: true } as CompanionDisplayController}
      companionLabel="one"
      locationEnabled={false}
      locationStatus="off"
      streamState={createInitialHubStreamState()}
      z02LinkState={{ phase: 'idle', detail: '' }}
      onClose={ignore} onConnect={ignore} onDisconnect={ignore} onLogin={ignore} onLogout={ignore}
      onCompanionChange={ignore} onSpriteAnimationsChange={ignore} onLocationEnabledChange={ignore}
      onSwitchUser={ignore} onZ02Disconnect={ignore} onZ02Link={ignore}
    />
  );
  const { rerender } = render(drawer(true));
  const list = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Active companion' });
  expect(list().disabled).toBe(true);
  rerender(drawer(false));
  expect(list().disabled).toBe(false);
});
