/**
 * Card from URL / text: text out of a PDF, rebuilt into paragraphs.
 *
 * pdf.js (Mozilla, pdfjs-dist) reads the file. It is loaded lazily, on the
 * first PDF only, with its worker served from the app itself; nothing goes
 * online (no CMap / standard-font / wasm URLs are given, so pdf.js never
 * fetches them; text extraction does not need them for most papers).
 *
 * `reconstructParagraphs` is the pure part: text items with positions →
 * paragraphs. Per page it
 *   - skips rotated text (arXiv's side stamp, vertical margin notes);
 *   - detects a two-column layout and reads the left column, then the right
 *     (full-width lines above them — the title block — come first);
 *   - groups items into lines by baseline and joins them with spaces where
 *     the gap says so;
 *   - drops running headers / footers (a top- or bottom-band line repeated
 *     on many pages, digits ignored), page-number lines and margin line
 *     numbers;
 *   - breaks paragraphs on a larger line gap, a font-size change, an
 *     indented first line, or a short line ending a sentence; joins lines
 *     with line-end hyphenation repaired (article-text.ts `joinWrapped`);
 *   - carries a paragraph across a column or page break when it stops
 *     mid-sentence.
 */

import { cleanParagraph, joinWrapped } from './article-text.js';

export interface PdfTextItem {
  str: string;
  /** Left edge and baseline, PDF units (y grows upward). */
  x: number;
  y: number;
  w: number;
  /** Font size (glyph height). */
  h: number;
}

export interface PdfPageText {
  width: number;
  height: number;
  items: PdfTextItem[];
}

export interface PdfExtract {
  paragraphs: string[];
  /** Indices to leave unticked by default (the references section). */
  unchecked: number[];
  /** Document info dictionary (often empty or junk; a fallback only). */
  info: { title: string; author: string };
  /** Plain text of the first two pages (DOI / arXiv id sniffing). */
  headText: string;
  pages: number;
}

interface Line {
  text: string;
  x: number;
  xEnd: number;
  y: number;
  h: number;
  leadNum: boolean;
}

const median = (xs: number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};
const quantile = (xs: number[], q: number): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))]!;
};

