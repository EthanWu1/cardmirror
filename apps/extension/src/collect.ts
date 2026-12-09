/**
 * What "Cut to CardMirror" reads from a page: the selection (paragraph
 * breaks kept), a few paragraphs around it, and the head metadata the app
 * builds the cite from. Pure DOM: no chrome.* here, so it is tested with
 * jsdom (tests/extension/collect.test.ts). Nothing is summarized, cut or
 * rewritten: the card body is exactly the selection.
 */

export interface CollectedPage {
  url: string;
  canonicalUrl: string;
  title: string;
  meta: Array<[string, string]>;
  jsonLd: string[];
  pageNumber: string;
  isPdf: boolean;
}

export interface CollectedSelection {
  text: string;
  before: string[];
  after: string[];
}

export interface Collected {
  page: CollectedPage;
  selection: CollectedSelection | null;
}

export const CONTEXT_PARAGRAPHS = 3;
const MAX_META = 400;
const MAX_TEXT = 100_000;
const MAX_CONTEXT_LEN = 20_000;

/** Head meta tags the app's cite reader understands. */
const META_NAME = /^(?:citation_|dc\.|dcterms\.|og:|article:|prism\.|bepress_|eprints\.|twitter:(?:title|site|creator)$|author$|byl$|description$|date$|pubdate$|publish-date$|parsely-|sailthru\.date$|application-name$|datepublished$)/i;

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
    if (!t || t.length > 200_000) continue;
    out.push(t);
    if (out.length >= 10) break;
  }
  return out;
}

const webUrl = (u: string): string => (/^https?:\/\//i.test(u) ? u.slice(0, 4096) : '');

/** Best effort: Chrome's PDF viewer writes #page=N only after navigation,
 *  so this is often empty and the popup lets the user type the page. */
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
    meta: metaPairs(doc),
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
  return { page, selection: { text, ...surrounding(doc, range) } };
}
