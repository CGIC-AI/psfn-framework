import { asObject } from '../json.js';
import { AvatarModelError, inspectModel } from '../model-file.js';
import { checkSkeleton, type Rows } from './skeleton.js';

/** What a model from elsewhere may need, after section 7.4 of the specification. */
const MODEL_LIMITS = { nodes: 4096, joints: 256, side: 4096, resident: 256 * 1024 * 1024 } as const;
/** A picture on the graphics card with its smaller copies, in bytes for each of its points. */
const TEXEL = 4 * 4 / 3;
const WIDTHS: Readonly<Record<string, number>> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const SIZES: Readonly<Record<number, number>> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

type Json = Readonly<Record<string, unknown>>;
const fail = (what: string): never => { throw new AvatarModelError(what); };
const whole = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : fail('The model has a number that makes no sense.'));
const all = (from: Json | null, key: string): readonly Json[] => (Array.isArray(from?.[key]) ? (from[key] as unknown[]).map(one => asObject(one) ?? {}) : []);

/** Checks a model before anything of it is unpacked or drawn: its sizes, and that no number in it leads out of the file. */
export function checkModel(data: ArrayBuffer): void {
  inspectModel(data);
  const file = new DataView(data);
  const length = file.getUint32(12, true);
  const document = asObject(JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, length))));
  const body = 28 + length < data.byteLength ? new Uint8Array(data, 28 + length) : new Uint8Array();
  let resident = 0;
  const needs = (bytes: number): void => {
    resident += bytes;
    if (!(resident <= MODEL_LIMITS.resident)) fail('The model needs too much memory.');
  };

  if (all(document, 'nodes').length > MODEL_LIMITS.nodes) fail(`The model has more than ${MODEL_LIMITS.nodes} nodes.`);
  const joints = new Set(all(document, 'skins').flatMap(({ joints: names }) => (Array.isArray(names) ? names as unknown[] : [])));
  if (joints.size > MODEL_LIMITS.joints) fail(`The model has more than ${MODEL_LIMITS.joints} joints.`);

  const buffers = all(document, 'buffers').map(({ uri, byteLength }, index) => {
    // `inspectModel` has seen to it that an address is the data itself.
    const bytes = typeof uri === 'string' ? decode(uri) : index === 0 ? body : new Uint8Array();
    return whole(byteLength) <= bytes.length ? bytes : fail('The model ends before its data does.');
  });
  const cut = (buffer: unknown, offset: unknown, size: number): Uint8Array<ArrayBuffer> => {
    const bytes = buffers[whole(buffer)] ?? fail('The model refers to data that it does not have.');
    const from = whole(offset ?? 0);
    return from + size <= bytes.length ? bytes.subarray(from, from + size) : fail('The model ends before its data does.');
  };
  /** `bytes` is null where the data is compressed; `size` is what it has then been unpacked to. */
  const views = all(document, 'bufferViews').map((one) => {
    const bytes = asObject(asObject(one.extensions)?.EXT_meshopt_compression);
    const size = bytes ? whole(bytes.count) * whole(bytes.byteStride) : whole(one.byteLength);
    needs(size);
    if (bytes) cut(bytes.buffer, bytes.byteOffset, whole(bytes.byteLength));
    return { size, stride: one.byteStride, bytes: bytes ? null : cut(one.buffer, one.byteOffset, size) };
  });
  const viewAt = (index: unknown): typeof views[number] => views[whole(index)] ?? fail('The model refers to data that it does not have.');

  const accessors = all(document, 'accessors').map(({ bufferView, byteOffset, componentType, type, count: given, sparse, normalized }) => {
    const unit = SIZES[componentType as number] ?? fail('The model has numbers of an unknown kind.');
    const size = unit * (WIDTHS[String(type)] ?? fail('The model has numbers of an unknown kind.'));
    const count = whole(given);
    const fits = (view: typeof views[number], from: number, step: number, width: number, many: number): void => {
      if (many > 0 && from + step * (many - 1) + width > view.size) fail('The model ends before its data does.');
    };
    const offset = whole(byteOffset ?? 0);
    const view = bufferView === undefined ? null : viewAt(bufferView);
    if (view) fits(view, offset, whole(view.stride ?? size), size, count);
    else needs(size * count);
    const few = asObject(sparse);
    if (few) {
      const [places, values] = [asObject(few.indices), asObject(few.values)];
      const many = whole(few.count);
      const place = SIZES[places?.componentType as number] ?? fail('The model has numbers of an unknown kind.');
      if (many > count) fail('The model refers to points that it does not have.');
      needs(size * count);
      fits(viewAt(places?.bufferView), whole(places?.byteOffset ?? 0), place, place, many);
      fits(viewAt(values?.bufferView), whole(values?.byteOffset ?? 0), size, size, many);
    }
    return { count, unit, offset, bytes: few ? null : view?.bytes ?? null, kind: componentType as number, width: WIDTHS[String(type)]!, stride: whole(view?.stride ?? size), share: normalized === true };
  });
  const checked = new Map<number, number>();
  for (const { attributes, indices } of all(document, 'meshes').flatMap(mesh => all(mesh, 'primitives'))) {
    if (indices === undefined) continue;
    const points = accessors[whole(asObject(attributes)?.POSITION)]?.count ?? 0;
    const order = accessors[whole(indices)] ?? fail('The model refers to data that it does not have.');
    const last = checked.get(whole(indices)) ?? highest(order);
    checked.set(whole(indices), last);
    if (last >= points) fail('The model refers to points that it does not have.');
  }
  for (const { bufferView, uri } of all(document, 'images')) {
    const bytes = typeof uri === 'string' ? decode(uri) : viewAt(bufferView).bytes ?? fail('The model has a picture that cannot be read.');
    const [width, height] = sizeOfPicture(bytes) ?? fail('The model has a picture that cannot be read.');
    if (Math.max(width, height) > MODEL_LIMITS.side) fail(`The model has a picture with more than ${MODEL_LIMITS.side} points on a side.`);
    needs(width * height * TEXEL);
  }
  checkSkeleton(document ?? {}, index => rowsOf(accessors[whole(index)] ?? fail('The model refers to data that it does not have.')));
}