const PAGE_NUMBER = /^(?:[-–—]\s*)?(?:page\s+)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?(?:\s*[-–—])?$/i;
const ENDS_SENTENCE = /[.!?:;"”’)\]]$/;
const repeatKey = (s: string): string => s.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();

/** Items → lines (one baseline band each), top to bottom. */
function buildLines(items: PdfTextItem[]): Line[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const bands: PdfTextItem[][] = [];
  let bandY = Number.NaN;
  let bandH = 0;
  for (const it of sorted) {
    const tol = Math.max(1, 0.5 * Math.max(it.h, bandH));
    if (bands.length > 0 && Math.abs(it.y - bandY) <= tol) {
      bands[bands.length - 1]!.push(it);
      bandH = Math.max(bandH, it.h);
    } else {
      bands.push([it]);
      bandY = it.y;
      bandH = it.h;
    }
  }
  const lines: Line[] = [];
  for (const band of bands) {
    band.sort((a, b) => a.x - b.x);
    const h = median(band.map((i) => i.h)) || 10;
    let text = '';
    let prevEnd = Number.NaN;
    let leadNum = false;
    band.forEach((it, i) => {
      const s = it.str;
      if (i === 0) {
        text = s;
      } else {
        const gap = it.x - prevEnd;
        const needSpace = gap > 0.15 * h && !/\s$/.test(text) && !/^\s/.test(s);
        if (i === 1 && /^\d{1,4}$/.test(text.trim()) && gap > 0.8 * h) leadNum = true;
        text += needSpace ? ` ${s}` : s;
      }
      prevEnd = Math.max(Number.isNaN(prevEnd) ? -Infinity : prevEnd, it.x + it.w);
    });
    const t = text.replace(/\s+/g, ' ').trim();
    if (!t) continue;
    lines.push({ text: t, x: band[0]!.x, xEnd: prevEnd, y: band[0]!.y, h, leadNum });
  }
  return lines;
}

/** Split a page's items into reading-order groups (columns). */
function readingGroups(page: PdfPageText): PdfTextItem[][] {
  const mid = page.width / 2;
  const left: PdfTextItem[] = [];
  const right: PdfTextItem[] = [];
  const full: PdfTextItem[] = [];
  let lc = 0;
  let rc = 0;
  let fc = 0;
  for (const it of page.items) {
    const n = it.str.trim().length;
    if (it.x < mid - 4 && it.x + it.w > mid + 4) {
      full.push(it);
      fc += n;
    } else if (it.x + it.w / 2 < mid) {
      left.push(it);
      lc += n;
    } else {
      right.push(it);
      rc += n;
    }
  }
  const total = lc + rc + fc || 1;
  const twoCol = lc / total >= 0.2 && rc / total >= 0.2 && fc / total < 0.25 && left.length >= 8 && right.length >= 8;
  if (!twoCol) return [page.items];
  // Full-width lines above the columns (title block) first, the rest after.
  let colTop = -Infinity;
  for (const i of left) if (i.y > colTop) colTop = i.y;
  for (const i of right) if (i.y > colTop) colTop = i.y;
  const top = full.filter((i) => i.y > colTop);
  const bottom = full.filter((i) => i.y <= colTop);
  return [top, left, right, bottom].filter((g) => g.length > 0);
}

/** Positioned text of every page → clean paragraphs. */
export function reconstructParagraphs(pages: readonly PdfPageText[]): string[] {
  // Pass 1: lines per group per page, with each line's page-relative band.
  const pageGroups: Array<Array<Line[]>> = pages.map((p) => readingGroups(p).map(buildLines));

  // Running headers / footers: top/bottom-band lines repeated on many pages.
  const bandKeyPages = new Map<string, Set<number>>();
  pages.forEach((p, pi) => {
    for (const g of pageGroups[pi]!) {
      for (const l of g) {
        if (l.y < p.height * 0.92 && l.y > p.height * 0.08) continue;
        if (l.text.length > 160) continue;
        const k = repeatKey(l.text);
        if (!bandKeyPages.has(k)) bandKeyPages.set(k, new Set());
        bandKeyPages.get(k)!.add(pi);
      }
    }
  });
  const minRepeat = Math.max(2, Math.ceil(pages.length * 0.4));
  const furniture = (l: Line, p: PdfPageText): boolean => {
    if (PAGE_NUMBER.test(l.text)) return true;
    const inBand = l.y >= p.height * 0.92 || l.y <= p.height * 0.08;
    return inBand && pages.length >= 2 && (bandKeyPages.get(repeatKey(l.text))?.size ?? 0) >= minRepeat;
  };

  const paras: string[] = [];
  let cur = '';
  let curH = 0;
  const flush = (): void => {
    const p = cleanParagraph(cur);
    if (p && !/^\d{1,4}$/.test(p)) paras.push(p);
    cur = '';
  };

  pages.forEach((p, pi) => {
    for (const rawLines of pageGroups[pi]!) {
      let lines = rawLines.filter((l) => !furniture(l, p));
      // Margin line numbers (legal / draft papers): most lines start with a lone number.
      if (lines.length >= 5 && lines.filter((l) => l.leadNum).length / lines.length >= 0.4) {
        lines = lines.map((l) => (l.leadNum ? { ...l, text: l.text.replace(/^\d{1,4}\s+/, '') } : l));
      }
      if (lines.length === 0) continue;
      const gaps: number[] = [];
      for (let i = 1; i < lines.length; i++) {
        const d = lines[i - 1]!.y - lines[i]!.y;
        if (d > 0 && d < 3 * lines[i]!.h) gaps.push(d);
      }
      const gapMed = median(gaps) || 1.2 * median(lines.map((l) => l.h));
      const colLeft = quantile(lines.map((l) => l.x), 0.2);
      const colRight = quantile(lines.map((l) => l.xEnd), 0.9);
      lines.forEach((l, i) => {
        if (i === 0) {
          // A new column or page: carry on only a paragraph cut mid-sentence, same type size.
          if (cur && (ENDS_SENTENCE.test(cur) || Math.abs(l.h - curH) > 0.15 * curH || l.x > colLeft + 0.8 * l.h)) flush();
        } else {
          const prev = lines[i - 1]!;
          const gap = prev.y - l.y;
          const bigGap = gap > gapMed * 1.45 || gap < 0;
          const sizeChange = Math.abs(l.h - prev.h) > 0.15 * Math.max(l.h, prev.h);
          const indented = l.x > colLeft + 0.8 * l.h && prev.x <= colLeft + 0.8 * prev.h;
          const shortEnd = prev.xEnd < colRight - 2.5 * prev.h && ENDS_SENTENCE.test(prev.text);
          const veryShort = prev.xEnd - prev.x < (colRight - colLeft) * 0.5 && !/[-,]$/.test(prev.text);
          if (bigGap || sizeChange || indented || shortEnd || veryShort) flush();
        }
        cur = cur ? joinWrapped(cur, l.text) : l.text;
        curH = l.h;
      });
    }
  });
  flush();
  return paras;
}

/** Paragraphs from a "References" / "Bibliography" heading on: unticked by default. */
export function referenceTail(paragraphs: readonly string[]): number[] {
  const at = paragraphs.findIndex((p, i) => i > 2 && /^(?:\d+\.?\s*)?(?:references(?: and notes)?|bibliography|works cited|literature cited|notes and references)$/i.test(p.trim()));
  if (at < 0) return [];
  return paragraphs.map((_p, i) => i).filter((i) => i >= at);
}

// ---------------------------------------------------------------- pdf.js

/** The slice of pdf.js used here (typed loosely so tests can inject a loader). */
export interface PdfJsLike {
  getDocument(src: Record<string, unknown>): { promise: Promise<PdfDocLike>; destroy?: () => Promise<void> };
}
interface PdfDocLike {
  numPages: number;
  getPage(n: number): Promise<{
    getViewport(o: { scale: number }): { width: number; height: number };
    getTextContent(): Promise<{ items: unknown[] }>;
    cleanup?: () => void;
  }>;
  getMetadata?(): Promise<{ info?: unknown }>;
  destroy?(): Promise<void>;
}

export const MAX_PDF_PAGES = 300;
/** The whole read (load + every page) gets this long. */
export const PDF_READ_MS = 60_000;
const MAX_ITEMS = 400_000;

let pdfjsPromise: Promise<PdfJsLike> | null = null;

/** pdf.js, loaded once, worker from the app's own files. */
export function loadPdfJs(): Promise<PdfJsLike> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const [lib, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
      lib.GlobalWorkerOptions.workerSrc = worker.default;
      return lib as unknown as PdfJsLike;
    })();
    pdfjsPromise.catch(() => {
      pdfjsPromise = null;
    });
  }
  return pdfjsPromise;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 400) : '');

