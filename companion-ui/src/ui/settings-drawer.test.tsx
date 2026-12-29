import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { SettingsDrawer } from './settings-drawer.js';
import type { CompanionDisplayController } from './use-companion-display.js';

it('offers no other companion while one is still being connected', () => {
  const ignore = vi.fn();
  const drawer = (connecting: boolean) => (
    <SettingsDrawer
      access="signed_in" onOpen={ignore}
      activeCompanionId="one"
      companions={['one', 'two'].map(companionId => ({ companionId, displayName: companionId, websocketPath: `/${companionId}` }))}
      connecting={connecting}
      spriteAnimations
      display={{ mode: 'none', available: true } as CompanionDisplayController}
      canShareLocation={false} connected
      locationEnabled={false}
      locationStatus="off"
      onClose={ignore} onConnect={ignore} onDisconnect={ignore} onLogin={ignore} onLogout={ignore}
      onSpriteAnimationsChange={ignore} onLocationEnabledChange={ignore}
    />
  );
  const { rerender } = render(drawer(true));
  const list = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Choose a companion' });
  expect(list().disabled).toBe(true);
  rerender(drawer(false));
  expect(list().disabled).toBe(false);
  const settings = screen.getByLabelText('Settings');
  expect(settings.textContent).not.toMatch(/Z02|badge|Switch Partner|Advanced|Account|Audio|Home Screen|WebSocket|device authority/i);
  expect(settings.querySelector('details, p, select')).toBeNull();
  expect(screen.queryByLabelText('Share location while open')).toBeNull();
  expect(screen.getByRole('button', { name: 'Log out' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
});
