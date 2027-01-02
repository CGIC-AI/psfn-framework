/** What a model file says about itself and about who may do what with it. */
export interface ModelNotes {
  readonly title: string | null;
  /** One line, as a package has it. */
  readonly license: string;
  /** In plain words, for whoever is about to open it. */
  readonly lines: readonly string[];
}

export type Json = Readonly<Record<string, unknown>>;
const NONE: ModelNotes = { title: null, license: 'Not stated', lines: ['The file says nothing about its licence.'] };

/** Goes down into something read from a file. What is not there is empty. */
export const inside = (value: unknown, ...keys: readonly string[]): Json => {
  const found = keys.reduce<unknown>((at, key) => (at as Json | null | undefined)?.[key], value);
  return typeof found === 'object' && found !== null ? found as Json : {};
};
/** One line of text without anything that could not be shown, or null. */
function line(value: unknown): string | null {
  const text = [value].flat().filter(one => typeof one === 'string').join(', ').replaceAll(/\p{Cc}+/gu, ' ').trim();
  return text === '' ? null : text.slice(0, 120);
}

/** Reads the description at the beginning of a GLB. Whether the file is sound is checked elsewhere. */
export function descriptionOf(data: ArrayBuffer): Json {
  try {
    const length = new DataView(data).getUint32(12, true);
    return JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, length))) as Json;
  } catch { return {}; }
}

export function readNotes(data: ArrayBuffer): ModelNotes {
  const extensions = inside(descriptionOf(data), 'extensions');
  const [now, old] = [inside(extensions, 'VRMC_vrm', 'meta'), inside(extensions, 'VRM', 'meta')];
  const title = line(now.name) ?? line(old.title);
  const author = line(now.authors) ?? line(old.author);
  const license = line(now.licenseUrl) ?? line(old.otherLicenseUrl) ?? line(old.licenseName);
  if (!title && !author && !license) return NONE;
  return {
    title, license: license ?? NONE.license,
    lines: [
      ...(author ? [`Made by ${author}.`] : []),
      license ? `Licence: ${license}` : NONE.lines[0]!,
      ...(line(now.copyrightInformation) ? [line(now.copyrightInformation)!] : []),
      now.allowRedistribution === true ? 'Its author allows to pass it on.' : 'It does not say that it may be passed on.',
    ],
  };
}
