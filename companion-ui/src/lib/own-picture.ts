/**
 * A picture somebody puts behind their companion. It never leaves the device, and there is one at most:
 * whoever signs in next does not find it.
 */

/** Not the prefix of the app's own cache, which a new version throws away. */
const STORE = 'companion-ui.picture';
const LONGEST_SIDE = 2560;

const placeOf = (owner: string): string => `/companion-ui/own-picture/${encodeURIComponent(owner)}`;

/** Makes it as large as a big screen needs, and leaves out what a camera writes into its files, such as the place. */
export async function redraw(file: Blob): Promise<Blob> {
  const image = await createImageBitmap(file);
  const share = Math.min(1, LONGEST_SIDE / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.width * share));
  canvas.height = Math.max(1, Math.round(image.height * share));
  canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  return await new Promise((resolve, reject) => {
    canvas.toBlob((blob) => { if (blob) resolve(blob); else reject(new Error('The picture could not be drawn.')); }, 'image/jpeg', 0.88);
  });
}

export async function keepPicture(owner: string, picture: Blob): Promise<void> {
  await forgetPicture();
  await (await caches.open(STORE)).put(placeOf(owner), new Response(picture));
}

export async function findPicture(owner: string): Promise<Blob | null> {
  if (!await caches.has(STORE)) return null;
  const kept = await (await caches.open(STORE)).match(placeOf(owner));
  return await kept?.blob() ?? null;
}

export async function forgetPicture(): Promise<void> {
  await caches.delete(STORE);
}
