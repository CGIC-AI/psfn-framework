export type KeyShortcut = 'undo' | 'redo' | 'save';

/** What these keys mean in the whole app. */
export function shortcutOf({ key, ctrlKey, metaKey, shiftKey, altKey }: KeyboardEvent): KeyShortcut | null {
  if (!(ctrlKey || metaKey) || altKey) return null;
  switch (key.toLowerCase()) {
    case 'z': return shiftKey ? 'redo' : 'undo';
    case 'y': return shiftKey ? null : 'redo';
    case 's': return shiftKey ? null : 'save';
    default: return null;
  }
}

/** Where keys belong to what is being written. */
export const isTyping = (target: EventTarget | null): boolean => target instanceof Element && target.closest('input:not([type=checkbox], [type=radio], [type=range]), textarea, select, [contenteditable]') !== null;
