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
 * The work runs in a small worker (home-outline-worker.ts) when the host has
 * Worker, so a large file never stalls the home screen; hosts without Worker
 * (jsdom tests) run it inline.
 */

import { gunzipSync, unzipSync } from 'fflate';

export interface OutlineEntry {
  /** 1 pocket, 2 hat, 3 block. */
  level: 1 | 2 | 3;
  text: string;
}

/** More than the preview shows, so it can say "and n more". */
export const OUTLINE_MAX = 40;
/** Larger files get no preview (reading them is not cheap any more). */
export const OUTLINE_MAX_BYTES = 40 * 1024 * 1024;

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

function clean(text: string): string {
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

function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return XML_ENTITIES[e.toLowerCase()] ?? m;
  });
}

const HEADING_STYLE = /<w:pStyle\s+w:val="Heading([123])"\s*\/>/g;
const TEXT_RUN = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;

/** Headings of a Word `document.xml`: paragraphs styled Heading1-3. Scans
 *  from each heading style to the end of its paragraph only. */
export function outlineFromDocumentXml(xml: string, max = OUTLINE_MAX): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  HEADING_STYLE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while (out.length < max && (m = HEADING_STYLE.exec(xml)) !== null) {
    const end = xml.indexOf('</w:p>', HEADING_STYLE.lastIndex);
    if (end < 0) break;
    const body = xml.slice(HEADING_STYLE.lastIndex, end);
    let text = '';
    TEXT_RUN.lastIndex = 0;
    let t: RegExpExecArray | null;
    while ((t = TEXT_RUN.exec(body)) !== null) text += t[1];
    text = clean(decodeXml(text));
    if (text) out.push({ level: Number(m[1]) as 1 | 2 | 3, text });
    HEADING_STYLE.lastIndex = end;
  }
  return out;
}

/** The outline of a file's bytes, or null when it has none to show (a flow,
 *  an unreadable or oversized file). Never throws. */
export function extractOutline(bytes: Uint8Array, format: string): OutlineEntry[] | null {
  if (bytes.byteLength === 0 || bytes.byteLength > OUTLINE_MAX_BYTES) return null;
  try {
    if (format === 'docx') {
      const files = unzipSync(bytes, { filter: (f) => f.name === 'word/document.xml' });
      const xml = files['word/document.xml'];
      if (!xml) return null;
      return outlineFromDocumentXml(new TextDecoder().decode(xml));
    }
    if (format === 'cmir') {
      // Same container sniff as the native reader: gzip magic, else plain JSON.
      const raw =
        bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
          ? (unzipGzip(bytes) ?? new Uint8Array())
          : bytes;
      const parsed = JSON.parse(new TextDecoder().decode(raw)) as { doc?: unknown };
      return outlineFromDocJson(parsed?.doc);
    }
  } catch {
    return null;
  }
  return null;
}

function unzipGzip(bytes: Uint8Array): Uint8Array | null {
  try {
    return gunzipSync(bytes);
  } catch {
    return null;
  }
}

// ---- Off-thread client -----------------------------------------------------

type Reply = { id: number; outline: OutlineEntry[] | null };

let worker: Worker | null | undefined;
let nextId = 1;
const waiting = new Map<number, (outline: OutlineEntry[] | null) => void>();
/** A worker that does not answer in this long is retired; the caller gets null. */
const WORKER_TIMEOUT_MS = 10_000;

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    if (typeof Worker === 'undefined') throw new Error('no Worker');
    worker = new Worker(new URL('./home-outline-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent): void => {
      const msg = e.data as Reply;
      const done = waiting.get(msg?.id);
      if (!done) return;
      waiting.delete(msg.id);
      done(Array.isArray(msg.outline) ? msg.outline : null);
    };
    worker.onerror = (): void => retire();
    worker.onmessageerror = (): void => retire();
  } catch {
    worker = null;
  }
  return worker;
}

function retire(): void {
  for (const [, done] of waiting) done(null);
  waiting.clear();
  worker?.terminate();
  worker = undefined;
}

/** `extractOutline` in the worker when the host has one, inline otherwise.
 *  Resolves null on abort, failure or timeout; never rejects. */
export function extractOutlineOffThread(
  bytes: Uint8Array,
  format: string,
  signal?: AbortSignal,
): Promise<OutlineEntry[] | null> {
  if (signal?.aborted) return Promise.resolve(null);
  if (bytes.byteLength === 0 || bytes.byteLength > OUTLINE_MAX_BYTES) return Promise.resolve(null);
  const w = getWorker();
  if (!w) return Promise.resolve(extractOutline(bytes, format));
  return new Promise((resolve) => {
    const id = nextId++;
    let settled = false;
    const finish = (outline: OutlineEntry[] | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      waiting.delete(id);
      resolve(signal?.aborted ? null : outline);
    };
    const onAbort = (): void => finish(null);
    const timer = setTimeout(() => {
      finish(null);
      retire();
    }, WORKER_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort);
    waiting.set(id, finish);
    w.postMessage({ id, bytes, format });
  });
}
