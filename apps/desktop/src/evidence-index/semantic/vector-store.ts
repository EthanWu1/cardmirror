/**
 * Meaning-search vector store: one int8 vector per distinct CARD TEXT,
 * keyed by a hash of that text — so a card that did not change keeps its
 * vector across edits, saves, re-parses, segment merges and duplicates of
 * the same card in other files.
 *
 * On disk (<dataDir>/evidence-index/semantic/<model>/vectors.bin): a
 * 16-byte header, then fixed-size records appended as vectors are made:
 *   key (12 bytes) · scale (f32 LE) · int8[dim]
 * A torn tail record (a crash mid-append) is cut off on open; a later
 * record for the same key wins. `compact` rewrites the file atomically
 * with only the vectors still in use.
 *
 * In memory the vectors sit in SharedArrayBuffers (VectorArena) that the
 * search worker reads directly.
 */

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { writeAtomic } from '../segment.js';
import { quantizeInto, type VectorArena } from './vector-search.js';

const MAGIC = Buffer.from('CMVEC001', 'latin1');
const HEADER = 16;
const KEY_BYTES = 12;

/** Content key of a card text (96 bits of sha1, base64). */
export function cardKey(text: string): string {
  return createHash('sha1').update(text).digest().subarray(0, KEY_BYTES).toString('base64');
}

export class VectorStore {
  readonly file: string;
  readonly recordBytes: number;
  arena: VectorArena;
  private capacity = 0;
  private keys: string[] = [];
  private readonly slotOf = new Map<string, number>();
  private pending: Buffer[] = [];
  private writing: Promise<void> = Promise.resolve();
  /** Bytes of the file known to be whole records (a failed append is cut
   *  back to this, so later appends stay aligned). */
  private goodBytes = HEADER;
  /** The arena's buffers were replaced (growth / compaction). */
  onArena: ((arena: VectorArena) => void) | null = null;

  private constructor(
    dir: string,
    readonly dim: number,
  ) {
    this.file = path.join(dir, 'vectors.bin');
    this.recordBytes = KEY_BYTES + 4 + dim;
    this.arena = { dim, used: 0, vecs: new Int8Array(0), scales: new Float32Array(0), live: new Uint8Array(0) };
    this.grow(1024);
  }

  static async open(dir: string, dim: number): Promise<VectorStore> {
    await fsp.mkdir(dir, { recursive: true });
    const store = new VectorStore(dir, dim);
    await store.load();
    return store;
  }

  get size(): number {
    return this.arena.used;
  }

  get(key: string): number {
    return this.slotOf.get(key) ?? -1;
  }

  keyOf(slot: number): string {
    return this.keys[slot]!;
  }

  private grow(min: number): void {
    if (min <= this.capacity) return;
    const cap = Math.max(min, Math.ceil(this.capacity * 1.5), 1024);
    const dim = this.dim;
    const vecs = new Int8Array(new SharedArrayBuffer(cap * dim));
    const scales = new Float32Array(new SharedArrayBuffer(cap * 4));
    const live = new Uint8Array(new SharedArrayBuffer(cap));
    const used = this.arena.used;
    vecs.set(this.arena.vecs.subarray(0, used * dim));
    scales.set(this.arena.scales.subarray(0, used));
    live.set(this.arena.live.subarray(0, used));
    this.arena = { dim, used, vecs, scales, live };
    this.capacity = cap;
    this.onArena?.(this.arena);
  }

  private async load(): Promise<void> {
    let buf: Buffer;
    try {
      buf = await fsp.readFile(this.file);
    } catch {
      await this.writeFresh([]);
      return;
    }
    const ok =
      buf.length >= HEADER &&
      buf.subarray(0, 8).equals(MAGIC) &&
      buf.readUInt32LE(8) === this.dim &&
      buf.readUInt32LE(12) === this.recordBytes;
    if (!ok) {
      await this.writeFresh([]);
      return;
    }
    const n = Math.floor((buf.length - HEADER) / this.recordBytes);
    if (HEADER + n * this.recordBytes !== buf.length) {
      await fsp.truncate(this.file, HEADER + n * this.recordBytes).catch(() => {});
    }
    this.goodBytes = HEADER + n * this.recordBytes;
    this.grow(n + 1);
    for (let i = 0; i < n; i++) {
      const off = HEADER + i * this.recordBytes;
      const key = buf.subarray(off, off + KEY_BYTES).toString('base64');
      const scale = buf.readFloatLE(off + KEY_BYTES);
      const vec = new Int8Array(buf.buffer, buf.byteOffset + off + KEY_BYTES + 4, this.dim);
      const existing = this.slotOf.get(key);
      const slot = existing ?? this.arena.used++;
      this.arena.vecs.set(vec, slot * this.dim);
      this.arena.scales[slot] = scale;
      if (existing === undefined) {
        this.keys[slot] = key;
        this.slotOf.set(key, slot);
      }
    }
  }

