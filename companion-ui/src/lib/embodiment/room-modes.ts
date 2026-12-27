export const ROOM_MODES = { live: 'Overlay', photo: 'Photo', selfie: 'Selfie', scene: 'Scene' } as const;
export type RoomMode = keyof typeof ROOM_MODES;
export const roomNames = (native?: boolean) => native ? { ...ROOM_MODES, live: 'Live AR' } : ROOM_MODES;

export function roomHint(mode: RoomMode = 'live', floor = false): string {
  if (floor) return 'Floor detected. Tap the floor to move her.';
  if (mode === 'live') return 'Camera overlay. Tap to move her.';
  return 'Drag to place her. Pinch to resize.';
}

export const roomLabel = (label: string, mode: RoomMode = 'live', native = false): string => {
  const name = roomNames(native)[mode];
  if (native && (mode === 'live' || mode === 'photo')) return `${label} in ${name}. Tap a detected floor to walk or touch the avatar.`;
  if (mode === 'live') return `${label} in camera overlay. Tap to walk or touch the avatar.`;
  return `${label} in ${name}. ${roomHint(mode)} Arrow keys, plus and minus do the same.`;
};
