/**
 * The start of a recent file, for the home screen's preview cards: the
 * first PREVIEW_BLOCKS paragraphs with their debate style (pocket / hat /
 * block / tag / analytic / undertag / cite / body) and the marks a
 * thumbnail draws (cite, underline, emphasis, bold, highlight), text cut
 * short. Read cheaply, like the outline (home-outline.ts):
 *
 *   - .docx: only the first PREVIEW_DOCX_HEAD bytes of `word/document.xml`
 *     are inflated (the rest never is), then scanned with regexes. No XML
 *     parse, no import.
 *   - .cmir: gunzip under OUTLINE_MAX_INFLATED + JSON.parse of the
 *     envelope, then the first textblocks of the doc (cards and analytic
 *     units are opened).
 *   - .cmflow: the first sheet's first columns (speech names) and a few
 *     entries from each.
 *
 * Files over OUTLINE_MAX_BYTES, broken files and other formats give
 * `{ kind: 'none' }`. Never throws. Runs in the home worker
 * (home-outline-worker.ts) via `extractPreviewOffThread`.
 */

import {
  clean,
  decodeXml,
  gunzipCapped,
  readDocumentXmlHead,
  runHomeJob,
  OUTLINE_MAX_BYTES,
} from './home-outline.js';

export type PreviewKind = 'pocket' | 'hat' | 'block' | 'tag' | 'analytic' | 'undertag' | 'cite' | 'body';

export interface PreviewRun {
  text: string;
  cite?: true;
  u?: true;
  em?: true;
  b?: true;
  /** OOXML highlight color name (yellow, green, cyan...). */
  hl?: string;
}

export interface PreviewBlock {
  kind: PreviewKind;
  runs: PreviewRun[];
}

export interface FlowColumnPreview {
  label: string;
  entries: string[];
}

export type FilePreview =
  | { kind: 'doc'; blocks: PreviewBlock[] }
  | { kind: 'flow'; title: string; side: 'aff' | 'neg' | null; columns: FlowColumnPreview[] }
  /** Read, but nothing to draw (broken, oversized, unknown format). */
  | { kind: 'none' };

/** Paragraphs kept: more than any thumbnail shows. */
export const PREVIEW_BLOCKS = 40;
/** Characters kept per paragraph. */
export const PREVIEW_BLOCK_CHARS = 240;
/** Bytes of `word/document.xml` inflated for a preview. */
export const PREVIEW_DOCX_HEAD = 1024 * 1024;
/** Flow columns, entries per column, characters per entry. */
export const PREVIEW_FLOW_COLUMNS = 5;
export const PREVIEW_FLOW_ENTRIES = 6;
const FLOW_ENTRY_CHARS = 60;
const FLOW_ROWS_SCANNED = 200;

type Marks = Omit<PreviewRun, 'text'>;

/** Collects one paragraph's runs: whitespace folded, adjacent runs with the
 *  same marks merged, cut at PREVIEW_BLOCK_CHARS. */
class BlockBuilder {
  runs: PreviewRun[] = [];
  private chars = 0;
  private lastSpace = true;

  add(raw: string, marks: Marks): void {
    if (this.chars >= PREVIEW_BLOCK_CHARS) return;
    let text = raw.replace(/\s+/g, ' ');
    if (this.lastSpace) text = text.replace(/^ /, '');
    if (!text) return;
    text = text.slice(0, PREVIEW_BLOCK_CHARS - this.chars);
    this.chars += text.length;
    this.lastSpace = text.endsWith(' ');
    const last = this.runs[this.runs.length - 1];
    if (last && sameMarks(last, marks)) last.text += text;
    else this.runs.push({ text, ...marks });
  }

  finish(kind: PreviewKind): PreviewBlock | null {
    const last = this.runs[this.runs.length - 1];
    if (last) last.text = last.text.replace(/ $/, '');
    const runs = this.runs.filter((r) => r.text !== '');
    return runs.length ? { kind, runs } : null;
  }
}

