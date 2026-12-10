/**
 * What "Cut to CardMirror" reads from a page: the selection (paragraph
 * breaks kept), a few paragraphs around it, and the head metadata the app
 * builds the cite from. Pure DOM: no chrome.* here, so it is tested with
 * jsdom (tests/extension/collect.test.ts). Nothing is summarized or
 * rewritten: the card body is the selection. The clean-up (shared
 * card-clean.ts) only marks junk and layout repairs; the raw text is kept
 * next to it and the side panel shows every edit so it can be undone.
 */

import { cleanRange, cleanText, type Cleaned } from '../../../src/shared/card-clean.js';

export interface CollectedPage {
  url: string;
  canonicalUrl: string;
  title: string;
  /** Raw head meta, in page order (repeated tags kept): citation_*, dc.*,
   *  og:*, article:*, twitter:* and a few others the cite reader knows;
   *  then the page's byline candidates as ["cm:byline", text] and the
   *  author-bio region as ["cm:bio", text] (the app's reader takes both). */
  meta: Array<[string, string]>;
  /** Raw JSON-LD script texts, size-capped. */
  jsonLd: string[];
  pageNumber: string;
  isPdf: boolean;
}

export interface CollectedSelection {
  /** The selection as read (raw: nothing removed). */
  text: string;
  before: string[];
  after: string[];
  /** The clean-up, every edit kept so the preview can show and undo it. */
  clean: Cleaned;
}

export interface Collected {
  page: CollectedPage;
  selection: CollectedSelection | null;
}

export const CONTEXT_PARAGRAPHS = 3;
const MAX_META = 400;
const MAX_TEXT = 100_000;
const MAX_CONTEXT_LEN = 20_000;

/** Head meta tags the app's cite reader understands (raw: all of each family). */
const META_NAME = /^(?:citation_|dc\.|dcterms\.|og:|article:|prism\.|bepress_|eprints\.|twitter:|author$|byl$|description$|date$|pubdate$|publish-date$|parsely-|sailthru\.date$|application-name$|datepublished$)/i;
const MAX_JSONLD = 10;
const MAX_JSONLD_LEN = 200_000;
const MAX_BYLINES = 20;
const MAX_BYLINE_LEN = 300;
const MAX_BIOS = 10;
const MAX_BIO_LEN = 1500;

const BLOCK = new Set([
  'P', 'DIV', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'TD', 'TH', 'DD', 'DT',
  'FIGCAPTION', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'MAIN', 'TR', 'TABLE', 'UL', 'OL', 'BODY',
]);
const PARA_SELECTOR = 'p, li, blockquote, h1, h2, h3, h4, h5, h6, pre, figcaption, dd';

const ws = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

function blockOf(node: Node | null): Element | null {
  let n: Node | null = node;
  while (n) {
    if (n.nodeType === 1 && BLOCK.has((n as Element).tagName)) return n as Element;
    n = n.parentNode;
  }
  return null;
}

function hidden(el: Element | null): boolean {
  for (let e = el; e; e = e.parentElement) {
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(e.tagName)) return true;
    if (e.hasAttribute('hidden') || e.getAttribute('aria-hidden') === 'true') return true;
  }
  return false;
}

/**
 * The range's text with a line break wherever the text moves to another
 * block (or at a <br>), so paragraphs stay paragraphs. Runs of spaces
 * inside a paragraph collapse as the browser shows them.
 */
export function rangeText(range: Range): string {
  const doc = range.startContainer.ownerDocument ?? (range.startContainer as Document);
  const root = range.commonAncestorContainer;
  const out: string[] = [];
  let lastBlock: Element | null = null;
  const pushText = (node: Text, from: number, to: number): void => {
    const t = (node.data.slice(from, to) ?? '').replace(/[ \t\r\n\f]+/g, ' ');
    if (!t) return;
    const b = blockOf(node);
    if (lastBlock && b !== lastBlock) out.push('\n');
    lastBlock = b;
    out.push(t);
  };
  if (root.nodeType === 3) {
    pushText(root as Text, range.startOffset, range.endOffset);
  } else {
    const walker = doc.createTreeWalker(root, 1 | 4);
    for (let n = walker.currentNode as Node | null; n; n = walker.nextNode()) {
      if (!range.intersectsNode(n)) continue;
      if (n.nodeType === 1) {
        if ((n as Element).tagName === 'BR') {
          out.push('\n');
          lastBlock = null;
        }
        continue;
      }
      if (hidden(n.parentElement)) continue;
      const text = n as Text;
      const from = n === range.startContainer ? range.startOffset : 0;
      const to = n === range.endContainer ? range.endOffset : text.data.length;
      pushText(text, from, to);
    }
  }
  return out
    .join('')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join('\n');
}

