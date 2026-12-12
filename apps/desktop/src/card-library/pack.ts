/**
 * Card library pack (.cmpack): the whole library in one file, so a friend
 * can have every card without the Word files it came from.
 *
 * A pack is an ordinary zip (read with zip-reader.ts and all its guards):
 *
 *   meta/000000.json   one chunk's cards for search: tag, cite, short cite,
 *   body/000000.json   preview, dedupe hash, sizes, where it was cut; and
 *   meta/000001.json   the same cards' full ProseMirror JSON (tag, cite and
 *   body/000001.json   body with every mark), in the same order
 *   ...
 *   teams.bin          u16 per card: how many files hold it
 *   manifest.json      { format, version, cards, chunks, chunkCards,
 *                        created, sha256 }
 *
 * Every card is a distinct body, PACK_CHUNK_CARDS to a chunk. `sha256`
 * covers the stored (compressed) bytes of every entry but the manifest, in
 * the order above, so a pack is checked before anything is read from it.
 * Heading ids are stored empty and minted fresh each time a card is read.
 *
 * This is the same format the CardMirror fork's library writes (version 1;
 * its version 2 adds optional quality fields, which are checked and then
 * ignored here), so packs move between the two.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as zlib from 'node:zlib';
import { DEFAULT_ZIP_LIMITS, ZipError, ZipFile, type ZipEntry, type ZipLimits } from './zip-reader.js';
import {
  PREVIEW_EMPHASIS,
  PREVIEW_HIGHLIGHT,
  PREVIEW_PARAGRAPH,
  PREVIEW_UNDERLINE,
  type CardLibraryPreview,
} from '../../../../src/editor/card-library-protocol.js';
import type { ExtractedCard } from './extract.js';

export const PACK_FORMAT = 'cardmirror-card-pack';
/** Written: 1. Read: 1 and 2. */
export const PACK_WRITE_VERSION = 1;
export const PACK_MAX_VERSION = 2;
export const PACK_CHUNK_CARDS = 256;
export const PACK_EXT = '.cmpack';

/** Cards in one pack, at most. */
export const PACK_MAX_CARDS = 20_000_000;
const MAX_CHUNK_CARDS = 4096;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_META_CHUNK_BYTES = 32 * 1024 * 1024;
const MAX_BODY_CHUNK_BYTES = 64 * 1024 * 1024;
/** Version 2 near-copy signature length (16-bit values). */
const SIG_K = 24;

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
  /** tag, full cite, short cite */
  t: string;
  c: string;
  s: string;
  /** marked preview: ==highlight==, <u>underline</u>, **<u>emphasis</u>**,
   *  a blank line between paragraphs */
  p: string;
  /** body hash (two 32-bit halves) */
  hi: number;
  lo: number;
  /** body words, tag words, marked characters */
  w: number;
  tw: number;
  m: number;
  /** 1 = full cite with a year */
  f: number;
  /** season start year, 0 unknown */
  y: number;
  /** where it was cut ("hspolicy25 · Harvard · BeSm") */
  o: string;
  // Version 2 (optional; checked, not used here).
  q?: number;
  cf?: unknown;
  ct?: string;
  cc?: string;
  hl?: number;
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

/** Every `attrs.id` set by `mint` ('' for the stored form, a fresh id for
 *  the read form). */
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

/** Marker characters a card's own text must not form: a zero-width space
 *  splits "==", "**", "<u>" and "</u>" so text never reads as a mark. */
const escapeMarkers = (s: string): string =>
  s
    .replace(/=(?==)/g, '=\u200b')
    .replace(/\*(?=\*)/g, '*\u200b')
    .replace(/<(\/?u>)/gi, '<\u200b$1')
    // A trailing '=' would merge with a closing '=='.
    .replace(/=$/, '=\u200b');

/** Preview runs -> the pack's marked preview text. */
export function markedFromRuns(runs: CardLibraryPreview): string {
  const paras: string[] = [];
  let cur = '';
  for (const [text, flags] of runs) {
    if (flags & PREVIEW_PARAGRAPH) {
      if (cur.trim()) paras.push(cur.trim());
      cur = '';
      continue;
    }
    const lead = /^\s*/.exec(text)![0];
    const trail = text.length > lead.length ? /\s*$/.exec(text)![0] : '';
    let core = escapeMarkers(text.trim());
    if (core) {
      if (flags & PREVIEW_EMPHASIS) core = `**<u>${core}</u>**`;
      else if (flags & PREVIEW_UNDERLINE) core = `<u>${core}</u>`;
      if (flags & PREVIEW_HIGHLIGHT) core = `==${core}==`;
    }
    cur += lead + core + trail;
  }
  if (cur.trim()) paras.push(cur.trim());
  return paras.join('\n\n');
}

