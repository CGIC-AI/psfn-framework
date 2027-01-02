/**
 * What the app wants of whatever it runs in, beside drawing and sound. A browser and the webviews of the desktop and phone apps offer
 * all of it in the same way, so there is one host. Somebody with another one changes only this file.
 */

/** Hands a file to the person: a browser puts it into the downloads, and the desktop app asks where it goes. */
export function saveFile(name: string, contents: Blob): void {
  const address = URL.createObjectURL(contents);
  const link = document.createElement('a');
  link.href = address;
  link.download = name;
  link.click();
  // It is read only after the press is over.
  setTimeout(() => { URL.revokeObjectURL(address); }, 60_000);
}

/** Whether what is stored here stays until the person removes it. Null where nobody tells. */
export const keepsStorage = async (): Promise<boolean | null> => navigator.storage?.persisted?.().catch(() => null) ?? null;
/** Asks for that. The browser may ask the person. */
export async function askForStorage(): Promise<void> { await navigator.storage?.persist?.(); }

/** The person, or their connection, wants to load as little as possible. */
export const savesData = (): boolean => (
  (navigator as { readonly connection?: { readonly saveData?: boolean } }).connection?.saveData === true || matchMedia('(prefers-reduced-data: reduce)').matches);