/** Paragraph-like elements in reading order, innermost only (a <li> holding
 *  <p>s gives the <p>s). */
function paragraphs(doc: Document): Element[] {
  const scope = doc.querySelector('article') ?? doc.querySelector('main') ?? doc.body;
  if (!scope) return [];
  const all = Array.from(scope.querySelectorAll(PARA_SELECTOR)).filter((e) => !hidden(e) && ws(e.textContent));
  return all.filter((e) => !all.some((o) => o !== e && e.contains(o)));
}

function containing(paras: Element[], node: Node): number {
  return paras.findIndex((p) => p === node || p.contains(node));
}

/** Up to `n` paragraphs before and after the selection (not the ones it touches). */
export function surrounding(doc: Document, range: Range, n = CONTEXT_PARAGRAPHS): { before: string[]; after: string[] } {
  const paras = paragraphs(doc);
  let first = containing(paras, range.startContainer);
  let last = containing(paras, range.endContainer);
  if (first < 0 || last < 0) {
    const touched = paras.map((p, i) => (range.intersectsNode(p) ? i : -1)).filter((i) => i >= 0);
    if (touched.length === 0) return { before: [], after: [] };
    first = first < 0 ? touched[0]! : first;
    last = last < 0 ? touched[touched.length - 1]! : last;
  }
  const clip = (e: Element): string => ws(e.textContent).slice(0, MAX_CONTEXT_LEN);
  return {
    before: paras.slice(Math.max(0, first - n), first).map(clip),
    after: paras.slice(last + 1, last + 1 + n).map(clip),
  };
}

function metaPairs(doc: Document): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const m of Array.from(doc.querySelectorAll('meta'))) {
    const name = (m.getAttribute('name') ?? m.getAttribute('property') ?? m.getAttribute('itemprop') ?? '').trim();
    const content = ws(m.getAttribute('content'));
    if (!name || !content || !META_NAME.test(name)) continue;
    out.push([name.slice(0, 200), content.slice(0, 5000)]);
    if (out.length >= MAX_META) break;
  }
  return out;
}

function jsonLd(doc: Document): string[] {
  const out: string[] = [];
  for (const s of Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))) {
    const t = (s.textContent ?? '').trim();
    if (!t || t.length > MAX_JSONLD_LEN) continue;
    out.push(t);
    if (out.length >= MAX_JSONLD) break;
  }
  return out;
}

const BYLINE_SELECTOR = [
  '[rel~="author"]', '[itemprop~="author"]', '.byline', '.by-line', '.author', '.author-name', '.article-author',
  '[class*="byline"]', '[class*="Byline"]', '[class*="author-name"]', '[class*="authorName"]', '[data-testid*="byline"]', 'address',
].join(', ');

/** Text of elements that look like bylines: short, unique, in page order. */
export function bylineCandidates(doc: Document): string[] {
  const out: string[] = [];
  for (const el of Array.from(doc.querySelectorAll(BYLINE_SELECTOR))) {
    if (hidden(el) || el.closest('nav, footer, aside')) continue;
    const t = ws(el.textContent);
    if (!t || t.length > MAX_BYLINE_LEN || out.includes(t)) continue;
    // An outer box that only repeats a candidate already taken adds nothing.
    out.push(t);
    if (out.length >= MAX_BYLINES) break;
  }
  return out;
}

const BIO_NAME = /^(?:bio|bios|biography|authorbio|contributor|contributors)$/;
const BIO_PAIR = /\b(?:author (?:bio|info|details|description)|about (?:the )?author)\b/;
/** "Mara Quill is a senior fellow at …": a sentence that describes a person. */
const BIO_TEXT = /\b(?:is|was|serves as)\s+(?:an?|the)\b.{0,160}\b(?:professor|fellow|editor|reporter|correspondent|director|author|writer|researcher|analyst|lecturer|scholar|journalist|economist|scientist|columnist|student|chair|president|member|associate)\b/i;

