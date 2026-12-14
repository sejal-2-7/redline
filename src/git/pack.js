// Reading git packfiles: the .idx lookup table (versions 1 and 2) and the
// .pack entries, including OFS_DELTA and REF_DELTA chains.
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

/** @typedef {import('./objects.js').ObjectType} ObjectType */
/** @typedef {import('./objects.js').RawObject} RawObject */

const TYPE_NAMES = /** @type {const} */ ([null, 'commit', 'tree', 'blob', 'tag', null, 'ofs_delta', 'ref_delta']);
const OBJ_OFS_DELTA = 6;
const OBJ_REF_DELTA = 7;

/** A parsed .idx file. */
export class PackIndex {
  /** @param {Buffer} buf */
  constructor(buf) {
    this.buf = buf;
    if (buf.length >= 8 && buf.readUInt32BE(0) === 0xff744f63) {
      this.version = buf.readUInt32BE(4);
      if (this.version !== 2) throw new Error(`unsupported pack index version ${this.version}`);
      this.fanoutAt = 8;
    } else {
      this.version = 1;
      this.fanoutAt = 0;
    }
    this.count = buf.readUInt32BE(this.fanoutAt + 255 * 4);
    if (this.version === 2) {
      this.oidsAt = this.fanoutAt + 1024;
      this.crcAt = this.oidsAt + 20 * this.count;
      this.offsetsAt = this.crcAt + 4 * this.count;
      this.largeAt = this.offsetsAt + 4 * this.count;
    } else {
      // Version 1 stores (4-byte offset, 20-byte oid) pairs.
      this.oidsAt = this.fanoutAt + 1024 + 4;
      this.crcAt = 0;
      this.offsetsAt = 0;
      this.largeAt = 0;
    }
  }

  /**
   * @param {number} i
   * @returns {Buffer}
   */
  oidAt(i) {
    const stride = this.version === 2 ? 20 : 24;
    const start = this.oidsAt + i * stride;
    return this.buf.subarray(start, start + 20);
  }

  /**
   * @param {number} i
   * @returns {number}
   */
  offsetAt(i) {
    if (this.version === 1) return this.buf.readUInt32BE(this.fanoutAt + 1024 + i * 24);
    const off = this.buf.readUInt32BE(this.offsetsAt + 4 * i);
    if (!(off & 0x80000000)) return off;
    const idx = off & 0x7fffffff;
    const hi = this.buf.readUInt32BE(this.largeAt + 8 * idx);
    const lo = this.buf.readUInt32BE(this.largeAt + 8 * idx + 4);
    return hi * 2 ** 32 + lo;
  }

  /**
   * Returns the pack offset of an object, or -1.
   * @param {Buffer} oid  20 raw bytes
   */
  find(oid) {
    const first = /** @type {number} */ (oid[0]);
    let lo = first === 0 ? 0 : this.buf.readUInt32BE(this.fanoutAt + (first - 1) * 4);
    let hi = this.buf.readUInt32BE(this.fanoutAt + first * 4);
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const cmp = Buffer.compare(this.oidAt(mid), oid);
      if (cmp === 0) return this.offsetAt(mid);
      if (cmp < 0) lo = mid + 1;
      else hi = mid;
    }
    return -1;
  }

  /** @returns {Generator<string>} every object id in the index, in sorted order */
  *oids() {
    for (let i = 0; i < this.count; i++) yield this.oidAt(i).toString('hex');
  }
}

/**
 * Applies a git delta to a base buffer.
 * @param {Buffer} base
 * @param {Buffer} delta
 * @returns {Buffer}
 */
export function applyDelta(base, delta) {
  let pos = 0;
  /** @returns {number} */
  const varint = () => {
    let result = 0;
    let shift = 1;
    let byte;
    do {
      byte = /** @type {number} */ (delta[pos++]);
      result += (byte & 0x7f) * shift;
      shift *= 128;
    } while (byte & 0x80);
    return result;
  };
  const baseSize = varint();
  if (baseSize !== base.length) throw new Error(`delta base size ${baseSize} does not match ${base.length}`);
  const resultSize = varint();
  const out = Buffer.allocUnsafe(resultSize);
  let outPos = 0;
  while (pos < delta.length) {
    const op = /** @type {number} */ (delta[pos++]);
    if (op & 0x80) {
      let offset = 0;
      let size = 0;
      if (op & 0x01) offset += /** @type {number} */ (delta[pos++]);
      if (op & 0x02) offset += /** @type {number} */ (delta[pos++]) * 0x100;
      if (op & 0x04) offset += /** @type {number} */ (delta[pos++]) * 0x10000;
      if (op & 0x08) offset += /** @type {number} */ (delta[pos++]) * 0x1000000;
      if (op & 0x10) size += /** @type {number} */ (delta[pos++]);
      if (op & 0x20) size += /** @type {number} */ (delta[pos++]) * 0x100;
      if (op & 0x40) size += /** @type {number} */ (delta[pos++]) * 0x10000;
      if (size === 0) size = 0x10000;
      if (offset + size > base.length || outPos + size > resultSize) throw new Error('delta copy out of range');
      base.copy(out, outPos, offset, offset + size);
      outPos += size;
    } else if (op !== 0) {
      if (pos + op > delta.length || outPos + op > resultSize) throw new Error('delta insert out of range');
      delta.copy(out, outPos, pos, pos + op);
      outPos += op;
      pos += op;
    } else {
      throw new Error('delta opcode 0 is reserved');
    }
  }
  if (outPos !== resultSize) throw new Error(`delta produced ${outPos} bytes, expected ${resultSize}`);
  return out;
}

