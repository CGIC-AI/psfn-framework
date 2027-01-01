import { asObject } from '../json.js';
import { modelBuffer } from '../model-fixture.js';
import { openAvatar, type AvatarPackage } from './package.js';

/** Where the sample of `packages/embodiment` lies, as the tests here see it. */
export const SAMPLE = '../../../../../packages/embodiment/sample';
/** Gives back a file of the sample. Only a test can read one. */
export type ReadSample = (name: string) => Uint8Array;
export type Files = Map<string, Uint8Array>;
type Json = Record<string, unknown>;

const text = (bytes: Uint8Array): Json => asObject(JSON.parse(new TextDecoder().decode(bytes)))!;
export const bytesOf = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

/** Changes the description inside a binary glTF. */
export function changed(file: Uint8Array, change: (document: Json) => void): Uint8Array {
  const size = new DataView(file.buffer, file.byteOffset).getUint32(12, true);
  const document = text(file.subarray(20, 20 + size));
  change(document);
  return new Uint8Array(modelBuffer(document, new Uint8Array(file.subarray(28 + size))));
}

/** There is no canvas here to read a picture with, and no test needs one. */
function plain(document: Json): void {
  delete document.images; delete document.textures;
  document.materials = (document.materials as Json[]).map(({ name, alphaMode }) => ({ name, ...(alphaMode !== undefined && { alphaMode }) }));
}

/** The files of a sample package, without their pictures. `folder` is empty or ends in a slash. */
export function sampleFiles(read: ReadSample, folder = ''): Files {
  const contents = read(`${folder}avatar.json`);
  const { files } = text(contents) as { readonly files: readonly { readonly path: string }[] };
  return new Map([['avatar.json', contents], ...files.map(({ path }) => {
    const bytes = read(folder + path);
    return [path, /\.(?:vrm|glb)$/u.test(path) ? changed(bytes, plain) : bytes] as const;
  })]);
}

/** Writes the fingerprints of the files as they are now into the list of contents. */
export async function sealed(files: Files): Promise<Files> {
  const contents = text(files.get('avatar.json')!);
  contents.files = await Promise.all([...files].filter(([path]) => path !== 'avatar.json').map(async ([path, bytes]) => ({
    path, sha256: [...new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)))].map(byte => byte.toString(16).padStart(2, '0')).join(''),
  })));
  return new Map([...files, ['avatar.json', bytesOf(contents)]]);
}

/** Changes one JSON file of a package. */
export function edit(files: Files, path: string, change: (json: Json) => void): void {
  const json = text(files.get(path)!);
  change(json);
  files.set(path, bytesOf(json));
}

/** Opens what is in the files, and notes what was asked for. */
export function opened(files: Files, asked: string[] = []): Promise<AvatarPackage> {
  return openAvatar((path) => {
    asked.push(path);
    const bytes = files.get(path);
    return bytes ? Promise.resolve(new Uint8Array(bytes).buffer) : Promise.reject(new Error(`There is no ${path}.`));
  });
}
