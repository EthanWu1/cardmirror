/**
 * Random-access reader for the card library's source zips (openCaselist
 * bulk downloads, OpenEv zips): reads the central directory once, then
 * inflates one entry at a time straight from the file. Nothing is
 * extracted to disk, so there is no path to traverse into; entry names are
 * still checked and suspicious ones skipped.
 *
 * Guards (the zip is someone else's upload):
 *   - entry count and central-directory size are capped before anything
 *     is read past the directory;
 *   - only `.docx` entries are kept (no directories, no `__MACOSX/`, no
 *     Word lock files `~$x.docx`, no encrypted or exotic-method entries);
 *   - a name with `..`, a drive letter, a leading slash, a backslash
 *     segment or a control character is skipped;
 *   - each entry's declared size is capped, an entry that claims a huge
 *     inflate ratio is skipped, and the declared total is capped;
 *   - inflating never produces more than the declared size (zlib's
 *     maxOutputLength), and the CRC is checked when Node has zlib.crc32.
 * Zip64 archives (bulk zips past 4 GB or 65,535 entries) are read too.
 */

import * as fsp from 'node:fs/promises';
import * as zlib from 'node:zlib';

export interface ZipLimits {
  /** Entries in the central directory, at most. */
  maxEntries: number;
  /** Declared uncompressed bytes of the kept (.docx) entries, at most. */
  maxTotalBytes: number;
  /** One entry's declared uncompressed size, at most. */
  maxEntryBytes: number;
  /** Past this size, an entry may inflate at most `maxRatio` times. */
  ratioFloorBytes: number;
  maxRatio: number;
  /** Which entry names to keep (default: Word documents only,
   *  `acceptableEntryName`). The name checks for "..", drive letters,
   *  leading slashes and control characters always run first. */
  accept?: (name: string) => boolean;
  /** All kept entries may unpack to at most this many times the zip's own
   *  size (default MAX_ARCHIVE_RATIO). */
  maxArchiveRatio?: number;
  /** Also read Zstandard entries (zip method 93). Only CardMirror's own
   *  library packs use it; source zips keep stored and deflate only. */
  zstd?: boolean;
}

/** Zip compression method 93: Zstandard (APPNOTE 4.4.5). */
export const ZIP_METHOD_ZSTD = 93;

/** All entries together may unpack to at most this many times the zip's
 *  own size (or MIN_TOTAL_CAP, for small zips). */
const MAX_ARCHIVE_RATIO = 20;
const MIN_TOTAL_CAP = 1024 ** 3;

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 400_000,
  maxTotalBytes: 200 * 1024 ** 3,
  maxEntryBytes: 64 * 1024 * 1024,
  ratioFloorBytes: 8 * 1024 * 1024,
  maxRatio: 60,
};

export interface ZipEntry {
  /** Index among the KEPT entries (stable for a given file). */
  index: number;
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  crc: number;
  localOffset: number;
}

export interface ZipDirectory {
  entries: ZipEntry[];
  /** Central-directory entries seen (kept or not). */
  totalEntries: number;
  /** Entries skipped by the name / size / method checks. */
  skipped: number;
  /** Sum of the kept entries' declared sizes. */
  totalBytes: number;
}

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOC64 = 0x07064b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;
const MAX_CD_BYTES = 512 * 1024 * 1024;

/** Is this zip entry name safe: no "..", no drive letter, no leading
 *  slash, no control character, not a directory? */
export function safeEntryName(name: string): boolean {
  if (!name || name.length > 1024) return false;
  if (/[\u0000-\u001f]/.test(name)) return false;
  if (name.endsWith('/') || name.endsWith('\\')) return false;
  const norm = name.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) return false;
  return !norm.split('/').some((p) => p === '..');
}

/** Is this zip entry name safe and a Word document we want? */
export function acceptableEntryName(name: string): boolean {
  if (!safeEntryName(name)) return false;
  const parts = name.replace(/\\/g, '/').split('/');
  if (parts[0] === '__MACOSX') return false;
  const base = parts[parts.length - 1] ?? '';
  if (base.startsWith('~$') || base.startsWith('._')) return false;
  return /\.docx$/i.test(base);
}