/**
 * A small least-recently-used cache bounded by total bytes.
 * @template V
 */
class ByteLru {
  /** @param {number} maxBytes */
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.bytes = 0;
    /** @type {Map<number, {value: V, size: number}>} */
    this.map = new Map();
  }

  /** @param {number} key */
  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  /**
   * @param {number} key
   * @param {V} value
   * @param {number} size
   */
  set(key, value, size) {
    if (size > this.maxBytes / 4) return;
    const old = this.map.get(key);
    if (old) {
      this.bytes -= old.size;
      this.map.delete(key);
    }
    this.map.set(key, { value, size });
    this.bytes += size;
    for (const [k, v] of this.map) {
      if (this.bytes <= this.maxBytes) break;
      this.map.delete(k);
      this.bytes -= v.size;
    }
  }
}

/** One .pack file together with its index. */
export class Pack {
  /**
   * @param {string} packPath
   * @param {string} idxPath
   */
  constructor(packPath, idxPath) {
    this.packPath = packPath;
    this.index = new PackIndex(readFileSync(idxPath));
    /** @type {Buffer | null} */
    this._data = null;
    /** @type {ByteLru<RawObject>} */
    this.cache = new ByteLru(32 * 1024 * 1024);
  }

  /** The pack bytes, loaded on first use. */
  get data() {
    if (!this._data) {
      const data = readFileSync(this.packPath);
      if (data.toString('latin1', 0, 4) !== 'PACK') throw new Error(`${this.packPath} is not a packfile`);
      const version = data.readUInt32BE(4);
      if (version !== 2 && version !== 3) throw new Error(`unsupported pack version ${version}`);
      this._data = data;
    }
    return this._data;
  }

  /**
   * Reads the object stored at a pack offset, resolving delta chains.
   * @param {number} offset
   * @param {(oid: string) => RawObject} readExternal  used for REF_DELTA bases outside this pack
   * @returns {RawObject}
   */
  readAt(offset, readExternal) {
    const cached = this.cache.get(offset);
    if (cached) return cached;

    // Walk down the delta chain iteratively, then apply deltas on the way back.
    /** @type {Array<{offset: number, delta: Buffer}>} */
    const chain = [];
    /** @type {RawObject | null} */
    let base = null;
    let at = offset;
    for (;;) {
      const hit = at === offset && chain.length === 0 ? undefined : this.cache.get(at);
      if (hit) {
        base = hit;
        break;
      }
      const entry = this.readEntryHeader(at);
      if (entry.kind === OBJ_OFS_DELTA) {
        chain.push({ offset: at, delta: this.inflate(entry.dataAt, entry.size) });
        at = /** @type {number} */ (entry.baseOffset);
      } else if (entry.kind === OBJ_REF_DELTA) {
        const delta = this.inflate(entry.dataAt, entry.size);
        chain.push({ offset: at, delta });
        const baseOid = /** @type {Buffer} */ (entry.baseOid);
        const inPack = this.index.find(baseOid);
        if (inPack >= 0) {
          at = inPack;
        } else {
          base = readExternal(baseOid.toString('hex'));
          break;
        }
      } else {
        const type = /** @type {ObjectType} */ (TYPE_NAMES[entry.kind]);
        base = { type, data: this.inflate(entry.dataAt, entry.size) };
        this.cache.set(at, base, base.data.length);
        break;
      }
      if (chain.length > 10000) throw new Error('delta chain too long');
    }
    let obj = /** @type {RawObject} */ (base);
    for (let i = chain.length - 1; i >= 0; i--) {
      const link = /** @type {{offset: number, delta: Buffer}} */ (chain[i]);
      obj = { type: obj.type, data: applyDelta(obj.data, link.delta) };
      this.cache.set(link.offset, obj, obj.data.length);
    }
    return obj;
  }

  /**
   * @param {number} offset
   * @returns {{kind: number, size: number, dataAt: number, baseOffset?: number, baseOid?: Buffer}}
   */
  readEntryHeader(offset) {
    const data = this.data;
    let pos = offset;
    let c = /** @type {number} */ (data[pos++]);
    const kind = (c >> 4) & 7;
    let size = c & 15;
    let shift = 16;
    while (c & 0x80) {
      c = /** @type {number} */ (data[pos++]);
      size += (c & 0x7f) * shift;
      shift *= 128;
    }
    if (kind === OBJ_OFS_DELTA) {
      c = /** @type {number} */ (data[pos++]);
      let rel = c & 0x7f;
      while (c & 0x80) {
        c = /** @type {number} */ (data[pos++]);
        rel = (rel + 1) * 128 + (c & 0x7f);
      }
      if (rel <= 0 || rel > offset) throw new Error('bad OFS_DELTA offset');
      return { kind, size, dataAt: pos, baseOffset: offset - rel };
    }
    if (kind === OBJ_REF_DELTA) {
      return { kind, size, dataAt: pos + 20, baseOid: data.subarray(pos, pos + 20) };
    }
    if (!TYPE_NAMES[kind] || kind > 4) throw new Error(`unknown pack object type ${kind} at ${offset}`);
    return { kind, size, dataAt: pos };
  }

  /**
   * @param {number} at
   * @param {number} size  expected inflated size
   */
  inflate(at, size) {
    const out = inflateSync(this.data.subarray(at), { maxOutputLength: Math.max(size, 1) });
    if (out.length !== size) throw new Error(`pack entry inflated to ${out.length} bytes, expected ${size}`);
    return out;
  }
}