/** What normalized numbers of each kind are a share of. */
const WHOLES: Readonly<Record<number, number>> = { 5121: 255, 5123: 65_535 };
/** The numbers themselves; null for some that are compressed or of a kind that no skin has. */
function rowsOf({ count, unit, offset, bytes, kind, width, stride, share }: {
  readonly count: number; readonly unit: number; readonly offset: number; readonly bytes: Uint8Array<ArrayBuffer> | null; readonly kind: number; readonly width: number; readonly stride: number; readonly share: boolean;
}): Rows | null {
  const get = ({ 5121: 'getUint8', 5123: 'getUint16', 5126: 'getFloat32' } as const)[kind as 5126];
  if (!bytes || !get) return null;
  const file = new DataView(bytes.buffer, bytes.byteOffset + offset);
  const whole = share ? WHOLES[kind] ?? 1 : 1;
  return { count, width, at: (row, column) => file[get](row * stride + column * unit, true) / whole };
}

/** The largest number in a list of points; -1 for one that is empty or compressed. */
function highest({ count, unit, offset, bytes }: { readonly count: number; readonly unit: number; readonly offset: number; readonly bytes: Uint8Array<ArrayBuffer> | null }): number {
  if (!bytes) return -1;
  const numbers = new DataView(bytes.buffer, bytes.byteOffset + offset);
  let most = -1;
  for (let index = 0; index < count; index += 1) {
    const at = index * unit;
    most = Math.max(most, unit === 1 ? numbers.getUint8(at) : unit === 2 ? numbers.getUint16(at, true) : numbers.getUint32(at, true));
  }
  return most;
}

const decode = (uri: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(uri.slice(uri.indexOf(',') + 1)), letter => letter.charCodeAt(0));

/** Width and height as the file says, for the kinds of picture that a model may have. */
export function sizeOfPicture(bytes: Uint8Array<ArrayBuffer>): readonly [number, number] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (at: number, length: number): string => String.fromCharCode(...bytes.subarray(at, at + length));
  try {
    if (view.getUint32(0) === 0x89504e47) return [view.getUint32(16), view.getUint32(20)];
    if (view.getUint16(0) === 0xffd8) return sizeOfJpeg(view);
    if (text(0, 4) === 'RIFF' && text(8, 4) === 'WEBP') {
      const kind = text(12, 4);
      if (kind === 'VP8 ') return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
      if (kind === 'VP8L') { const bits = view.getUint32(21, true); return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]; }
      if (kind === 'VP8X') return [(view.getUint32(24, true) & 0xffffff) + 1, (view.getUint32(26, true) >>> 8) + 1];
    }
    // An AVIF may hold several pictures; the largest counts.
    if (text(4, 4) === 'ftyp') {
      let size: readonly [number, number] | null = null;
      for (let at = 8; at + 16 <= Math.min(bytes.length, 65_536); at += 1) {
        if (view.getUint32(at) !== 0x69737065) continue;
        size = [Math.max(size?.[0] ?? 0, view.getUint32(at + 8)), Math.max(size?.[1] ?? 0, view.getUint32(at + 12))];
      }
      return size;
    }
  } catch { /* The file is too short for what it claims to be. */ }
  return null;
}

function sizeOfJpeg(view: DataView): readonly [number, number] | null {
  for (let at = 2; view.getUint8(at) === 0xff;) {
    const kind = view.getUint8(at + 1);
    if (kind === 0xff) { at += 1; continue; }
    // A frame header, of whatever method: all from C0 to CF but the tables C4, C8 and CC.
    if (kind >= 0xc0 && kind <= 0xcf && kind % 4 !== 0 || kind === 0xc0) return [view.getUint16(at + 7), view.getUint16(at + 5)];
    at += 2 + view.getUint16(at + 2);
  }
  return null;
}