function tokens(el: Element): string[] {
  return `${el.getAttribute('class') ?? ''} ${el.getAttribute('id') ?? ''}`
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** A short author-bio region near the end of the article: boxes named like
 *  a bio, else the article's last paragraphs when they describe a person. */
export function authorBioRegion(doc: Document): string[] {
  const out: string[] = [];
  const add = (t: string): void => {
    const s = ws(t).slice(0, MAX_BIO_LEN);
    if (s && !out.includes(s) && !out.some((o) => o.includes(s)) && out.length < MAX_BIOS) out.push(s);
  };
  for (const el of Array.from(doc.querySelectorAll('div, section, aside, footer, p, span'))) {
    if (hidden(el)) continue;
    const tk = tokens(el);
    if (!tk.some((t) => BIO_NAME.test(t)) && !BIO_PAIR.test(tk.join(' '))) continue;
    const t = ws(el.textContent);
    // A long box is cut to the cap (its start names the author).
    if (t.length >= 20 && t.length <= MAX_BIO_LEN * 3) add(t);
  }
  if (out.length === 0) {
    const scope = doc.querySelector('article') ?? doc.querySelector('main') ?? doc.body;
    const ps = scope ? Array.from(scope.querySelectorAll('p')).filter((p) => !hidden(p) && ws(p.textContent)) : [];
    for (const p of ps.slice(-3)) {
      const t = ws(p.textContent);
      if (t.length <= 600 && BIO_TEXT.test(t)) add(t);
    }
  }
  return out;
}

const webUrl = (u: string): string => (/^https?:\/\//i.test(u) ? u.slice(0, 4096) : '');

/** Best effort: Chrome's PDF viewer writes #page=N only after navigation,
 *  so this is often empty and the side panel lets the user type the page. */
export function pageFromUrl(url: string): string {
  const m = /[#&]page=(\d{1,5})\b/i.exec(url);
  return m ? m[1]! : '';
}

export function collectPage(doc: Document, url: string): CollectedPage {
  const canonical = doc.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? '';
  let canonicalUrl = '';
  try {
    canonicalUrl = canonical ? webUrl(new URL(canonical, url).href) : '';
  } catch {
    canonicalUrl = '';
  }
  const isPdf = doc.contentType === 'application/pdf' || /\.pdf(?:$|[?#])/i.test(url);
  return {
    url: webUrl(url),
    canonicalUrl,
    title: ws(doc.title).slice(0, 1000),
    // The page's own tags (room kept for the byline and bio pairs), then
    // the bylines and bios as the reader's cm:byline / cm:bio pairs.
    meta: [
      ...metaPairs(doc).slice(0, MAX_META - MAX_BYLINES - MAX_BIOS),
      ...bylineCandidates(doc).map((b): [string, string] => ['cm:byline', b]),
      ...authorBioRegion(doc).map((b): [string, string] => ['cm:bio', b]),
    ],
    jsonLd: jsonLd(doc),
    pageNumber: isPdf ? pageFromUrl(url) : '',
    isPdf,
  };
}

export function collect(doc: Document, selection: Selection | null, url: string): Collected {
  const page = collectPage(doc, url);
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return { page, selection: null };
  const range = selection.getRangeAt(0);
  const text = rangeText(range).slice(0, MAX_TEXT);
  if (!text) return { page, selection: null };
  // Clean only what is sent: a huge selection is cut at the cap first.
  const clean = cleanRange(capRange(range, MAX_TEXT), { isPdf: page.isPdf });
  return { page, selection: { text, ...surrounding(doc, range), clean } };
}

/** `range`, ended once `max` characters of its text have gone by. */
export function capRange(range: Range, max: number): Range {
  const root = range.commonAncestorContainer;
  const doc = root.ownerDocument ?? (root as Document);
  const walker = doc.createTreeWalker(root, 4);
  let seen = 0;
  for (let n = root.nodeType === 3 ? root : walker.nextNode(); n; n = walker.nextNode()) {
    if (!range.intersectsNode(n)) continue;
    const t = n as Text;
    const from = t === range.startContainer ? range.startOffset : 0;
    const to = t === range.endContainer ? range.endOffset : t.data.length;
    if (seen + (to - from) > max) {
      const r = range.cloneRange();
      r.setEnd(t, from + (max - seen));
      return r;
    }
    seen += to - from;
    if (n === root) break;
  }
  return range;
}

/** A selection the page could not be read for (Chrome's PDF viewer): the
 *  context menu's text, cleaned as plain text. */
export function selectionFromText(text: string): CollectedSelection {
  const t = text.slice(0, MAX_TEXT);
  return { text: t, before: [], after: [], clean: cleanText(t) };
}