function sameMarks(a: Marks, b: Marks): boolean {
  return a.cite === b.cite && a.u === b.u && a.em === b.em && a.b === b.b && a.hl === b.hl;
}

// ---- .cmir ------------------------------------------------------------------

const KIND_OF_NODE: Record<string, PreviewKind> = {
  pocket: 'pocket',
  hat: 'hat',
  block: 'block',
  tag: 'tag',
  analytic: 'analytic',
  undertag: 'undertag',
  cite_paragraph: 'cite',
  card_body: 'body',
  paragraph: 'body',
};
const CONTAINERS = new Set(['card', 'analytic_unit']);

interface JsonNode {
  type?: unknown;
  text?: unknown;
  content?: unknown;
  marks?: unknown;
}

function marksOfJson(marks: unknown): Marks {
  const out: Marks = {};
  if (!Array.isArray(marks)) return out;
  for (const m of marks as Array<{ type?: unknown; attrs?: { color?: unknown } }>) {
    switch (m?.type) {
      case 'cite_mark':
        out.cite = true;
        break;
      case 'underline_mark':
      case 'underline_direct':
        out.u = true;
        break;
      case 'emphasis_mark':
        out.em = true;
        break;
      case 'bold':
        out.b = true;
        break;
      case 'highlight': {
        const color = typeof m.attrs?.color === 'string' ? m.attrs.color : 'yellow';
        if (color !== 'none') out.hl = color;
        break;
      }
    }
  }
  return out;
}

function addInline(builder: BlockBuilder, content: unknown): void {
  if (!Array.isArray(content)) return;
  for (const child of content as JsonNode[]) {
    if (!child || typeof child !== 'object') continue;
    if (child.type === 'text' && typeof child.text === 'string') builder.add(child.text, marksOfJson(child.marks));
    else if (child.type === 'hard_break') builder.add(' ', {});
  }
}

/** First textblocks of a ProseMirror doc JSON (the `.cmir` envelope's `doc`). */
export function previewFromDocJson(doc: unknown, max = PREVIEW_BLOCKS): PreviewBlock[] {
  const out: PreviewBlock[] = [];
  const visit = (content: unknown): void => {
    if (!Array.isArray(content)) return;
    for (const node of content as JsonNode[]) {
      if (out.length >= max) return;
      if (!node || typeof node !== 'object' || typeof node.type !== 'string') continue;
      if (CONTAINERS.has(node.type)) {
        visit(node.content);
        continue;
      }
      const kind = KIND_OF_NODE[node.type];
      if (!kind) continue;
      const builder = new BlockBuilder();
      addInline(builder, node.content);
      const block = builder.finish(kind);
      if (block) out.push(block);
    }
  };
  visit((doc as JsonNode | null)?.content);
  return out;
}

// ---- .docx ------------------------------------------------------------------