async function readAt(fh: fsp.FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await fh.read(buf, got, length - got, offset + got);
    if (bytesRead <= 0) throw new ZipError('Unexpected end of zip file');
    got += bytesRead;
  }
  return buf;
}

const u64 = (b: Buffer, at: number): number => {
  const v = b.readBigUInt64LE(at);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError('Zip offset out of range');
  return Number(v);
};

/** Read and check a zip's central directory. Throws ZipError when the file
 *  is not a zip, is truncated or breaks a limit. */
export async function readZipDirectory(file: string, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<ZipDirectory> {
  const fh = await fsp.open(file, 'r');
  try {
    return await readDirectory(fh, (await fh.stat()).size, limits);
  } finally {
    await fh.close();
  }
}

async function readDirectory(fh: fsp.FileHandle, size: number, limits: ZipLimits): Promise<ZipDirectory> {
  if (size < 22) throw new ZipError('Not a zip file');
  const tailLen = Math.min(size, 22 + 0xffff + 20);
  const tail = await readAt(fh, size - tailLen, tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('Not a zip file (no end record)');
  let total = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || tail.readUInt32LE(loc) !== SIG_LOC64) throw new ZipError('Zip64 locator missing');
    const z64Off = u64(tail, loc + 8);
    if (z64Off + 56 > size) throw new ZipError('Zip64 record out of range');
    const z = await readAt(fh, z64Off, 56);
    if (z.readUInt32LE(0) !== SIG_EOCD64) throw new ZipError('Zip64 record missing');
    total = u64(z, 32);
    cdSize = u64(z, 40);
    cdOffset = u64(z, 48);
  }
  if (total > limits.maxEntries) throw new ZipError(`Zip has too many entries (${total})`);
  if (cdSize > MAX_CD_BYTES || cdOffset + cdSize > size) throw new ZipError('Zip directory out of range');
  const cd = await readAt(fh, cdOffset, cdSize);
  const entries: ZipEntry[] = [];
  let skipped = 0;
  let totalBytes = 0;
  let at = 0;
  for (let n = 0; n < total; n++) {
    if (at + 46 > cd.length || cd.readUInt32LE(at) !== SIG_CEN) throw new ZipError('Zip directory is damaged');
    const flags = cd.readUInt16LE(at + 8);
    const method = cd.readUInt16LE(at + 10);
    const crc = cd.readUInt32LE(at + 16);
    let comp = cd.readUInt32LE(at + 20);
    let uncomp = cd.readUInt32LE(at + 24);
    const nameLen = cd.readUInt16LE(at + 28);
    const extraLen = cd.readUInt16LE(at + 30);
    const commentLen = cd.readUInt16LE(at + 32);
    let localOffset = cd.readUInt32LE(at + 42);
    const nameStart = at + 46;
    if (nameStart + nameLen + extraLen + commentLen > cd.length) throw new ZipError('Zip directory is damaged');
    // UTF-8 whether or not bit 11 says so: Info-ZIP writes UTF-8 names on
    // Linux without always setting it, and a CP437 name only shows oddly.
    const name = cd.toString('utf8', nameStart, nameStart + nameLen);
    // Zip64 extra field: only the fields saturated above are present.
    let e = nameStart + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = cd.readUInt16LE(e);
      const len = cd.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let p = e + 4;
        const end = Math.min(extraEnd, p + len);
        if (uncomp === 0xffffffff && p + 8 <= end) {
          uncomp = u64(cd, p);
          p += 8;
        }
        if (comp === 0xffffffff && p + 8 <= end) {
          comp = u64(cd, p);
          p += 8;
        }
        if (localOffset === 0xffffffff && p + 8 <= end) localOffset = u64(cd, p);
      }
      e += 4 + len;
    }
    at = extraEnd + commentLen;
    if (!safeEntryName(name) || !(limits.accept ?? acceptableEntryName)(name)) {
      if (!name.endsWith('/')) skipped++;
      continue;
    }
    const encrypted = (flags & 0x1) !== 0;
    const ratioBad = uncomp > limits.ratioFloorBytes && uncomp > comp * limits.maxRatio;
    // The compressed size is capped too (it is read into memory whole), and
    // a stored entry must be the size it says.
    const compBad = comp > limits.maxEntryBytes || (method === 0 && comp !== uncomp);
    const methodOk = method === 0 || method === 8 || (method === ZIP_METHOD_ZSTD && limits.zstd === true);
    if (encrypted || !methodOk || uncomp > limits.maxEntryBytes || compBad || ratioBad || localOffset >= size) {
      skipped++;
      continue;
    }
    totalBytes += uncomp;
    if (totalBytes > limits.maxTotalBytes) throw new ZipError('Zip would unpack too large');
    entries.push({ index: entries.length, name, method, compressedSize: comp, size: uncomp, crc, localOffset });
  }
  // Word files inside a zip are already compressed, so a real bulk zip
  // unpacks to about its own size. Far past that is a bomb.
  if (totalBytes > Math.max(size * (limits.maxArchiveRatio ?? MAX_ARCHIVE_RATIO), MIN_TOTAL_CAP)) throw new ZipError('Zip would unpack too large');
  // Entries never share or overlap their data: many directory entries
  // pointing at one stream would inflate the same bytes over and over.
  const byOffset = entries.map((x) => [x.localOffset, x.compressedSize] as const).sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < byOffset.length; i++) {
    const [prevAt, prevComp] = byOffset[i - 1]!;
    // A local header is at least 30 bytes, then the data.
    if (byOffset[i]![0] < prevAt + 30 + prevComp) throw new ZipError('Zip entries overlap');
  }
  return { entries, totalEntries: total, skipped, totalBytes };
}

