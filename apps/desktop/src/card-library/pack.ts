/**
 * Card library pack (.cmpack): the whole library in one file, so a friend
 * can have every card without the source zips.
 *
 * A pack is an ordinary zip (read with zip-reader.ts and all its guards):
 *
 *   meta/000000.json   one chunk's cards for search: tag, cite, short cite,
 *   body/000000.json   preview, dedupe hash, sizes, season, source label;
 *   meta/000001.json   and the same cards' full ProseMirror JSON (tag, cite
 *   body/000001.json   and body with every mark), in the same order
 *   ...
 *   teams.bin          u16 per card: how many teams cut it
 *   manifest.json      { format, version, cards, chunks, chunkCards,
 *                        created, sha256 }
 *
 * Every card is a distinct body (the dedupe-best variant), PACK_CHUNK_CARDS
 * to a chunk; card k of the pack is card k % chunkCards of chunk
 * floor(k / chunkCards). `sha256` covers the stored (compressed) bytes of
 * every entry but the manifest, in the order above, so a pack is checked
 * before anything is read from it. Heading ids are stored empty and minted
 * fresh each time a card is read, so inserting a card twice never repeats
 * an id.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as zlib from 'node:zlib';
import { DEFAULT_ZIP_LIMITS, ZIP_METHOD_ZSTD, ZipError, ZipFile, type ZipEntry, type ZipLimits } from './zip-reader.js';
import type { ExtractedCard } from './extract.js';
import type { CardLibraryCiteFields } from '../../../../src/editor/card-library-protocol.js';
import { SIG_K } from './near-dup.js';
import { cleanTag } from './tag-clean.js';
import { normalizeLibraryCite } from './cite-normalize.js';

export const PACK_FORMAT = 'cardmirror-card-pack';
/** 3 stores the chunks with Zstandard (zip method 93), about a sixth
 *  smaller than deflate; older builds refuse a version 3 pack.
 *  2 adds each card's quality score, cite fields, cleaned tag and cite,
 *  highlight count and near-copy key and signature (all optional in the
 *  meta; a version 1 pack still reads, its cards scored on import from
 *  their stored bodies). */
export const PACK_VERSION = 3;
/** The last version whose entries are all deflate (what a pack written
 *  with `codec: 'deflate'` says). Version 3 compresses with Zstandard. */
export const PACK_DEFLATE_VERSION = 2;
export const PACK_MIN_VERSION = 1;
export const PACK_CHUNK_CARDS = 256;
export const PACK_EXT = '.cmpack';

/** Cards in one pack, at most (a few times today's whole library). */
export const PACK_MAX_CARDS = 20_000_000;
const MAX_CHUNK_CARDS = 4096;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_META_CHUNK_BYTES = 32 * 1024 * 1024;
const MAX_BODY_CHUNK_BYTES = 64 * 1024 * 1024;

const ENTRY_NAME = /^(?:manifest\.json|teams\.bin|(?:meta|body)\/\d{6}\.json)$/;

export const metaName = (i: number): string => `meta/${String(i).padStart(6, '0')}.json`;
export const bodyName = (i: number): string => `body/${String(i).padStart(6, '0')}.json`;

/** Zip limits for packs: only pack entry names; everything else from the
 *  source-zip limits (entry and total caps, ratio, overlap, CRC). */
export const PACK_ZIP_LIMITS: ZipLimits = {
  ...DEFAULT_ZIP_LIMITS,
  maxEntries: 2 * Math.ceil(PACK_MAX_CARDS / PACK_CHUNK_CARDS) + 2,
  maxEntryBytes: MAX_BODY_CHUNK_BYTES,
  accept: (name) => ENTRY_NAME.test(name),
  zstd: true,
};

export interface PackManifest {
  format: typeof PACK_FORMAT;
  version: number;
  cards: number;
  chunks: number;
  chunkCards: number;
  /** ISO date and time the pack was made. */
  created: string;
  /** Hex sha256 of the entries' stored bytes (see the file comment). */
  sha256: string;
}

