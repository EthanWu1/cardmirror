/**
 * The outline of a recent file, for the home screen's preview: just the
 * pocket / hat / block headings, read cheaply.
 *
 *   - .docx: only `word/document.xml` is inflated, and the XML is scanned
 *     for paragraphs styled Heading1-3 (Pocket / Hat / Block). No XML parse,
 *     no import, no card grouping. Legacy templates with other style names
 *     simply give no outline.
 *   - .cmir: gunzip + JSON.parse of the envelope, then the top-level
 *     pocket / hat / block nodes.
 *   - .cmflow and anything else: no outline.
 *
 * Inflating is streamed in small input chunks and stops as soon as the
 * output passes OUTLINE_MAX_INFLATED, so a small crafted zip / gzip cannot
 * balloon into gigabytes (a header's claimed size is not trusted).
 *
 * The work runs in a small worker (home-outline-worker.ts) when the host has
 * Worker, so a large file never stalls the home screen; hosts without Worker
 * (jsdom tests) run it inline.
 */

import { Gunzip, Unzip, UnzipInflate } from 'fflate';

export interface OutlineEntry {
  /** 1 pocket, 2 hat, 3 block. */
  level: 1 | 2 | 3;
  text: string;
}

/** More than the preview shows, so it can say "and n more". */
export const OUTLINE_MAX = 40;
/** Larger files get no preview (reading them is not cheap any more). */
export const OUTLINE_MAX_BYTES = 40 * 1024 * 1024;
/** Most bytes inflated for one outline; past this the file gets none. */
export const OUTLINE_MAX_INFLATED = 50 * 1024 * 1024;
/** Input fed to the inflater per step (bounds the output of one step). */
const INFLATE_STEP = 16 * 1024;

const LEVEL_OF_NODE: Record<string, 1 | 2 | 3> = { pocket: 1, hat: 2, block: 3 };

interface JsonNode {
  type?: unknown;
  text?: unknown;
  content?: unknown;
}

function nodeText(node: JsonNode): string {
  if (typeof node.text === 'string') return node.text;
  if (!Array.isArray(node.content)) return '';
  let out = '';
  for (const child of node.content as JsonNode[]) {
    if (child && typeof child === 'object') out += nodeText(child);
  }
  return out;
}

export function clean(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Headings of a ProseMirror doc JSON (the `.cmir` envelope's `doc`). */
export function outlineFromDocJson(doc: unknown, max = OUTLINE_MAX): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  const content = (doc as JsonNode | null)?.content;
  if (!Array.isArray(content)) return out;
  for (const node of content as JsonNode[]) {
    if (out.length >= max) break;
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') continue;
    const level = LEVEL_OF_NODE[node.type];
    if (!level) continue;
    const text = clean(nodeText(node));
    if (text) out.push({ level, text });
  }
  return out;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return XML_ENTITIES[e.toLowerCase()] ?? m;
  });
}