  private record(slot: number): Buffer {
    const rec = Buffer.alloc(this.recordBytes);
    Buffer.from(this.keys[slot]!, 'base64').copy(rec, 0, 0, KEY_BYTES);
    rec.writeFloatLE(this.arena.scales[slot]!, KEY_BYTES);
    const v = this.arena.vecs.subarray(slot * this.dim, (slot + 1) * this.dim);
    Buffer.from(v.buffer, v.byteOffset, v.byteLength).copy(rec, KEY_BYTES + 4);
    return rec;
  }

  private header(): Buffer {
    const h = Buffer.alloc(HEADER);
    MAGIC.copy(h, 0);
    h.writeUInt32LE(this.dim, 8);
    h.writeUInt32LE(this.recordBytes, 12);
    return h;
  }

  private async writeFresh(records: Buffer[]): Promise<void> {
    const data = Buffer.concat([this.header(), ...records]);
    await writeAtomic(this.file, data);
    this.goodBytes = data.length;
  }

  /** Store the vector for `key` (normalized float); returns its slot. The
   *  record reaches disk on the next `flush`. */
  add(key: string, vec: Float32Array): number {
    let slot = this.slotOf.get(key);
    if (slot === undefined) {
      this.grow(this.arena.used + 1);
      slot = this.arena.used++;
      this.keys[slot] = key;
      this.slotOf.set(key, slot);
    }
    this.arena.scales[slot] = quantizeInto(vec, this.arena.vecs, slot * this.dim);
    this.pending.push(this.record(slot));
    return slot;
  }

  /** Append the records added since the last flush. */
  flush(): Promise<void> {
    if (!this.pending.length) return this.writing;
    const chunk = Buffer.concat(this.pending);
    this.pending = [];
    // A failed append (disk full) is cut back to the last whole record; its
    // vectors stay in memory and are simply re-made after a restart.
    this.writing = this.writing
      .then(async () => {
        await fsp.appendFile(this.file, chunk);
        this.goodBytes += chunk.length;
      })
      .catch(() => fsp.truncate(this.file, this.goodBytes).catch(() => {}));
    return this.writing;
  }

  /** Keep only the slots `keep` accepts: rewrite the file atomically and
   *  renumber. Returns old slot -> new slot (-1 = dropped). */
  async compact(keep: (slot: number) => boolean): Promise<Int32Array> {
    await this.flush();
    await this.writing;
    const map = new Int32Array(this.arena.used).fill(-1);
    const old = this.arena;
    const oldKeys = this.keys;
    const kept: number[] = [];
    for (let s = 0; s < old.used; s++) if (keep(s)) kept.push(s);
    const dim = this.dim;
    const cap = Math.max(1024, Math.ceil(kept.length * 1.5));
    const vecs = new Int8Array(new SharedArrayBuffer(cap * dim));
    const scales = new Float32Array(new SharedArrayBuffer(cap * 4));
    const live = new Uint8Array(new SharedArrayBuffer(cap));
    this.keys = [];
    this.slotOf.clear();
    kept.forEach((s, i) => {
      map[s] = i;
      vecs.set(old.vecs.subarray(s * dim, (s + 1) * dim), i * dim);
      scales[i] = old.scales[s]!;
      live[i] = old.live[s]!;
      this.keys[i] = oldKeys[s]!;
      this.slotOf.set(oldKeys[s]!, i);
    });
    this.arena = { dim, used: kept.length, vecs, scales, live };
    this.capacity = cap;
    // On the write chain, so an append made meanwhile lands after it.
    const records = kept.map((_s, i) => this.record(i));
    const rewrite = this.writing.then(() => this.writeFresh(records));
    this.writing = rewrite.catch(() => {});
    this.onArena?.(this.arena);
    await rewrite;
    return map;
  }
}
