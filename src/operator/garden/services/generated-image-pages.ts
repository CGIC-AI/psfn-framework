import type {
  AdminGeneratedImageListData,
  AdminGeneratedImagePosition,
  AdminGeneratedImageView,
} from './types.js';

const IMAGES_ON_A_PAGE = 30;

/** The position a list has ended at, or null if the text is not one that `pageOfGeneratedImages` gave out. */
export function decodeGeneratedImageCursor(cursor: string): AdminGeneratedImagePosition | null {
  let position: unknown;
  try {
    position = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(position)) return null;
  const [createdAt, id] = position as unknown[];
  return typeof createdAt === 'string' && typeof id === 'string' ? { createdAt, id } : null;
}

/** One page of a list that is sorted from new to old. */
export function pageOfGeneratedImages(
  images: readonly AdminGeneratedImageView[],
  after: AdminGeneratedImagePosition | undefined,
): Pick<AdminGeneratedImageListData, 'total' | 'images' | 'nextCursor'> {
  const start = after ? indexBehind(images, after) : 0;
  const page = images.slice(start, start + IMAGES_ON_A_PAGE);
  const last = page.at(-1);
  return {
    total: images.length,
    images: page,
    ...(last && start + page.length < images.length
      ? { nextCursor: Buffer.from(JSON.stringify([last.createdAt, last.id])).toString('base64url') }
      : {}),
  };
}

function indexBehind(images: readonly AdminGeneratedImageView[], { createdAt, id }: AdminGeneratedImagePosition): number {
  const last = images.findIndex(image => image.id === id);
  if (last >= 0) return last + 1;
  // It is gone, or somebody has taken away the mark the list asks for. What is as old as it may come twice then.
  const older = images.findIndex(image => image.createdAt.localeCompare(createdAt) <= 0);
  return older >= 0 ? older : images.length;
}
