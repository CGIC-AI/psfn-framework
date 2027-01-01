/*
 * As much of ZIP as an archive of ours needs: stored and deflated entries, sizes up front, and nothing between, before or
 * after them. Everything that can hide something or mean two things is refused instead of interpreted.
 */

export type ArchiveReason = 'damaged' | 'unsafe' | 'unsupported' | 'tooLarge' | 'unlisted' | 'invalid' | 'newer';
/** Why an archive cannot be used. Nothing of it is kept. */
export class ArchiveError extends Error {
  override name = 'ArchiveError';
  constructor(readonly reason: ArchiveReason, what: string) { super(what); }
}

export interface ZipLimits { readonly entries: number; readonly packed: number; readonly unpacked: number; readonly file: number }
export interface ZipEntry { readonly name: string; readonly bytes: Uint8Array<ArrayBuffer> }

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const [LOCAL_SIZE, CENTRAL_SIZE, END_SIZE] = [30, 46, 22];
/** Names in UTF-8. */
const UTF8 = 0x800;
/** How hard the packer tried, which changes nothing for the reader. */
const EFFORT = 0x6;
/** 1 January 1980, so that the same world becomes the same file. */
const DAY = 0x21;
const LONGEST_NAME = 128;
/** The most that names and notes of other packers may add to one entry of the list. */
const MOST_EXTRA = 1024;

const TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value;
});
export function crc32(bytes: Uint8Array): number {
  let sum = 0xffffffff;
  for (const byte of bytes) sum = TABLE[(sum ^ byte) & 0xff]! ^ (sum >>> 8);
  return (sum ^ 0xffffffff) >>> 0;
}

async function deflate(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
}

/** Packs the entries in the order of their names. */
export async function writeZip(entries: readonly ZipEntry[]): Promise<Blob> {
  const parts: BlobPart[] = [];
  const list: BlobPart[] = [];
  let [at, listed] = [0, 0];
  for (const { name, bytes } of [...entries].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const letters = new TextEncoder().encode(name);
    const smaller = await deflate(bytes);
    const packed = smaller.length < bytes.length ? smaller : bytes;
    // What both headers say about the entry: version, flags, method, time, day, checksum, sizes, length of the name.
    const facts = new DataView(new ArrayBuffer(26));
    [20, UTF8, packed === bytes ? 0 : 8, 0, DAY].forEach((value, index) => { facts.setUint16(index * 2, value, true); });
    [crc32(bytes), packed.length, bytes.length].forEach((value, index) => { facts.setUint32(10 + index * 4, value, true); });
    facts.setUint16(22, letters.length, true);
    const local = new DataView(new ArrayBuffer(4));
    local.setUint32(0, LOCAL, true);
    const central = new DataView(new ArrayBuffer(6));
    central.setUint32(0, CENTRAL, true);
    central.setUint16(4, 20, true);
    const rest = new DataView(new ArrayBuffer(14));
    rest.setUint32(10, at, true);
    parts.push(local.buffer, facts.buffer, letters, packed);
    list.push(central.buffer, facts.buffer, rest.buffer, letters);
    at += LOCAL_SIZE + letters.length + packed.length;
    listed += CENTRAL_SIZE + letters.length;
  }
  const end = new DataView(new ArrayBuffer(END_SIZE));
  end.setUint32(0, END, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, listed, true);
  end.setUint32(16, at, true);
  return new Blob([...parts, ...list, end.buffer], { type: 'application/zip' });
}

interface Listed { readonly name: string; readonly method: number; readonly crc: number; readonly packed: number; readonly size: number; readonly from: number; readonly to: number }

const broken = (what: string): never => { throw new ArchiveError('damaged', what); };
const view = async (file: Blob, from: number, to: number): Promise<DataView<ArrayBuffer>> => new DataView(await file.slice(from, to).arrayBuffer());

/** An archive whose list has been checked. The entries are unpacked one by one. */
export class ZipReader {
  private constructor(private readonly file: Blob, private readonly entries: ReadonlyMap<string, Listed>) {}

  get names(): readonly string[] { return [...this.entries.keys()]; }

  static async open(file: Blob, limits: ZipLimits): Promise<ZipReader> {
    if (file.size > limits.packed) throw new ArchiveError('tooLarge', 'The archive is too large.');
    if (file.size < END_SIZE) broken('This is no ZIP archive.');
    const end = await view(file, file.size - END_SIZE, file.size);
    if (end.getUint32(0, true) !== END || end.getUint16(20, true) !== 0) broken('The archive does not end as a ZIP archive does.');
    const count = end.getUint16(10, true);
    const [length, start] = [end.getUint32(12, true), end.getUint32(16, true)];
    if (end.getUint32(4, true) !== 0 || end.getUint16(8, true) !== count) throw new ArchiveError('unsupported', 'The archive has several parts.');
    if (count > limits.entries) throw new ArchiveError('tooLarge', 'The archive has too many entries.');
    if (start + length !== file.size - END_SIZE) broken('The list of the archive is not where it should be.');
    if (length > count * (CENTRAL_SIZE + LONGEST_NAME + MOST_EXTRA)) broken('The list of the archive is too long.');
    const list = await view(file, start, start + length);
    const entries = new Map<string, Listed>();
    const folded = new Set<string>();
    let [at, unpacked] = [0, 0];
    for (let index = 0; index < count; index += 1) {
      const { entry, next } = readCentral(list, at);
      if (folded.has(entry.name.toLowerCase())) throw new ArchiveError('unsafe', `"${entry.name}" is in the archive twice.`);
      folded.add(entry.name.toLowerCase());
      unpacked += entry.size;
      if (entry.size > limits.file || unpacked > limits.unpacked) throw new ArchiveError('tooLarge', 'The archive is too large when it is unpacked.');
      entries.set(entry.name, entry);
      at = next;
    }
    if (at !== length) broken('The list of the archive has something after its end.');
    return new ZipReader(file, await locate(file, entries, start));
  }