/** The pack's marked preview text -> preview runs. */
export function runsFromMarked(marked: string): CardLibraryPreview {
  const out: CardLibraryPreview = [];
  const push = (text: string, flags: number): void => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last[1] === flags && !(flags & PREVIEW_PARAGRAPH)) last[0] += text;
    else out.push([text, flags]);
  };
  marked.split(/\n{2,}/).forEach((para, pi) => {
    if (pi > 0 && out.length > 0) out.push(['', PREVIEW_PARAGRAPH]);
    let hl = false;
    let u = false;
    let em = false;
    const re = /\*\*<u>|<\/u>\*\*|<u>|<\/u>|==/g;
    let at = 0;
    const flags = (): number => (hl ? PREVIEW_HIGHLIGHT : 0) | (em ? PREVIEW_EMPHASIS | PREVIEW_UNDERLINE : u ? PREVIEW_UNDERLINE : 0);
    for (let m = re.exec(para); m; m = re.exec(para)) {
      push(para.slice(at, m.index).replace(/(?<=[=*<])\u200b/g, ''), flags());
      at = m.index + m[0].length;
      if (m[0] === '==') hl = !hl;
      else if (m[0] === '**<u>') em = true;
      else if (m[0] === '</u>**') em = false;
      else if (m[0] === '<u>') u = true;
      else u = false;
    }
    push(para.slice(at).replace(/(?<=[=*<])\u200b/g, ''), flags());
  });
  return out;
}

const countWords = (s: string): number => {
  const t = s.trim();
  return t ? t.split(/\s+/).length : 0;
};

/** A library card -> its pack meta (version 1 fields). */
export function metaOf(c: ExtractedCard, source: string): PackCardMeta {
  const hex = /^[0-9a-f]{16}$/.test(c.hash) ? c.hash : '0000000000000000';
  return {
    t: c.tag,
    c: c.cite,
    s: c.shortCite,
    p: markedFromRuns(c.preview),
    hi: parseInt(hex.slice(0, 8), 16) >>> 0,
    lo: parseInt(hex.slice(8), 16) >>> 0,
    w: c.words,
    tw: countWords(c.tag),
    m: c.marked,
    f: c.fullCite ? 1 : 0,
    y: 0,
    o: source,
    // Optional (the fork's version 2 field): highlighted anywhere in the card.
    hl: c.highlighted ? 1 : 0,
  };
}

/** A pack card as a library card (idx = its place in the chunk). */
export function extractedOf(m: PackCardMeta, idx: number): ExtractedCard & { source: string } {
  const preview = runsFromMarked(m.p);
  const hex = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');
  return {
    idx,
    tag: m.t,
    cite: m.c,
    shortCite: m.s,
    preview,
    hash: hex(m.hi) + hex(m.lo),
    words: m.w,
    marked: m.m,
    highlighted: (m.hl ?? 0) > 0 || preview.some(([, f]) => (f & PREVIEW_HIGHLIGHT) !== 0),
    fullCite: m.f === 1,
    source: m.o,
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
      !str(m.t, 20_000) ||
      !str(m.c, 20_000) ||
      !str(m.s, 1_000) ||
      !str(m.p, 5_000) ||
      !uint(m.hi) ||
      !uint(m.lo) ||
      !uint(m.w) ||
      !uint(m.tw) ||
      !uint(m.m) ||
      (m.f !== 0 && m.f !== 1) ||
      !uint(m.y, 9999) ||
      !str(m.o, 1_000) ||
      (m.q !== undefined && !uint(m.q, 100)) ||
      (m.hl !== undefined && !uint(m.hl)) ||
      (m.ay !== undefined && !uint(m.ay)) ||
      (m.sg !== undefined && (!str(m.sg, SIG_K * 4) || !/^[0-9a-f]*$/.test(m.sg))) ||
      (m.ct !== undefined && !str(m.ct, 20_000)) ||
      (m.cc !== undefined && !str(m.cc, 20_000)) ||
      (m.cf !== undefined && m.cf !== null && (typeof m.cf !== 'object' || JSON.stringify(m.cf).length > 20_000))
    ) {
      throw new PackError('A card in the pack is damaged.');
    }
  }
  return list as PackCardMeta[];
}