/** One card's search fields, as stored in a meta chunk. */
export interface PackCardMeta {
  /** tag */
  t: string;
  /** full cite */
  c: string;
  /** short cite */
  s: string;
  /** marked preview */
  p: string;
  /** body hash */
  hi: number;
  lo: number;
  /** body words, tag words, marked characters */
  w: number;
  tw: number;
  m: number;
  /** 1 = full cite with a year */
  f: number;
  /** season */
  y: number;
  /** where it was cut ("hspolicy25 · Harvard · BeSm") */
  o: string;
  // ── version 2 (all optional) ──
  /** quality 0–100 */
  q?: number;
  /** the cite read into fields */
  cf?: CardLibraryCiteFields | null;
  /** cleaned tag, and the cite in the Default style */
  ct?: string;
  cc?: string;
  /** highlighted characters */
  hl?: number;
  /** near-copy author-year key and MinHash signature (hex, SIG_K × 4) */
  ay?: number;
  sg?: string;
}

export class PackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackError';
  }
}

// ── JSON helpers ─────────────────────────────────────────────────────────

/** Every `attrs.id` set to '' (stored form) or a fresh id (read form). */
export function reId(json: unknown, mint: () => string, depth = 0): unknown {
  // Real cards nest a handful of levels; a hostile pack must not blow the stack.
  if (depth > 64) throw new PackError('A card in the pack is damaged (nested too deep).');
  if (Array.isArray(json)) return json.map((x) => reId(x, mint, depth + 1));
  if (!json || typeof json !== 'object') return json;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
    if (k === 'attrs' && v && typeof v === 'object' && !Array.isArray(v) && 'id' in (v as object)) {
      out[k] = { ...(v as Record<string, unknown>), id: mint() };
    } else if (k === 'content') {
      out[k] = reId(v, mint, depth + 1);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const sigHex = (sig: ArrayLike<number>): string => Array.from(sig, (v) => (v & 0xffff).toString(16).padStart(4, '0')).join('');

function sigOfHex(hex: string): number[] | null {
  if (hex.length !== SIG_K * 4 || !/^[0-9a-f]+$/.test(hex)) return null;
  const out: number[] = [];
  for (let k = 0; k < SIG_K; k++) out.push(parseInt(hex.slice(k * 4, k * 4 + 4), 16));
  return out;
}

/** Version 2 fields of a card (empty when the card has no extras). */
export function extrasMeta(c: ExtractedCard): Partial<PackCardMeta> {
  const x = c.extras;
  if (!x) return {};
  return {
    q: x.q,
    cf: x.f,
    ct: cleanTag(c.tag),
    cc: normalizeLibraryCite(c.cite, x.f, c.shortCite).text,
    hl: x.hl,
    ay: x.ay >>> 0,
    sg: sigHex(x.sig),
  };
}

/** Longest strings a pack card may hold (the reader refuses longer). */
const META_MAX = { t: 20_000, c: 20_000, s: 1_000, p: 5_000, o: 1_000, ct: 20_000, cc: 20_000 } as const;
const CF_MAX = { authors: 20, n: 200, q: 2000, t: 2000, p: 2000, u: 4000 } as const;

const cut = (v: string, max: number): string => (v.length > max ? v.slice(0, max) : v);

/** A card's meta trimmed to what `parseMetaChunk` accepts, so one odd
 *  card (a 40,000-character cite, an author's page-long quals) never
 *  makes a friend's import refuse its whole chunk. A link too long to
 *  trim safely is dropped. */
export function fitMeta(m: PackCardMeta): PackCardMeta {
  const out: PackCardMeta = { ...m };
  for (const k of Object.keys(META_MAX) as Array<keyof typeof META_MAX>) {
    const v = out[k];
    if (typeof v === 'string') (out as unknown as Record<string, string>)[k] = cut(v, META_MAX[k]);
  }
  if (out.q !== undefined) out.q = Math.max(0, Math.min(100, Math.round(out.q)));
  if (out.cf) {
    const f = out.cf;
    const cf: CardLibraryCiteFields = { ...f, a: f.a.slice(0, CF_MAX.authors).map((a) => ({ n: cut(a.n, CF_MAX.n), q: cut(a.q, CF_MAX.q) })) };
    if (cf.t !== undefined) cf.t = cut(cf.t, CF_MAX.t);
    if (cf.p !== undefined) cf.p = cut(cf.p, CF_MAX.p);
    if (cf.u !== undefined && cf.u.length > CF_MAX.u) delete cf.u;
    out.cf = cf;
  }
  return out;
}

/** Cite fields from someone else's pack: shape-checked, sizes capped. */
export function checkCiteFields(v: unknown): CardLibraryCiteFields | null {
  if (v === null || v === undefined) return null;
  const f = v as Partial<CardLibraryCiteFields>;
  if (typeof f !== 'object' || !Array.isArray(f.a) || f.a.length > CF_MAX.authors) throw new PackError('A card in the pack is damaged.');
  const s = (x: unknown, max: number): string => {
    if (x === undefined) return '';
    if (typeof x !== 'string' || x.length > max) throw new PackError('A card in the pack is damaged.');
    return x;
  };
  const n = (x: unknown, lo: number, hi: number): number | undefined => {
    if (x === undefined) return undefined;
    if (typeof x !== 'number' || !Number.isInteger(x) || x < lo || x > hi) throw new PackError('A card in the pack is damaged.');
    return x;
  };
  const out: CardLibraryCiteFields = { a: f.a.map((a) => ({ n: s((a as { n?: unknown })?.n, CF_MAX.n), q: s((a as { q?: unknown })?.q, CF_MAX.q) })) };
  if (f.m === 1) out.m = 1;
  const y = n(f.y, 1000, 2999);
  const mo = n(f.mo, 1, 12);
  const d = n(f.d, 1, 31);
  if (y) out.y = y;
  if (mo) out.mo = mo;
  if (d) out.d = d;
  const t = s(f.t, CF_MAX.t);
  const p = s(f.p, CF_MAX.p);
  const u = s(f.u, CF_MAX.u);
  if (t) out.t = t;
  if (p) out.p = p;
  if (u) out.u = u;
  return out;
}

export function metaOf(c: ExtractedCard, season: number, source: string): PackCardMeta {
  return {
    ...extrasMeta(c),
    t: c.tag,
    c: c.cite,
    s: c.shortCite,
    p: c.preview,
    hi: c.hashHi >>> 0,
    lo: c.hashLo >>> 0,
    w: c.words,
    tw: c.tagWords,
    m: c.marked,
    f: c.fullCite ? 1 : 0,
    y: season,
    o: source,
  };
}

const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const uint = (v: unknown, max = 0xffffffff): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;

/** A meta chunk's cards, schema-checked (the pack is someone else's file). */
export function parseMetaChunk(bytes: Uint8Array, expect: number): PackCardMeta[] {
  let list: unknown;
  try {
    list = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'));
  } catch {
    throw new PackError('A card list in the pack is damaged.');
  }
  if (!Array.isArray(list) || list.length !== expect) throw new PackError('A card list in the pack has the wrong number of cards.');
  for (const x of list) {
    const m = x as Partial<PackCardMeta> | null;
    if (
      !m ||
      typeof m !== 'object' ||
      !str(m.t, META_MAX.t) ||
      !str(m.c, META_MAX.c) ||
      !str(m.s, META_MAX.s) ||
      !str(m.p, META_MAX.p) ||
      !uint(m.hi) ||
      !uint(m.lo) ||
      !uint(m.w) ||
      !uint(m.tw) ||
      !uint(m.m) ||
      (m.f !== 0 && m.f !== 1) ||
      !uint(m.y, 9999) ||
      !str(m.o, META_MAX.o) ||
      (m.q !== undefined && !uint(m.q, 100)) ||
      (m.hl !== undefined && !uint(m.hl)) ||
      (m.ay !== undefined && !uint(m.ay)) ||
      (m.sg !== undefined && (!str(m.sg, SIG_K * 4) || !sigOfHex(m.sg))) ||
      (m.ct !== undefined && !str(m.ct, META_MAX.ct)) ||
      (m.cc !== undefined && !str(m.cc, META_MAX.cc))
    ) {
      throw new PackError('A card in the pack is damaged.');
    }
    if (m.cf !== undefined) m.cf = checkCiteFields(m.cf);
  }
  return list as PackCardMeta[];
}

/** A pack card as a library card (idx = its place in the chunk). */
export function extractedOf(m: PackCardMeta, idx: number): ExtractedCard {
  return {
    idx,
    tag: m.t,
    cite: m.c,
    shortCite: m.s,
    preview: m.p,
    hashHi: m.hi,
    hashLo: m.lo,
    words: m.w,
    tagWords: m.tw,
    marked: m.m,
    fullCite: m.f === 1,
    season: m.y,
    source: m.o,
    // A version 2 card brings its score and signature; a version 1 card
    // is scored on import from its stored body (enrich.ts).
    ...(m.q !== undefined && m.sg
      ? { extras: { q: m.q, f: m.cf ?? null, ay: m.ay ?? 0, sig: sigOfHex(m.sg) ?? [], hl: m.hl ?? 0 } }
      : {}),
  };
}

function checkManifest(x: unknown): PackManifest {
  const m = x as Partial<PackManifest> | null;
  if (!m || typeof m !== 'object' || m.format !== PACK_FORMAT) throw new PackError('This is not a CardMirror library pack.');
  if (typeof m.version !== 'number' || m.version < PACK_MIN_VERSION || m.version > PACK_VERSION) throw new PackError('This library pack was made by a newer CardMirror. Update CardMirror, then try again.');
  if (
    !uint(m.cards, PACK_MAX_CARDS) ||
    !uint(m.chunkCards, MAX_CHUNK_CARDS) ||
    m.chunkCards < 1 ||
    !uint(m.chunks) ||
    m.chunks !== Math.ceil(m.cards / m.chunkCards) ||
    typeof m.created !== 'string' ||
    m.created.length > 40 ||
    Number.isNaN(Date.parse(m.created)) ||
    typeof m.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(m.sha256)
  ) {
    throw new PackError('The library pack’s manifest is damaged.');
  }
  return m as PackManifest;
}

// ── reading ─────────────────────────────────────────────────────────────

/** A stored card that at least looks like a node (the renderer checks it
 *  against the schema before inserting). */
export function cardAt(list: unknown[], idx: number): unknown {
  const json = list[idx];
  return json && typeof json === 'object' && !Array.isArray(json) && typeof (json as { type?: unknown }).type === 'string' ? json : null;
}

/** An open pack. `open` checks the layout (and, with verify, the
 *  checksum) before anything else is read. */
export class PackFile {
  private bodyCache: Array<{ chunk: number; cards: unknown[] }> = [];

  private constructor(
    private readonly zip: ZipFile,
    readonly manifest: PackManifest,
    private readonly byName: Map<string, ZipEntry>,
  ) {}

  static async open(file: string, opts: { verify?: boolean; signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {}): Promise<PackFile> {
    let zip: ZipFile;
    try {
      zip = await ZipFile.open(file, PACK_ZIP_LIMITS);
    } catch (err) {
      if (err instanceof ZipError) throw new PackError(`This is not a readable library pack (${err.message}).`);
      throw err;
    }
    try {
      if (zip.directory.skipped > 0) throw new PackError('The library pack holds files CardMirror does not expect.');
      const byName = new Map<string, ZipEntry>();
      for (const e of zip.entries) {
        if (byName.has(e.name)) throw new PackError('The library pack lists a file twice.');
        byName.set(e.name, e);
      }
      const me = byName.get('manifest.json');
      if (!me || me.size > MAX_MANIFEST_BYTES) throw new PackError('This is not a CardMirror library pack (no manifest).');
      let manifest: PackManifest;
      try {
        manifest = checkManifest(JSON.parse(Buffer.from(await zip.read(me)).toString('utf8')));
      } catch (err) {
        if (err instanceof PackError) throw err;
        throw new PackError('The library pack’s manifest is damaged.');
      }
      if (byName.size !== 2 * manifest.chunks + 2) throw new PackError('The library pack does not hold the files its manifest lists.');
      const te = byName.get('teams.bin');
      if (!te || te.size !== 2 * manifest.cards) throw new PackError('The library pack does not hold the files its manifest lists.');
      for (let i = 0; i < manifest.chunks; i++) {
        const m = byName.get(metaName(i));
        const b = byName.get(bodyName(i));
        if (!m || !b || m.size > MAX_META_CHUNK_BYTES || b.size > MAX_BODY_CHUNK_BYTES) {
          throw new PackError('The library pack does not hold the files its manifest lists.');
        }
      }
      const pack = new PackFile(zip, manifest, byName);
      if (opts.verify) await pack.verify(opts.signal, opts.onProgress);
      return pack;
    } catch (err) {
      await zip.close();
      throw err;
    }
  }

  /** Entries in checksum order. */
  private contentEntries(): ZipEntry[] {
    const out: ZipEntry[] = [];
    for (let i = 0; i < this.manifest.chunks; i++) out.push(this.byName.get(metaName(i))!, this.byName.get(bodyName(i))!);
    out.push(this.byName.get('teams.bin')!);
    return out;
  }

  /** Recompute the checksum; throws PackError on a mismatch. */
  async verify(signal?: AbortSignal, onProgress?: (done: number, total: number) => void): Promise<void> {
    const h = crypto.createHash('sha256');
    const list = this.contentEntries();
    for (let i = 0; i < list.length; i++) {
      if (signal?.aborted) throw new PackError('Cancelled.');
      h.update(await this.zip.readRaw(list[i]!));
      if (i % 64 === 0) onProgress?.(i, list.length);
    }
    if (h.digest('hex') !== this.manifest.sha256) throw new PackError('The library pack is damaged (its checksum does not match).');
  }

  get chunks(): number {
    return this.manifest.chunks;
  }

  /** Cards in chunk `i`. */
  chunkSize(i: number): number {
    const m = this.manifest;
    return i < m.chunks - 1 ? m.chunkCards : m.cards - m.chunkCards * (m.chunks - 1);
  }

  async teams(): Promise<Uint16Array> {
    const bytes = await this.zip.read(this.byName.get('teams.bin')!);
    const out = new Uint16Array(this.manifest.cards);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < out.length; i++) out[i] = dv.getUint16(i * 2, true);
    return out;
  }

  /** Chunk `i`'s meta bytes (for `parseMetaChunk`). */
  metaBytes(i: number): Promise<Uint8Array> {
    const e = this.byName.get(metaName(i));
    if (!e) return Promise.reject(new PackError('no such chunk'));
    return this.zip.read(e);
  }

  async meta(i: number): Promise<PackCardMeta[]> {
    return parseMetaChunk(await this.metaBytes(i), this.chunkSize(i));
  }

  /** Chunk `i`'s cards as stored (ids empty). Keeps the last two chunks
   *  read, so Insert from one search reads a chunk once. */
  async bodyChunk(i: number): Promise<unknown[]> {
    const hit = this.bodyCache.find((c) => c.chunk === i);
    if (hit) return hit.cards;
    const e = this.byName.get(bodyName(i));
    if (!e) throw new PackError('no such chunk');
    let list: unknown;
    try {
      list = JSON.parse(Buffer.from(await this.zip.read(e)).toString('utf8'));
    } catch {
      throw new PackError('A card in the pack is damaged.');
    }
    if (!Array.isArray(list) || list.length !== this.chunkSize(i)) throw new PackError('A card in the pack is damaged.');
    this.bodyCache = [{ chunk: i, cards: list }, ...this.bodyCache.filter((c) => c.chunk !== i)].slice(0, 2);
    return list;
  }

  /** Card `idx` of chunk `i` as stored (ids empty), or null. */
  async cardJson(i: number, idx: number): Promise<unknown> {
    if (!Number.isInteger(i) || i < 0 || i >= this.manifest.chunks) return null;
    return cardAt(await this.bodyChunk(i), idx);
  }

  close(): Promise<void> {
    this.bodyCache = [];
    return this.zip.close();
  }
}

// ── writing ─────────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

const nodeCrc = (zlib as { crc32?: (d: Uint8Array) => number }).crc32;

export function crc32(data: Uint8Array): number {
  if (typeof nodeCrc === 'function') return nodeCrc(data) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const deflate = (data: Uint8Array, level: number): Promise<Buffer> =>
  new Promise((resolve, reject) => zlib.deflateRaw(data, { level, memLevel: 9 }, (err, out) => (err ? reject(err) : resolve(out))));

const zstd = (data: Uint8Array, level: number): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    zlib.zstdCompress(
      data,
      {
        // The size up front lets zstd size its tables to the input (about
        // half the memory at level 19) and records it in the frame.
        pledgedSrcSize: data.length,
        params: { [zlib.constants.ZSTD_c_compressionLevel]: level, [zlib.constants.ZSTD_c_checksumFlag]: 0 },
        // (In Node's zstd options since 23.6; @types/node 22 lacks it.)
      } as zlib.ZstdOptions,
      (err, out) => (err ? reject(err) : resolve(out)),
    ),
  );

export type PackCodec = 'zstd' | 'deflate';

/** Zstandard level for packs: 19 is about a sixth smaller than deflate 9
 *  on real cards and still decompresses fast; it is slow to write, so
 *  chunks compress several at a time. */
const ZSTD_LEVEL = 19;
/** Chunks compressing at once (two jobs each, meta and body). libuv's
 *  pool has four threads, and the export's own reads need some. */
const COMPRESS_AHEAD = 2;

interface Written {
  name: Buffer;
  method: number;
  crc: number;
  comp: number;
  size: number;
  offset: number;
}

const U32 = 0xffffffff;

/**
 * Streams a pack to disk: cards go in one at a time, chunks are compressed
 * on libuv's thread pool and written as they fill. `finish` writes the
 * teams table, the manifest and the zip directory (Zip64 when the file
 * passes 4 GB) and returns the manifest and the whole file's sha256.
 */
export class PackWriter {
  private meta: PackCardMeta[] = [];
  private bodies: unknown[] = [];
  private teams: number[] = [];
  private written: Written[] = [];
  private pos = 0;
  private chunks = 0;
  private cards = 0;
  private readonly content = crypto.createHash('sha256');
  private readonly whole = crypto.createHash('sha256');
  /** Chunks compressing, oldest first; written to the file in order. */
  private queue: Array<{ i: number; meta: Buffer; body: Buffer; done: Promise<[Buffer, Buffer]> }> = [];

  private constructor(
    private readonly fh: fsp.FileHandle,
    private readonly codec: PackCodec,
    private readonly level: number,
    readonly chunkCards: number,
  ) {}

  static async create(file: string, opts: { level?: number; chunkCards?: number; codec?: PackCodec } = {}): Promise<PackWriter> {
    const codec = opts.codec ?? 'zstd';
    const fh = await fsp.open(file, 'w');
    return new PackWriter(
      fh,
      codec,
      opts.level ?? (codec === 'zstd' ? ZSTD_LEVEL : 9),
      Math.max(1, Math.min(MAX_CHUNK_CARDS, opts.chunkCards ?? PACK_CHUNK_CARDS)),
    );
  }

  private compress(data: Uint8Array): Promise<Buffer> {
    return this.codec === 'zstd' ? zstd(data, this.level) : deflate(data, this.level);
  }

  private get method(): number {
    return this.codec === 'zstd' ? ZIP_METHOD_ZSTD : 8;
  }

  get cardCount(): number {
    return this.cards;
  }

  get bytesWritten(): number {
    return this.pos;
  }

  /** Add one card: its meta, its JSON (ids are blanked here) and teams. */
  async add(meta: PackCardMeta, json: unknown, teams: number): Promise<void> {
    if (this.cards >= PACK_MAX_CARDS) throw new PackError('Too many cards for one pack.');
    const body = reId(json, () => '');
    this.meta.push(fitMeta(meta));
    this.bodies.push(body);
    this.teams.push(Math.max(1, Math.min(0xffff, teams | 0)));
    this.cards++;
    if (this.meta.length >= this.chunkCards) await this.flushChunk();
  }

  private async flushChunk(): Promise<void> {
    if (this.meta.length === 0) return;
    const i = this.chunks++;
    const meta = Buffer.from(JSON.stringify(this.meta), 'utf8');
    const body = Buffer.from(JSON.stringify(this.bodies), 'utf8');
    this.meta = [];
    this.bodies = [];
    const done = Promise.all([this.compress(meta), this.compress(body)]);
    // A failed compression is reported when its turn to be written comes.
    done.catch(() => {});
    this.queue.push({ i, meta, body, done });
    while (this.queue.length >= COMPRESS_AHEAD) await this.writeOldest();
  }

  /** Write the oldest compressed chunk (chunks stay in order). */
  private async writeOldest(): Promise<void> {
    const c = this.queue.shift();
    if (!c) return;
    const [mz, bz] = await c.done;
    await this.entry(metaName(c.i), c.meta, mz, true);
    await this.entry(bodyName(c.i), c.body, bz, true);
  }

  private async write(buf: Uint8Array): Promise<void> {
    let off = 0;
    while (off < buf.length) {
      const { bytesWritten } = await this.fh.write(buf, off, buf.length - off, this.pos + off);
      off += bytesWritten;
    }
    this.whole.update(buf);
    this.pos += buf.length;
  }

  private async entry(name: string, raw: Uint8Array, stored: Uint8Array, content: boolean, method = this.method): Promise<void> {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(raw);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(method === ZIP_METHOD_ZSTD ? 63 : 20, 4);
    head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(method, 8);
    head.writeUInt16LE(0, 10);
    head.writeUInt16LE(0x21, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(stored.length, 18);
    head.writeUInt32LE(raw.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    head.writeUInt16LE(0, 28);
    const offset = this.pos;
    await this.write(head);
    await this.write(nameBuf);
    await this.write(stored);
    if (content) this.content.update(stored);
    this.written.push({ name: nameBuf, method, crc, comp: stored.length, size: raw.length, offset });
  }

  /** Write the rest and close the file. */
  async finish(created = new Date()): Promise<{ manifest: PackManifest; sha256: string; bytes: number }> {
    try {
      await this.flushChunk();
      while (this.queue.length) await this.writeOldest();
      const teams = Buffer.alloc(this.teams.length * 2);
      this.teams.forEach((n, i) => teams.writeUInt16LE(n, i * 2));
      await this.entry('teams.bin', teams, await this.compress(teams), true);
      const manifest: PackManifest = {
        format: PACK_FORMAT,
        version: this.codec === 'zstd' ? PACK_VERSION : PACK_DEFLATE_VERSION,
        cards: this.cards,
        chunks: this.chunks,
        chunkCards: this.chunkCards,
        created: created.toISOString(),
        sha256: this.content.digest('hex'),
      };
      const mBuf = Buffer.from(JSON.stringify(manifest, null, 1), 'utf8');
      // The manifest stays deflate. (An older build still refuses a version
      // 3 pack before reading it: its zip reader skips the Zstandard
      // entries and reports files it does not expect.)
      await this.entry('manifest.json', mBuf, await deflate(mBuf, 9), false, 8);
      await this.directory();
      return { manifest, sha256: this.whole.digest('hex'), bytes: this.pos };
    } finally {
      await this.fh.close();
    }
  }

  /** Stop and close (the caller deletes the file). */
  async abort(): Promise<void> {
    const left = this.queue;
    this.queue = [];
    await Promise.allSettled(left.map((c) => c.done));
    await this.fh.close().catch(() => {});
  }

  private async directory(): Promise<void> {
    const cdStart = this.pos;
    for (const w of this.written) {
      const z64 = w.offset >= U32;
      const extra = z64 ? Buffer.alloc(12) : Buffer.alloc(0);
      if (z64) {
        extra.writeUInt16LE(0x0001, 0);
        extra.writeUInt16LE(8, 2);
        extra.writeBigUInt64LE(BigInt(w.offset), 4);
      }
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE(63, 4);
      h.writeUInt16LE(w.method === ZIP_METHOD_ZSTD ? 63 : z64 ? 45 : 20, 6);
      h.writeUInt16LE(0x0800, 8);
      h.writeUInt16LE(w.method, 10);
      h.writeUInt16LE(0, 12);
      h.writeUInt16LE(0x21, 14);
      h.writeUInt32LE(w.crc, 16);
      h.writeUInt32LE(w.comp, 20);
      h.writeUInt32LE(w.size, 24);
      h.writeUInt16LE(w.name.length, 28);
      h.writeUInt16LE(extra.length, 30);
      h.writeUInt16LE(0, 32);
      h.writeUInt16LE(0, 34);
      h.writeUInt16LE(0, 36);
      h.writeUInt32LE(0, 38);
      h.writeUInt32LE(z64 ? U32 : w.offset, 42);
      await this.write(Buffer.concat([h, w.name, extra]));
    }
    const cdSize = this.pos - cdStart;
    const n = this.written.length;
    const z64 = n >= 0xffff || cdStart >= U32 || cdSize >= U32;
    if (z64) {
      const recAt = this.pos;
      const rec = Buffer.alloc(56);
      rec.writeUInt32LE(0x06064b50, 0);
      rec.writeBigUInt64LE(44n, 4);
      rec.writeUInt16LE(45, 12);
      rec.writeUInt16LE(45, 14);
      rec.writeUInt32LE(0, 16);
      rec.writeUInt32LE(0, 20);
      rec.writeBigUInt64LE(BigInt(n), 24);
      rec.writeBigUInt64LE(BigInt(n), 32);
      rec.writeBigUInt64LE(BigInt(cdSize), 40);
      rec.writeBigUInt64LE(BigInt(cdStart), 48);
      const loc = Buffer.alloc(20);
      loc.writeUInt32LE(0x07064b50, 0);
      loc.writeUInt32LE(0, 4);
      loc.writeBigUInt64LE(BigInt(recAt), 8);
      loc.writeUInt32LE(1, 16);
      await this.write(Buffer.concat([rec, loc]));
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(z64 ? 0xffff : n, 8);
    end.writeUInt16LE(z64 ? 0xffff : n, 10);
    end.writeUInt32LE(z64 ? U32 : cdSize, 12);
    end.writeUInt32LE(z64 ? U32 : cdStart, 16);
    end.writeUInt16LE(0, 20);
    await this.write(end);
  }
}

/** sha256 of a whole file, hex. */
export async function fileSha256(file: string, signal?: AbortSignal): Promise<string> {
  const h = crypto.createHash('sha256');
  const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
  for await (const chunk of stream) {
    if (signal?.aborted) {
      stream.destroy();
      throw new PackError('Cancelled.');
    }
    h.update(chunk as Buffer);
  }
  return h.digest('hex');
}