  /** The bytes of an entry. They are counted while they come, whatever the headers say. */
  async read(name: string): Promise<Uint8Array<ArrayBuffer>> {
    const { method, crc, size, from, to } = this.entries.get(name) ?? broken(`"${name}" is missing.`);
    const packed = this.file.slice(from, to).stream();
    const reader = (method === 0 ? packed : packed.pipeThrough(new DecompressionStream('deflate-raw'))).getReader();
    const bytes = new Uint8Array(size);
    let count = 0;
    try {
      for (let piece = await reader.read(); !piece.done; piece = await reader.read()) {
        if (count + piece.value.length > size) throw new ArchiveError('tooLarge', `"${name}" is larger than it says.`);
        bytes.set(piece.value, count);
        count += piece.value.length;
      }
    } catch (error) {
      // Stops the unpacking. That it cannot end well is known already.
      reader.cancel().catch(() => undefined);
      if (error instanceof ArchiveError) throw error;
      broken(`"${name}" cannot be unpacked.`);
    }
    if (count !== size || crc32(bytes) !== crc) broken(`"${name}" is not what was packed.`);
    return bytes;
  }
}

function readCentral(list: DataView<ArrayBuffer>, at: number): { readonly entry: Listed; readonly next: number } {
  if (at + CENTRAL_SIZE > list.byteLength || list.getUint32(at, true) !== CENTRAL) return broken('The list of the archive is damaged.');
  const short = (offset: number): number => list.getUint16(at + offset, true);
  const long = (offset: number): number => list.getUint32(at + offset, true);
  const [flags, method, crc, packed, size, letters] = [short(8), short(10), long(16), long(20), long(24), short(28)];
  const next = at + CENTRAL_SIZE + letters + short(30) + short(32);
  if (next > list.byteLength) return broken('The list of the archive is damaged.');
  const name = nameAt(list, at + CENTRAL_SIZE, letters);
  if (flags & 0x2041) throw new ArchiveError('unsupported', `"${name}" is encrypted.`);
  if (flags & ~(UTF8 | EFFORT) || (method !== 0 && method !== 8) || short(34) !== 0) throw new ArchiveError('unsupported', `"${name}" is packed in a way that is not read here.`);
  // The upper half is the mode of a file under Unix.
  const kind = long(38) >>> 28;
  if (kind !== 0 && kind !== 8) throw new ArchiveError('unsafe', `"${name}" is no plain file.`);
  if (method === 0 && packed !== size) return broken(`"${name}" has two sizes.`);
  return { entry: { name, method, crc, packed, size, from: long(42), to: 0 }, next };
}

function nameAt(data: DataView<ArrayBuffer>, at: number, length: number): string {
  const name = length <= LONGEST_NAME ? String.fromCharCode(...new Uint8Array(data.buffer, data.byteOffset + at, length)) : '';
  if (!/^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u.test(name)) throw new ArchiveError('unsafe', 'The archive has an entry with a name that is not safe.');
  return name;
}

/** Each entry has to say the same at its own place, and together they have to fill the file without a gap. */
async function locate(file: Blob, entries: ReadonlyMap<string, Listed>, end: number): Promise<ReadonlyMap<string, Listed>> {
  const found = new Map<string, Listed>();
  let at = 0;
  for (const entry of [...entries.values()].sort((a, b) => a.from - b.from)) {
    const { name, method, crc, packed, size } = entry;
    if (entry.from !== at || at + LOCAL_SIZE + name.length > end) return broken('The entries of the archive overlap, or something lies between them.');
    const head = await view(file, at, at + LOCAL_SIZE + name.length);
    const same = head.byteLength === LOCAL_SIZE + name.length && head.getUint32(0, true) === LOCAL && (head.getUint16(6, true) & ~(UTF8 | EFFORT)) === 0
      && head.getUint16(8, true) === method && head.getUint32(14, true) === crc && head.getUint32(18, true) === packed
      && head.getUint32(22, true) === size && head.getUint16(26, true) === name.length && nameAt(head, LOCAL_SIZE, name.length) === name;
    if (!same) return broken(`"${name}" is described in two ways.`);
    const from = at + LOCAL_SIZE + name.length + head.getUint16(28, true);
    at = from + packed;
    if (at > end) return broken(`"${name}" ends after the archive.`);
    found.set(name, { ...entry, from, to: at });
  }
  return at === end ? found : broken('Something lies between the entries of the archive and its list.');
}
