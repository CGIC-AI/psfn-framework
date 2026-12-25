import { useEffect, useState } from 'react';
import { findPicture, forgetPicture, keepPicture, redraw } from '../lib/own-picture.js';

/**
 * The picture this person put behind their companion on this device: undefined while it is looked for,
 * null when there is none. A browser that keeps nothing has it until the page is closed.
 */
export function useOwnPicture(person: string | null | undefined) {
  const [picture, setPicture] = useState<Blob | null | undefined>(undefined);
  useEffect(() => {
    if (person === undefined) return;
    let current = true;
    setPicture(undefined);
    const found = person === null ? forgetPicture().then(() => null) : findPicture(person);
    found.catch(() => null).then((kept) => { if (current) setPicture(kept); });
    return () => { current = false; };
  }, [person]);

  /** Fails when the file is no picture. */
  async function choosePicture(file: Blob): Promise<void> {
    const next = await redraw(file);
    setPicture(next);
    if (person) await keepPicture(person, next).catch(() => undefined);
  }

  return { picture, choosePicture };
}
