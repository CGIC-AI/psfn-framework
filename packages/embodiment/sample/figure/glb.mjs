/** Writes binary glTF. Numbers are packed as small as the format allows without an extension. */
const WIDTHS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const TYPES = { 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5126: Float32Array };
const pad = (bytes, filler = 0) => Buffer.concat([bytes, Buffer.alloc((4 - bytes.length % 4) % 4, filler)]);

export class Pack {
  #parts = [];
  #length = 0;
  #views = [];
  #accessors = [];

  #view(bytes, extra = {}) {
    this.#views.push({ buffer: 0, byteOffset: this.#length, byteLength: bytes.length, ...extra });
    const padded = pad(bytes);
    this.#parts.push(padded);
    this.#length += padded.length;
    return this.#views.length - 1;
  }

  #accessor(values, componentType, type, extra = {}, target = undefined) {
    const array = TYPES[componentType].from(values);
    const view = this.#view(Buffer.from(array.buffer), target ? { target } : {});
    return this.#accessors.push({ bufferView: view, componentType, count: array.length / WIDTHS[type], type, ...extra }) - 1;
  }

  floats(values, type, bounded = false, target = undefined) {
    return this.#accessor(values, 5126, type, bounded ? bounds(Float32Array.from(values), WIDTHS[type]) : {}, target);
  }
  /** Shares from 0 to 1 in one byte each. */
  shares(values, type) { return this.#accessor(values.map(value => Math.round(value * 255)), 5121, type, { normalized: true }, 34962); }
  /** Numbers from -1 to 1 in two bytes each. */
  turns(values) { return this.#accessor(values.map(value => Math.round(value * 32767)), 5122, 'VEC4', { normalized: true }); }
  joints(values) { return this.#accessor(values, 5121, 'VEC4', {}, 34962); }
  indices(values) { return this.#accessor(values, 5123, 'SCALAR', {}, 34963); }
  picture(bytes) { return this.#view(bytes); }

  /** Movements of a shape. Only the points that move are kept. */
  moves(values) {
    const count = values.length / 3;
    const moving = Array.from({ length: count }, (_, at) => at).filter(at => [0, 1, 2].some(axis => Math.abs(values[at * 3 + axis]) > 1e-5));
    const extent = bounds(Float32Array.from(values), 3);
    const accessor = { componentType: 5126, count, type: 'VEC3', ...extent };
    if (moving.length > 0) {
      const places = Uint16Array.from(moving);
      const kept = Float32Array.from(moving.flatMap(at => [0, 1, 2].map(axis => values[at * 3 + axis])));
      accessor.sparse = {
        count: moving.length,
        indices: { bufferView: this.#view(Buffer.from(places.buffer)), componentType: 5123 }, values: { bufferView: this.#view(Buffer.from(kept.buffer)) },
      };
    }
    return this.#accessors.push(accessor) - 1;
  }

  file(document) {
    const text = pad(Buffer.from(JSON.stringify({
      asset: { version: '2.0', generator: 'PSFN sample figure' }, scene: 0, ...document,
      accessors: this.#accessors, bufferViews: this.#views, buffers: [{ byteLength: this.#length }],
    })), 0x20);
    const head = Buffer.alloc(20);
    head.writeUInt32LE(0x46546c67, 0);
    head.writeUInt32LE(2, 4);
    head.writeUInt32LE(28 + text.length + this.#length, 8);
    head.writeUInt32LE(text.length, 12);
    head.writeUInt32LE(0x4e4f534a, 16);
    const middle = Buffer.alloc(8);
    middle.writeUInt32LE(this.#length, 0);
    middle.writeUInt32LE(0x004e4942, 4);
    return Buffer.concat([head, text, middle, ...this.#parts]);
  }
}

function bounds(values, width) {
  const min = new Array(width).fill(Infinity);
  const max = new Array(width).fill(-Infinity);
  values.forEach((value, at) => { min[at % width] = Math.min(min[at % width], value); max[at % width] = Math.max(max[at % width], value); });
  return { min, max };
}