const crc32: ((data: Uint8Array) => number) | null =
  typeof (zlib as { crc32?: unknown }).crc32 === 'function' ? (zlib as unknown as { crc32: (d: Uint8Array) => number }).crc32 : null;

/** An open zip for reading entries one at a time. */
export class ZipFile {
  private constructor(
    private readonly fh: fsp.FileHandle,
    readonly size: number,
    readonly directory: ZipDirectory,
  ) {}

  static async open(file: string, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<ZipFile> {
    const fh = await fsp.open(file, 'r');
    try {
      const size = (await fh.stat()).size;
      return new ZipFile(fh, size, await readDirectory(fh, size, limits));
    } catch (err) {
      await fh.close().catch(() => {});
      throw err;
    }
  }

  get entries(): readonly ZipEntry[] {
    return this.directory.entries;
  }

  /** The entry's stored (compressed) bytes, as they are in the file. */
  async readRaw(entry: ZipEntry): Promise<Buffer> {
    const head = await readAt(this.fh, entry.localOffset, 30);
    if (head.readUInt32LE(0) !== SIG_LOC) throw new ZipError('Zip entry header is damaged');
    const start = entry.localOffset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    if (start + entry.compressedSize > this.size) throw new ZipError('Zip entry out of range');
    return readAt(this.fh, start, entry.compressedSize);
  }

  /** The entry's bytes, inflated and checked. */
  async read(entry: ZipEntry): Promise<Uint8Array> {
    const raw = await this.readRaw(entry);
    let out: Buffer;
    if (entry.method === 0) {
      out = raw;
    } else {
      try {
        // Inflated on libuv's thread pool, so searches keep answering.
        const cap = { maxOutputLength: Math.max(1, entry.size) };
        out = await new Promise<Buffer>((resolve, reject) => {
          const done = (err: Error | null, buf: Buffer): void => (err ? reject(err) : resolve(buf));
          // A frame may not ask for a window past 16 MB (packs use 8 MB at
          // most), so a hostile pack cannot make each read allocate 128 MB.
          if (entry.method === ZIP_METHOD_ZSTD) zlib.zstdDecompress(raw, { ...cap, params: { [zlib.constants.ZSTD_d_windowLogMax]: 24 } }, done);
          else zlib.inflateRaw(raw, cap, done);
        });
      } catch {
        throw new ZipError('Zip entry could not be inflated');
      }
    }
    if (out.length !== entry.size) throw new ZipError('Zip entry size mismatch');
    if (crc32 && (crc32(out) >>> 0) !== entry.crc >>> 0) throw new ZipError('Zip entry checksum mismatch');
    return out;
  }

  async close(): Promise<void> {
    await this.fh.close().catch(() => {});
  }
}
