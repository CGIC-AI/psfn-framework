export const ROOM_MODES = { live: 'Live AR', photo: 'Photo', selfie: 'Selfie', scene: 'Scene' } as const;
export type RoomMode = keyof typeof ROOM_MODES;

export function roomHint(mode: RoomMode = 'live'): string {
  if (mode === 'live') return 'Tap the floor to walk. Tap to show controls.';
  return 'Drag to place her. Pinch to resize.';
}

export const roomLabel = (label: string, mode: RoomMode = 'live'): string => mode === 'live'
  ? `${label} in Live AR. Tap the floor to walk or touch the avatar.`
  : `${label} in ${ROOM_MODES[mode]}. ${roomHint(mode)} Arrow keys, plus and minus do the same.`;