const HEADING_STYLE = /<w:pStyle\s+w:val=(["'])Heading([123])\1\s*\/>/g;
const TEXT_RUN = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;

/** Headings of a Word `document.xml`: paragraphs styled Heading1-3. Scans
 *  from each heading style to the end of its paragraph only. A style inside
 *  `<w:pPrChange>` (the old style of a tracked change) does not count. */
export function outlineFromDocumentXml(xml: string, max = OUTLINE_MAX): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  HEADING_STYLE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while (out.length < max && (m = HEADING_STYLE.exec(xml)) !== null) {
    const end = xml.indexOf('</w:p>', HEADING_STYLE.lastIndex);
    if (end < 0) break;
    const changeOpen = xml.lastIndexOf('<w:pPrChange', m.index);
    const inTrackedChange = changeOpen >= 0 && xml.lastIndexOf('</w:pPrChange>', m.index) < changeOpen;
    if (!inTrackedChange) {
      const body = xml.slice(HEADING_STYLE.lastIndex, end);
      let text = '';
      TEXT_RUN.lastIndex = 0;
      let t: RegExpExecArray | null;
      while ((t = TEXT_RUN.exec(body)) !== null) text += t[1];
      text = clean(decodeXml(text));
      if (text) out.push({ level: Number(m[2]) as 1 | 2 | 3, text });
    }
    HEADING_STYLE.lastIndex = end;
  }
  return out;
}

/** Joins inflated chunks; null once the total would pass the cap. */
class CappedSink {
  private chunks: Uint8Array[] = [];
  private total = 0;
  over = false;
  constructor(private readonly cap: number) {}
  add(chunk: Uint8Array): void {
    if (this.over) return;
    this.total += chunk.byteLength;
    if (this.total > this.cap) {
      this.over = true;
      this.chunks = [];
      return;
    }
    this.chunks.push(chunk);
  }
  bytes(): Uint8Array {
    const out = new Uint8Array(this.total);
    let at = 0;
    for (const c of this.chunks) {
      out.set(c, at);
      at += c.byteLength;
    }
    return out;
  }
}

/** Feed `bytes` to `push` in small steps, stopping once `stop()` says so. */
function feed(bytes: Uint8Array, push: (chunk: Uint8Array, final: boolean) => void, stop: () => boolean): void {
  for (let at = 0; at < bytes.byteLength && !stop(); at += INFLATE_STEP) {
    const end = Math.min(at + INFLATE_STEP, bytes.byteLength);
    push(bytes.subarray(at, end), end === bytes.byteLength);
  }
}

/** `word/document.xml` of a .docx, inflated under the cap, or null. */
export function readDocumentXml(bytes: Uint8Array, cap = OUTLINE_MAX_INFLATED): Uint8Array | null {
  const sink = new CappedSink(cap);
  let found = false;
  let done = false;
  let failed = false;
  const unzip = new Unzip((file) => {
    if (found || file.name !== 'word/document.xml') return;
    found = true;
    // A header that already admits a size over the cap is not worth starting.
    if (typeof file.originalSize === 'number' && file.originalSize > cap) {
      sink.over = true;
      return;
    }
    file.ondata = (err, chunk, final) => {
      if (err) {
        failed = true;
        return;
      }
      sink.add(chunk);
      if (sink.over) file.terminate();
      if (final) done = true;
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  feed(bytes, (c, f) => unzip.push(c, f), () => sink.over || failed || done);
  return found && done && !sink.over && !failed ? sink.bytes() : null;
}

/** The first `head` bytes of `word/document.xml` (all of it when shorter),
 *  or null when the zip has none or is broken. Inflating stops as soon as
 *  `head` bytes are out, so the rest of the document is never inflated;
 *  sizes claimed by the zip headers are not consulted at all. */
export function readDocumentXmlHead(bytes: Uint8Array, head: number): Uint8Array | null {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let found = false;
  let done = false;
  let full = false;
  let failed = false;
  const unzip = new Unzip((file) => {
    if (found || file.name !== 'word/document.xml') return;
    found = true;
    file.ondata = (err, chunk, final) => {
      if (err) {
        failed = true;
        return;
      }
      if (full) return;
      const take = Math.min(chunk.byteLength, head - total);
      if (take > 0) {
        chunks.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take));
        total += take;
      }
      if (total >= head) {
        full = true;
        file.terminate();
      }
      if (final) done = true;
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  feed(bytes, (c, f) => unzip.push(c, f), () => full || failed || done);
  if (!found || failed || !(done || full)) return null;
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** A gzip stream inflated under the cap, or null. */
export function gunzipCapped(bytes: Uint8Array, cap = OUTLINE_MAX_INFLATED): Uint8Array | null {
  const sink = new CappedSink(cap);
  let done = false;
  const gunzip = new Gunzip((chunk, final) => {
    sink.add(chunk);
    if (final) done = true;
  });
  feed(bytes, (c, f) => gunzip.push(c, f), () => sink.over);
  return done && !sink.over ? sink.bytes() : null;
}

/** The outline of a file's bytes: [] when it has no headings to show,
 *  null when it could not be read (oversized, broken, inflates past the
 *  cap, or not a document). Never throws. */
export function extractOutline(bytes: Uint8Array, format: string): OutlineEntry[] | null {
  if (bytes.byteLength === 0 || bytes.byteLength > OUTLINE_MAX_BYTES) return null;
  try {
    if (format === 'docx') {
      const xml = readDocumentXml(bytes);
      return xml ? outlineFromDocumentXml(new TextDecoder().decode(xml)) : null;
    }
    if (format === 'cmir') {
      // Same container sniff as the native reader: gzip magic, else plain JSON.
      const raw = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipCapped(bytes) : bytes;
      if (!raw) return null;
      const parsed = JSON.parse(new TextDecoder().decode(raw)) as { doc?: unknown };
      return outlineFromDocJson(parsed?.doc);
    }
  } catch {
    return null;
  }
  return null;
}

// ---- Off-thread client -----------------------------------------------------

/** What the worker is asked to do with the bytes. */
export type WorkerJob = 'outline' | 'preview';
/** Worker reply: `outline` for an outline job, `preview` for a preview job. */
export type WorkerReply = { id: number; outline?: unknown; preview?: unknown };

let worker: Worker | null | undefined;
/** Set when the worker failed to load or crashed: no more spawning (the
 *  preview just shows nothing) rather than a new failing worker per hover. */
let workerBroken = false;
let nextId = 1;
const waiting = new Map<number, (reply: WorkerReply | null) => void>();
/** A worker that does not answer in this long is retired; the caller gets null. */
const WORKER_TIMEOUT_MS = 10_000;

function getWorker(): Worker | null {
  if (workerBroken) return null;
  if (worker !== undefined) return worker;
  try {
    if (typeof Worker === 'undefined') throw new Error('no Worker');
    worker = new Worker(new URL('./home-outline-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent): void => {
      const msg = e.data as WorkerReply;
      const done = waiting.get(msg?.id);
      if (!done) return;
      waiting.delete(msg.id);
      done(msg);
    };
    worker.onerror = (): void => {
      workerBroken = true;
      retire();
    };
    worker.onmessageerror = (): void => retire();
  } catch {
    worker = null;
  }
  return worker;
}

/** Stop the worker (anything it was doing is dropped, waiters get null);
 *  the next request starts a fresh one. */
function retire(): void {
  const done = [...waiting.values()];
  waiting.clear();
  worker?.terminate();
  worker = undefined;
  for (const d of done) d(null);
}

/** True when `extractOutlineOffThread` has no worker and would run inline. */
export function outlineRunsInline(): boolean {
  return typeof Worker === 'undefined';
}

/** Run one job on the home worker. Resolves `read(reply)`, or null on
 *  abort, timeout or a broken worker. Hosts with no Worker at all (tests)
 *  run `inline` instead. Aborting a request the worker is still on stops
 *  that worker, so a queue of abandoned files never delays the next one.
 *  The bytes are transferred when the view owns its whole buffer: the
 *  caller must not reuse them. Never rejects. */
export function runHomeJob<T>(
  job: WorkerJob,
  bytes: Uint8Array,
  format: string,
  signal: AbortSignal | undefined,
  inline: () => T,
  read: (reply: WorkerReply) => T,
): Promise<T | null> {
  if (signal?.aborted) return Promise.resolve(null);
  if (outlineRunsInline()) return Promise.resolve(inline());
  const w = getWorker();
  if (!w) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = nextId++;
    let settled = false;
    const finish = (reply: WorkerReply | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      waiting.delete(id);
      resolve(signal?.aborted || !reply ? null : read(reply));
    };
    const onAbort = (): void => {
      const busy = waiting.has(id);
      finish(null);
      if (busy) retire();
    };
    const timer = setTimeout(() => {
      finish(null);
      retire();
    }, WORKER_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort);
    waiting.set(id, finish);
    // Transfer when the view owns its whole buffer; else send a copy.
    const own = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
    w.postMessage({ id, job, bytes: own, format }, [own.buffer]);
  });
}

/** `extractOutline` in the worker when the host has one, inline where the
 *  host has no Worker at all (tests). Resolves null on abort, timeout or a
 *  broken worker (worth retrying later); a file that cannot give an outline
 *  (broken, oversized, inflates past the cap) gives []. Never rejects. */
export function extractOutlineOffThread(
  bytes: Uint8Array,
  format: string,
  signal?: AbortSignal,
): Promise<OutlineEntry[] | null> {
  if (signal?.aborted) return Promise.resolve(null);
  if (bytes.byteLength === 0 || bytes.byteLength > OUTLINE_MAX_BYTES) return Promise.resolve([]);
  return runHomeJob<OutlineEntry[]>(
    'outline',
    bytes,
    format,
    signal,
    () => extractOutline(bytes, format) ?? [],
    (reply) => (Array.isArray(reply.outline) ? (reply.outline as OutlineEntry[]) : []),
  );
}