function checkManifest(x: unknown): PackManifest {
  const m = x as Partial<PackManifest> | null;
  if (!m || typeof m !== 'object' || m.format !== PACK_FORMAT) throw new PackError('This is not a CardMirror library pack.');
  if (typeof m.version !== 'number' || m.version < 1 || m.version > PACK_MAX_VERSION) {
    throw new PackError('This library pack was made by a newer CardMirror. Update CardMirror, then try again.');
  }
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

  static async open(file: string, opts: { verify?: boolean; signal?: AbortSignal } = {}): Promise<PackFile> {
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
      if (opts.verify) await pack.verify(opts.signal);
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
  async verify(signal?: AbortSignal): Promise<void> {
    const h = crypto.createHash('sha256');
    for (const e of this.contentEntries()) {
      if (signal?.aborted) throw new PackError('Cancelled.');
      h.update(await this.zip.readRaw(e));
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

  async meta(i: number): Promise<PackCardMeta[]> {
    const e = this.byName.get(metaName(i));
    if (!e) throw new PackError('no such chunk');
    return parseMetaChunk(await this.zip.read(e), this.chunkSize(i));
  }

  /** Chunk `i`'s cards as stored (ids empty). Keeps the last two chunks
   *  read, so Insert from one search reads a chunk once. */
  bodyChunk(i: number): Promise<unknown[]> {
    const hit = this.bodyCache.find((c) => c.chunk === i);
    if (hit) return Promise.resolve(hit.cards);
    // Many cards of one chunk asked at once read it once.
    let p = this.bodyReads.get(i);
    if (!p) {
      p = this.readBodyChunk(i).finally(() => this.bodyReads.delete(i));
      this.bodyReads.set(i, p);
    }
    return p;
  }

  private bodyReads = new Map<number, Promise<unknown[]>>();

  private async readBodyChunk(i: number): Promise<unknown[]> {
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

interface Written {
  name: Buffer;
  crc: number;
  comp: number;
  size: number;
  offset: number;
}

const U32 = 0xffffffff;

/**
 * Streams a pack to disk: cards go in one at a time, chunks are compressed
 * and written as they fill. `finish` writes the teams table, the manifest
 * and the zip directory (Zip64 when the file passes 4 GB) and returns the
 * manifest and the whole file's sha256.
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

  private constructor(
    private readonly fh: fsp.FileHandle,
    private readonly level: number,
    readonly chunkCards: number,
  ) {}

  static async create(file: string, opts: { level?: number; chunkCards?: number } = {}): Promise<PackWriter> {
    const fh = await fsp.open(file, 'w');
    return new PackWriter(fh, opts.level ?? 9, Math.max(1, Math.min(MAX_CHUNK_CARDS, opts.chunkCards ?? PACK_CHUNK_CARDS)));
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
    this.meta.push(meta);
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
    const [mz, bz] = await Promise.all([deflate(meta, this.level), deflate(body, this.level)]);
    await this.entry(metaName(i), meta, mz, true);
    await this.entry(bodyName(i), body, bz, true);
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

  private async entry(name: string, raw: Uint8Array, stored: Uint8Array, content: boolean): Promise<void> {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(raw);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(8, 8);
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
    this.written.push({ name: nameBuf, crc, comp: stored.length, size: raw.length, offset });
  }

  /** Write the rest and close the file. */
  async finish(created = new Date()): Promise<{ manifest: PackManifest; sha256: string; bytes: number }> {
    try {
      await this.flushChunk();
      const teams = Buffer.alloc(this.teams.length * 2);
      this.teams.forEach((n, i) => teams.writeUInt16LE(n, i * 2));
      await this.entry('teams.bin', teams, await deflate(teams, this.level), true);
      const manifest: PackManifest = {
        format: PACK_FORMAT,
        version: PACK_WRITE_VERSION,
        cards: this.cards,
        chunks: this.chunks,
        chunkCards: this.chunkCards,
        created: created.toISOString(),
        sha256: this.content.digest('hex'),
      };
      const mBuf = Buffer.from(JSON.stringify(manifest, null, 1), 'utf8');
      await this.entry('manifest.json', mBuf, await deflate(mBuf, this.level), false);
      await this.directory();
      return { manifest, sha256: this.whole.digest('hex'), bytes: this.pos };
    } finally {
      await this.fh.close();
    }
  }

  /** Stop and close (the caller deletes the file). */
  async abort(): Promise<void> {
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
      h.writeUInt16LE(45, 4);
      h.writeUInt16LE(z64 ? 45 : 20, 6);
      h.writeUInt16LE(0x0800, 8);
      h.writeUInt16LE(8, 10);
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
