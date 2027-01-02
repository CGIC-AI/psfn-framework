import { checkFile, digestOf, firstSnapshot, openAvatar, rigIdOf, STUDIO, WORLD_LIMITS, ZipReader, type Assets, type AvatarDocument, type World } from '@cgic/psfn-embodiment/worlds';
import { readNotes } from './model-notes.js';
import { said } from './words.js';

/** What is in an avatar package. */
const LIST = 'avatar.json';
const topmost = (paths: readonly string[]): string | undefined => paths.filter(path => path === LIST || path.endsWith(`/${LIST}`)).sort((a, b) => a.length - b.length)[0];

/** A world that could be opened: somebody new in the furnished room. Nothing of it is saved yet. */
export interface Candidate {
  /** What to call her. */
  readonly title: string;
  readonly world: World;
  readonly assets: Assets;
  /** Who made her, and who may do what with her. */
  readonly notes: readonly string[];
}

/** A name that documents accept: letters, digits, `_` and `-`, beginning with a letter. */
export function nameFrom(text: string): string {
  const plain = text.normalize('NFKD').replaceAll(/\p{M}/gu, '').replaceAll(/[^A-Za-z0-9_-]+/gu, '-').replaceAll(/^[^A-Za-z]+|-+$/gu, '');
  return plain.slice(0, 48) || 'figure';
}

function furnished(avatar: AvatarDocument, assets: Assets, mayShare: boolean): World {
  return {
    avatar, scene: STUDIO, snapshot: firstSnapshot(avatar.id, STUDIO), poses: new Map(), clips: [],
    files: avatar.files.map(({ path, sha256 }) => ({ ownerKind: 'avatar', ownerId: avatar.id, path, sha256, bytes: assets.get(sha256)!.byteLength, mayShare })),
  };
}

/** Reads an avatar package and checks all of it. */
export async function fromPackage(read: (path: string) => Promise<ArrayBuffer>, mayShare: boolean, progress: (done: number, of: number) => void): Promise<Candidate> {
  let [done, of] = [0, 0];
  const avatar = await openAvatar(async (path) => {
    const bytes = await read(path);
    // The list comes first and says how much there is. What is wrong with it is for `openAvatar` to say.
    if (path === 'avatar.json') {
      try { of = (JSON.parse(new TextDecoder().decode(bytes)) as AvatarDocument).files.length; } catch { of = 0; }
    } else progress(done += 1, of);
    return bytes;
  });
  const { manifest } = avatar;
  const assets = new Map(manifest.files.map(({ path, sha256 }) => [sha256, avatar.file(path)]));
  return { title: manifest.id, world: furnished(manifest, assets, mayShare), assets, notes: [`Licence: ${manifest.license}`] };
}

/** Somebody who came as a single file gets a list of contents of her own. Whatever it says about its use, only the person decides that it is passed on. */
export async function fromModel(file: File): Promise<Candidate> {
  const ending = /\.(vrm|glb)$/iu.exec(file.name)?.[1]?.toLowerCase();
  if (!ending) throw new Error('Choose a .vrm or .glb file, or the folder of an avatar package.');
  const data = await file.arrayBuffer();
  const path = `figure.${ending}`;
  // What an export would refuse is refused before she is kept.
  checkFile(path, new Uint8Array(data));
  const sha256 = await digestOf(data);
  const { title, license, lines } = readNotes(data);
  const name = title ?? file.name.replace(/\.[^.]+$/u, '');
  const avatar: AvatarDocument = { id: nameFrom(name), version: 1, model: path, rigId: await rigIdOf(data), license, files: [{ path, sha256 }] };
  const assets = new Map([[sha256, data]]);
  return { title: name, world: furnished(avatar, assets, false), assets, notes: lines };
}

/** An avatar package as one archive. Nothing in it is trusted more than in a folder. */
export async function fromArchive(file: Blob, progress: (done: number, of: number) => void): Promise<Candidate> {
  const zip = await ZipReader.open(file, WORLD_LIMITS).catch((error: unknown) => {
    throw new Error(`${said(error)} Unpack it and choose the folder instead.`, { cause: error });
  });
  const list = topmost(zip.names);
  if (list === undefined) throw new Error('There is no avatar.json in this archive, so it is no avatar package.');
  return fromPackage(async path => (await zip.read(list.slice(0, -LIST.length) + path)).buffer, false, progress);
}

/** The folder of an avatar package, as a file dialog gives it. */
export function fromFolder(files: readonly File[], progress: (done: number, of: number) => void): Promise<Candidate> {
  const pathOf = (file: File): string => file.webkitRelativePath || file.name;
  const inside = new Map(files.map(file => [pathOf(file), file]));
  const list = topmost([...inside.keys()]);
  if (list === undefined) return Promise.reject(new Error('There is no avatar.json in this folder, so it is no avatar package.'));
  const folder = list.slice(0, -LIST.length);
  return fromPackage(async path => inside.get(folder + path)?.arrayBuffer() ?? Promise.reject(new Error(`"${path}" is in the list, but not in the folder.`)), false, progress);
}