/** Read a PDF's text. Throws a plain-language Error when it cannot be read. */
export async function extractPdfText(bytes: Uint8Array, opts: { pdfjs?: PdfJsLike; timeoutMs?: number } = {}): Promise<PdfExtract> {
  const lib = opts.pdfjs ?? (await loadPdfJs());
  // pdf.js may transfer (detach) the buffer it is given: pass a copy.
  const task = lib.getDocument({
    data: bytes.slice(),
    disableFontFace: true,
    // Never compile font programs with eval/new Function (CVE-2024-4367 class).
    isEvalSupported: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    useWasm: false,
    enableXfa: false,
    disableAutoFetch: true,
    disableStream: true,
    stopAtErrors: false,
    verbosity: 0,
  });
  // A pathological file must not leave the dialog busy forever.
  const deadline = Date.now() + (opts.timeoutMs ?? PDF_READ_MS);
  const tooLong = new Error('Reading this PDF took too long. Open it, copy the text, and paste it here.');
  const within = <T>(p: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = new Promise<never>((_r, rej) => {
      timer = setTimeout(() => rej(tooLong), Math.max(0, deadline - Date.now()));
    });
    return Promise.race([p, stop]).finally(() => clearTimeout(timer));
  };
  let doc: PdfDocLike;
  try {
    doc = await within(task.promise);
  } catch (err) {
    void Promise.resolve(task.destroy?.()).catch(() => {});
    if (err === tooLong) throw err;
    const name = (err as { name?: string } | null)?.name ?? '';
    if (name === 'PasswordException') throw new Error('This PDF is password-protected. Open it, copy the text, and paste it here.');
    throw new Error('This file could not be read as a PDF.');
  }
  try {
    const pages: PdfPageText[] = [];
    let items = 0;
    const n = Math.min(doc.numPages, MAX_PDF_PAGES);
    for (let i = 1; i <= n && items < MAX_ITEMS; i++) {
      const page = await within(doc.getPage(i));
      const vp = page.getViewport({ scale: 1 });
      const content = await within(page.getTextContent());
      const out: PdfTextItem[] = [];
      for (const raw of content.items) {
        const it = raw as { str?: unknown; transform?: unknown; width?: unknown; height?: unknown };
        if (typeof it.str !== 'string' || !it.str || !Array.isArray(it.transform)) continue;
        const [a, b, , d, e, f] = it.transform as number[];
        // Rotated text (side stamps, vertical notes) is not body text.
        if (Math.abs(b ?? 0) > Math.abs(a ?? 1) * 0.1) continue;
        const h = Math.abs(typeof it.height === 'number' && it.height > 0 ? it.height : (d ?? a ?? 10));
        out.push({ str: it.str, x: e ?? 0, y: f ?? 0, w: typeof it.width === 'number' ? it.width : 0, h: h || 10 });
      }
      items += out.length;
      pages.push({ width: vp.width, height: vp.height, items: out });
      page.cleanup?.();
    }
    const paragraphs = reconstructParagraphs(pages);
    let info = { title: '', author: '' };
    try {
      const m = await doc.getMetadata?.();
      const i = (m?.info ?? {}) as Record<string, unknown>;
      info = { title: str(i['Title']), author: str(i['Author']) };
    } catch {
      /* no info dictionary */
    }
    const headText = pages
      .slice(0, 2)
      .map((p) => p.items.map((i) => i.str).join(' '))
      .join(' ')
      .slice(0, 20_000);
    if (paragraphs.length === 0) {
      throw new Error('This PDF has no text layer (it is probably a scan). Copy the text from a reader with OCR and paste it here.');
    }
    return { paragraphs, unchecked: referenceTail(paragraphs), info, headText, pages: doc.numPages };
  } finally {
    void Promise.resolve(task.destroy?.() ?? (typeof doc.destroy === 'function' ? doc.destroy() : undefined)).catch(() => {});
  }
}
