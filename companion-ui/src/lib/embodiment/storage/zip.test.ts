// @vitest-environment node
import { crc32 as officialCrc, deflateRawSync } from 'node:zlib';
import { unzipSync, zipSync } from 'three/addons/libs/fflate.module.js';
import { expect, it, vi } from 'vitest';
import { ArchiveError, crc32, writeZip, ZipReader, type ArchiveReason } from './zip.js';

const LIMITS = { entries: 8, packed: 1_000_000, unpacked: 300_000, file: 200_000 };
const bytes = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);
const noise = Uint8Array.from({ length: 50_000 }, (_, at) => (Math.imul(at, 2654435761) >>> 13) & 0xff);
const SAMPLE = [{ name: 'index.json', bytes: bytes('{}'.repeat(5000)) }, { name: 'blobs/a', bytes: noise }, { name: 'blobs/b', bytes: new Uint8Array() }];

interface Crafted { name: string; data: Uint8Array; flags?: number; method?: number; crc?: number; packed?: number; size?: number; mode?: number; localName?: string; localSize?: number; offset?: number; extra?: number }
/** An archive by hand, in which every header can say something else than is true. */
function craft(entries: readonly Crafted[], { before = 0, between = 0, count = entries.length, comment = 0 } = {}): Blob {
  const parts: Buffer[] = [Buffer.alloc(before)];
  const list: Buffer[] = [];
  let at = before;
  for (const { name, data, flags = 0, method = 8, crc = officialCrc(data), mode = 0, localName = name, offset, extra = 0, ...sizes } of entries) {
    const body = method === 8 ? deflateRawSync(data) : Buffer.from(data);
    const { packed = body.length, size = data.length } = sizes;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed, 18); local.writeUInt32LE(sizes.localSize ?? size, 22); local.writeUInt16LE(localName.length, 26); local.writeUInt16LE(extra, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(flags, 8); central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed, 20); central.writeUInt32LE(size, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(mode * 0x10000, 38); central.writeUInt32LE(offset ?? at, 42);
    parts.push(local, Buffer.from(localName, 'latin1'), Buffer.alloc(extra), body, Buffer.alloc(between));
    list.push(central, Buffer.from(name, 'latin1'));
    at += 30 + localName.length + extra + body.length + between;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
  end.writeUInt32LE(Buffer.concat(list).length, 12); end.writeUInt32LE(at, 16); end.writeUInt16LE(comment, 20);
  return new Blob([Buffer.concat([...parts, ...list, end, Buffer.alloc(comment)])]);
}
const readAll = async (file: Blob, limits = LIMITS): Promise<Record<string, Uint8Array>> => {
  const zip = await ZipReader.open(file, limits);
  return Object.fromEntries(await Promise.all(zip.names.map(async name => [name, await zip.read(name)] as const)));
};
const reasonOf = (file: Blob, limits = LIMITS): Promise<ArchiveReason | 'taken'> =>
  readAll(file, limits).then(() => 'taken' as const, (error: unknown) => { if (error instanceof ArchiveError) return error.reason; throw error; });

it('packs so that other programs can read it, and the same way every time', async () => {
  const file = await writeZip(SAMPLE);
  const packed = new Uint8Array(await file.arrayBuffer());
  expect(unzipSync(packed)).toEqual(Object.fromEntries(SAMPLE.map(({ name, bytes: one }) => [name, one])));
  expect(new Uint8Array(await (await writeZip([...SAMPLE].reverse())).arrayBuffer())).toEqual(packed);
  expect(file.size).toBeLessThan(52_000);
  expect(crc32(noise)).toBe(officialCrc(noise));
});

it('reads its own archives, those of another program and those made by hand', async () => {
  const wanted = Object.fromEntries(SAMPLE.map(({ name, bytes: one }) => [name, one]));
  expect(await readAll(await writeZip(SAMPLE))).toEqual(wanted);
  for (const level of [0, 9] as const) expect(await readAll(new Blob([new Uint8Array(zipSync(wanted, { level }))]))).toEqual(wanted);
  expect(await readAll(craft([{ name: 'a', data: noise, extra: 12, mode: 0o100644 }, { name: 'b', data: bytes('b'), method: 0 }]))).toEqual({ a: noise, b: bytes('b') });
  expect(await readAll(craft([]))).toEqual({});
});

const A = { name: 'a', data: noise };
it.each<[string, Blob, ArchiveReason]>([
  ['a path that leads out', craft([{ ...A, name: '../a' }]), 'unsafe'],
  ['a path that leads out further in', craft([{ ...A, name: 'blobs/../../a' }]), 'unsafe'],
  ['an absolute path', craft([{ ...A, name: '/etc/a' }]), 'unsafe'],
  ['a path of another system', craft([{ ...A, name: 'C:\\a' }]), 'unsafe'],
  ['a folder', craft([{ ...A, name: 'blobs/', data: bytes('') }]), 'unsafe'],
  ['a name that hides its end', craft([{ ...A, name: 'a\0.json' }]), 'unsafe'],
  ['the same name twice', craft([A, A]), 'unsafe'],
  ['names that differ only in capitals', craft([A, { ...A, name: 'A' }]), 'unsafe'],
  ['a link', craft([{ ...A, mode: 0o120777 }]), 'unsafe'],
  ['an encrypted entry', craft([{ ...A, flags: 1 }]), 'unsupported'],
  ['an encrypted list', craft([{ ...A, flags: 0x2000 }]), 'unsupported'],
  ['sizes that come afterwards', craft([{ ...A, flags: 8 }]), 'unsupported'],
  ['another method', craft([{ ...A, method: 12 }]), 'unsupported'],
  ['another name in front of the entry', craft([{ ...A, localName: 'b' }]), 'damaged'],
  ['another size in front of the entry', craft([{ ...A, localSize: 1 }]), 'damaged'],
  ['more than it says', craft([{ ...A, size: 49_999 }]), 'tooLarge'],
  ['more than it says, stored', craft([{ ...A, method: 0, size: 49_999 }]), 'damaged'],
  ['less than it says', craft([{ ...A, size: 50_001 }]), 'damaged'],
  ['a wrong checksum', craft([{ ...A, crc: 1 }]), 'damaged'],
  ['an entry that ends in the next one', craft([{ ...A, packed: 60_000 }, { ...A, name: 'b' }]), 'damaged'],
  ['two entries in one place', craft([A, { ...A, name: 'b', offset: 0 }]), 'damaged'],
  ['something in front', craft([A], { before: 10 }), 'damaged'],
  ['something in between', craft([A, { ...A, name: 'b' }], { between: 4 }), 'damaged'],
  ['something at the end', craft([A], { comment: 5 }), 'damaged'],
  ['fewer entries than there are', craft([A, { ...A, name: 'b' }], { count: 1 }), 'damaged'],
  ['more entries than there are', craft([A], { count: 2 }), 'damaged'],
  ['too many entries', craft(Array.from({ length: 9 }, (_, at) => ({ name: `e${at}`, data: bytes('x') }))), 'tooLarge'],
  ['an entry that is too large', craft([{ ...A, data: new Uint8Array(200_001) }]), 'tooLarge'],
  ['too much together', craft(['a', 'b', 'c'].map(name => ({ name, data: new Uint8Array(150_000) }))), 'tooLarge'],
  ['something that is no archive', new Blob(['<!doctype html><p>Sign in to go on</p>']), 'damaged'],
  ['nothing', new Blob([]), 'damaged'],
])('refuses %s', async (_, file, reason) => { expect(await reasonOf(file)).toBe(reason); });

it('stops a bomb that says it is small', async () => {
  // 200 MB of zeros that pretend to be 1000 bytes.
  const file = craft([{ ...A, data: new Uint8Array(200_000_000), size: 1000 }]);
  expect(file.size).toBeLessThan(LIMITS.packed);
  let unpacked = 0;
  const Real = DecompressionStream;
  vi.stubGlobal('DecompressionStream', function (format: CompressionFormat) {
    const { readable, writable } = new Real(format);
    return { writable, readable: readable.pipeThrough(new TransformStream<Uint8Array>({ transform(piece, next) { unpacked += piece.length; next.enqueue(piece); } })) };
  });
  try { expect(await reasonOf(file)).toBe('tooLarge'); } finally { vi.unstubAllGlobals(); }
  await new Promise(resolve => { setTimeout(resolve, 50); });
  expect(unpacked).toBeGreaterThan(0);
  expect(unpacked).toBeLessThan(2_000_000);
});

it('refuses or reads rightly whatever byte is changed, and never runs on', async () => {
  const good = new Uint8Array(await (await writeZip([{ name: 'index.json', bytes: bytes('{"a":1}'.repeat(20)) }, { name: 'b', bytes: bytes('b') }])).arrayBuffer());
  const wanted = await readAll(new Blob([good]));
  for (let at = 0; at < good.length; at += 1) {
    const bad = good.slice();
    bad[at] = bad[at]! ^ 0x55;
    const seen = await readAll(new Blob([bad])).catch((error: unknown) => error);
    // Some bytes mean nothing to us, such as the time of day.
    if (!(seen instanceof ArchiveError)) expect(seen, `byte ${at}`).toEqual(wanted);
  }
  for (let length = 0; length < good.length; length += 7) expect(await reasonOf(new Blob([good.slice(0, length)]))).toBe('damaged');
});