const KIND_OF_PSTYLE: Record<string, PreviewKind> = {
  Heading1: 'pocket',
  Heading2: 'hat',
  Heading3: 'block',
  Heading4: 'tag',
  Analytic: 'analytic',
  Undertag: 'undertag',
};
const PARAGRAPH = /<w:p(?=[\s>])[^>]*>([\s\S]*?)<\/w:p>/g;
const RUN = /<w:r(?=[\s>])[^>]*>([\s\S]*?)<\/w:r>/g;
const P_STYLE = /<w:pStyle\s+w:val=(["'])([^"']*)\1/;
const R_PROPS = /<w:rPr(?:\s[^>]*)?>([\s\S]*?)<\/w:rPr>/;
const R_STYLE = /<w:rStyle\s+w:val=(["'])([^"']*)\1/;
const U = /<w:u\s[^>]*w:val=(["'])([^"']*)\1/;
const U_BARE = /<w:u\s*\/>/;
const HIGHLIGHT = /<w:highlight\s+w:val=(["'])([^"']*)\1/;
const BOLD = /<w:b(?:\s+w:val=(["'])([^"']*)\1)?\s*\/>/;
const RUN_TEXT = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(?:tab|br|cr)(?:\s[^>]*)?\/>/g;
const P_PR_CHANGE = /<w:pPrChange[\s\S]*?<\/w:pPrChange>/g;
const R_PR_CHANGE = /<w:rPrChange[\s\S]*?<\/w:rPrChange>/g;

function marksOfRunProps(rPr: string): Marks {
  const out: Marks = {};
  const style = R_STYLE.exec(rPr)?.[2];
  if (style === 'Style13ptBold' || style === 'Cite') out.cite = true;
  else if (style === 'StyleUnderline' || style === 'Underline') out.u = true;
  else if (style === 'Emphasis') out.em = true;
  const u = U.exec(rPr)?.[2];
  if ((u !== undefined && u !== 'none') || U_BARE.test(rPr)) {
    if (!out.cite && !out.em) out.u = true;
  }
  const hl = HIGHLIGHT.exec(rPr)?.[2];
  if (hl && hl !== 'none') out.hl = hl;
  const b = BOLD.exec(rPr);
  if (b && b[2] !== '0' && b[2] !== 'false' && b[2] !== 'off') out.b = true;
  return out;
}

/** First paragraphs of a Word `document.xml` (or the first part of one: a
 *  paragraph cut off at the end is skipped). A style inside a tracked change
 *  (`<w:pPrChange>` / `<w:rPrChange>`) is the old one and does not count;
 *  deleted text (`<w:delText>`) is not shown. */
export function previewFromDocumentXml(xml: string, max = PREVIEW_BLOCKS): PreviewBlock[] {
  const out: PreviewBlock[] = [];
  // Scan only up to the last closed paragraph: an opening tag with no
  // close after it would make the lazy match rescan to the end each time.
  const end = xml.lastIndexOf('</w:p>');
  if (end < 0) return out;
  const head = xml.slice(0, end + 6);
  PARAGRAPH.lastIndex = 0;
  let p: RegExpExecArray | null;
  while (out.length < max && (p = PARAGRAPH.exec(head)) !== null) {
    // A tracked change holds its own (old) <w:pPr> / <w:rPr>: drop those
    // first, or the first closing tag found would be the old one's.
    const body = p[1]!.replace(P_PR_CHANGE, '').replace(R_PR_CHANGE, '');
    const pPrEnd = body.indexOf('</w:pPr>');
    const pPr = pPrEnd >= 0 ? body.slice(0, pPrEnd) : '';
    const style = P_STYLE.exec(pPr)?.[2] ?? '';
    const builder = new BlockBuilder();
    let anyCite = false;
    RUN.lastIndex = 0;
    let r: RegExpExecArray | null;
    while ((r = RUN.exec(body)) !== null) {
      let run = r[1]!;
      let marks: Marks = {};
      const props = R_PROPS.exec(run);
      if (props) {
        marks = marksOfRunProps(props[1]!);
        run = run.slice(0, props.index) + run.slice(props.index + props[0].length);
      }
      RUN_TEXT.lastIndex = 0;
      let t: RegExpExecArray | null;
      let text = '';
      while ((t = RUN_TEXT.exec(run)) !== null) text += t[1] !== undefined ? decodeXml(t[1]) : ' ';
      if (text && marks.cite) anyCite = true;
      builder.add(text, marks);
    }
    const kind: PreviewKind = KIND_OF_PSTYLE[style] ?? (anyCite ? 'cite' : 'body');
    const block = builder.finish(kind);
    if (block) out.push(block);
  }
  return out;
}

// ---- .cmflow ------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function cut(text: string, n: number): string {
  const c = clean(text);
  return c.length > n ? `${c.slice(0, n - 1)}…` : c;
}

/** The first sheet of a Flow file's JSON (a CardMirror wrapper or a plain
 *  Flowline round): its first columns and a few entries from each. */
export function previewFromFlowJson(parsed: unknown): FilePreview {
  if (!isRecord(parsed)) return { kind: 'none' };
  const round = isRecord(parsed.round) ? parsed.round : parsed;
  const flows = Array.isArray(round.flows) ? round.flows : null;
  if (!flows) return { kind: 'none' };
  const sheet = flows.find(isRecord);
  if (!sheet) return { kind: 'flow', title: '', side: null, columns: [] };
  const cols = Array.isArray(sheet.columns) ? sheet.columns.slice(0, PREVIEW_FLOW_COLUMNS) : [];
  const rows = Array.isArray(sheet.rows) ? sheet.rows.slice(0, FLOW_ROWS_SCANNED) : [];
  const columns: FlowColumnPreview[] = cols.map((c, i) => {
    const entries: string[] = [];
    for (const row of rows) {
      if (entries.length >= PREVIEW_FLOW_ENTRIES) break;
      const cell: unknown = Array.isArray(row) ? row[i] : null;
      const text = isRecord(cell) && typeof cell.text === 'string' ? cut(cell.text, FLOW_ENTRY_CHARS) : '';
      if (text) entries.push(text);
    }
    const label = isRecord(c) && typeof c.label === 'string' ? cut(c.label, 24) : '';
    return { label, entries };
  });
  const side = sheet.side === 'aff' || sheet.side === 'neg' ? sheet.side : null;
  return { kind: 'flow', title: typeof sheet.title === 'string' ? cut(sheet.title, 60) : '', side, columns };
}

// ---- Entry points ---------------------------------------------------------------

function parseJsonBytes(bytes: Uint8Array): unknown {
  // TextDecoder drops a UTF-8 BOM.
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** The preview of a file's bytes. Never throws: anything unreadable gives
 *  `{ kind: 'none' }`. */
export function extractPreview(bytes: Uint8Array, format: string): FilePreview {
  if (bytes.byteLength === 0 || bytes.byteLength > OUTLINE_MAX_BYTES) return { kind: 'none' };
  try {
    if (format === 'docx') {
      const xml = readDocumentXmlHead(bytes, PREVIEW_DOCX_HEAD);
      return xml ? { kind: 'doc', blocks: previewFromDocumentXml(new TextDecoder().decode(xml)) } : { kind: 'none' };
    }
    if (format === 'cmir') {
      const raw = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipCapped(bytes) : bytes;
      if (!raw) return { kind: 'none' };
      const parsed = parseJsonBytes(raw) as { doc?: unknown } | null;
      return { kind: 'doc', blocks: previewFromDocJson(parsed?.doc) };
    }
    if (format === 'cmflow') {
      return previewFromFlowJson(parseJsonBytes(bytes));
    }
  } catch {
    return { kind: 'none' };
  }
  return { kind: 'none' };
}

function isPreview(v: unknown): v is FilePreview {
  return isRecord(v) && (v.kind === 'doc' || v.kind === 'flow' || v.kind === 'none');
}

/** `extractPreview` in the home worker (inline where the host has no
 *  Worker). Resolves null on abort, timeout or a broken worker (worth
 *  retrying later), `{ kind: 'none' }` for a file with nothing to draw.
 *  The bytes are transferred: the caller must not reuse them. */
export function extractPreviewOffThread(
  bytes: Uint8Array,
  format: string,
  signal?: AbortSignal,
): Promise<FilePreview | null> {
  if (signal?.aborted) return Promise.resolve(null);
  if (bytes.byteLength === 0 || bytes.byteLength > OUTLINE_MAX_BYTES) return Promise.resolve({ kind: 'none' });
  return runHomeJob<FilePreview>(
    'preview',
    bytes,
    format,
    signal,
    () => extractPreview(bytes, format),
    (reply) => (isPreview(reply.preview) ? reply.preview : { kind: 'none' }),
  );
}
