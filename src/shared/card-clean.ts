/**
 * Card clean-up: take junk out of a selection before it becomes a card body.
 *
 * Shared by the browser extension (content script, on the live page DOM)
 * and, later, the app's Card from URL paste box (plain or PDF text). Pure:
 * no chrome.*, no app imports, no network, no model.
 *
 * The rule the whole module keeps: the body stays the user's selection.
 * Clean-up only REMOVES junk (ads, promo and related boxes, share bars,
 * image credits, overlays, interrupting headings, footnote markers and
 * notes, page headers and numbers) and repairs layout (lines broken
 * mid-sentence, words hyphenated across a line, runs of spaces). It never
 * rewrites or reorders words. Figures and tables become the team guide's
 * "<<Figure N Omitted>>" (as Card from URL writes them), or their caption.
 *
 * Every change is an edit with an id, kept next to the original text
 * (`Cleaned.segs`), so the preview can show each one and the user can
 * restore it: `renderClean(c, options, restored)` writes the body.
 */

export type CleanKind =
  | 'ad'
  | 'promo'
  | 'related'
  | 'newsletter'
  | 'share'
  | 'credit'
  | 'overlay'
  | 'box'
  | 'heading'
  | 'footnote'
  | 'notes'
  | 'figure'
  | 'table'
  | 'linebreak'
  | 'hyphen'
  | 'space'
  | 'pageheader'
  | 'pagenumber';

export type CleanGroup = 'junk' | 'heading' | 'footnote' | 'figure' | 'repair';

export const KIND_GROUP: Record<CleanKind, CleanGroup> = {
  ad: 'junk',
  promo: 'junk',
  related: 'junk',
  newsletter: 'junk',
  share: 'junk',
  credit: 'junk',
  overlay: 'junk',
  box: 'junk',
  pageheader: 'junk',
  pagenumber: 'junk',
  heading: 'heading',
  footnote: 'footnote',
  notes: 'footnote',
  figure: 'figure',
  table: 'figure',
  linebreak: 'repair',
  hyphen: 'repair',
  space: 'repair',
};

/** One change: `to` replaces the original text when it is in force; a
 *  figure has `alt` (its caption) for Figures: Include. */
export interface CleanEdit {
  id: number;
  kind: CleanKind;
  to: string;
  alt?: string;
}

/** A piece of the original text, with the edit that applies to it, if any.
 *  Joining every `t` gives the original back. */
export interface CleanSeg {
  t: string;
  e?: CleanEdit;
}

export interface Cleaned {
  segs: CleanSeg[];
}

export interface CleanOptions {
  /** Clean up at all. */
  enabled: boolean;
  /** Keep interrupting headings as their own paragraphs. */
  keepHeadings: boolean;
  /** Figures and tables: the omitted marker, or the caption text. */
  figures: 'omit' | 'include';
  /** Keep footnote markers and footnote text. */
  keepFootnotes: boolean;
}

export const DEFAULT_CLEAN_OPTIONS: CleanOptions = { enabled: true, keepHeadings: false, figures: 'omit', keepFootnotes: false };

const NONE: ReadonlySet<number> = new Set();

/** Whether `e` is in force under these options (and not restored). */
export function isActive(e: CleanEdit, o: CleanOptions, restored: ReadonlySet<number> = NONE): boolean {
  if (!o.enabled || restored.has(e.id)) return false;
  const g = KIND_GROUP[e.kind];
  if (g === 'heading' && o.keepHeadings) return false;
  if (g === 'footnote' && o.keepFootnotes) return false;
  return true;
}

/** What an in-force edit writes. */
function editOut(e: CleanEdit, o: CleanOptions): string {
  return KIND_GROUP[e.kind] === 'figure' && o.figures === 'include' ? (e.alt ?? e.to) : e.to;
}

/** The text this piece contributes to the body. */
export function segOut(s: CleanSeg, o: CleanOptions, restored: ReadonlySet<number> = NONE): string {
  return s.e && isActive(s.e, o, restored) ? editOut(s.e, o) : s.t;
}

/** Lines trimmed, empty lines dropped: one line per paragraph. */
export function tidyParagraphs(text: string): string {
  return text
    .split('\n')
    .map((l) => l.replace(/^[ \t ]+|[ \t ]+$/g, ''))
    .filter((l) => l.length > 0)
    .join('\n');
}

/** The card body: paragraphs separated by "\n". */
export function renderClean(c: Cleaned, o: CleanOptions = DEFAULT_CLEAN_OPTIONS, restored: ReadonlySet<number> = NONE): string {
  let out = '';
  let afterRemoval = false;
  for (const s of c.segs) {
    let piece = segOut(s, o, restored);
    if (s.e && isActive(s.e, o, restored) && piece === '') {
      afterRemoval = true;
      continue;
    }
    // A removal between two spaces leaves one space, and none before a
    // following comma or full stop.
    if (afterRemoval && /[ \t]$/.test(out) && /^[ \t]/.test(piece)) piece = piece.replace(/^[ \t]+/, '');
    if (afterRemoval && /[ \t]$/.test(out) && /^[.,;:!?)\]]/.test(piece)) out = out.replace(/[ \t]+$/, '');
    afterRemoval = false;
    out += piece;
  }
  return tidyParagraphs(out);
}

/** Text with every edit undone (the selection as it was read). */
export function originalText(c: Cleaned): string {
  return tidyParagraphs(c.segs.map((s) => s.t).join(''));
}

const JOIN_KINDS = new Set<CleanKind>(['linebreak', 'hyphen']);

export interface ViewPiece {
  /** The original text (line breaks shown as "↵" for joins). */
  text: string;
  /** What the body has here. */
  out: string;
  edit?: CleanEdit;
  active: boolean;
}

/** The selection as paragraphs of pieces, for the preview's "show what was
 *  removed" view: every edit in place, in force or not. */
export function viewParagraphs(c: Cleaned, o: CleanOptions = DEFAULT_CLEAN_OPTIONS, restored: ReadonlySet<number> = NONE): ViewPiece[][] {
  const paras: ViewPiece[][] = [];
  let cur: ViewPiece[] = [];
  const end = (): void => {
    if (cur.some((p) => p.text.trim() || p.out.trim())) paras.push(cur);
    cur = [];
  };
  for (const s of c.segs) {
    if (!s.e) {
      const parts = s.t.split('\n');
      parts.forEach((p, i) => {
        if (i > 0) end();
        if (p) cur.push({ text: p, out: p, active: false });
      });
      continue;
    }
    const active = isActive(s.e, o, restored);
    const out = active ? editOut(s.e, o) : s.t;
    const join = JOIN_KINDS.has(s.e.kind);
    const text = join ? s.t.replace(/\n/g, '↵') : s.t.replace(/\n+$/, '').replace(/\n/g, ' ↵ ');
    cur.push({ text, out: out.replace(/\n+$/, ''), edit: s.e, active });
    if (s.t.endsWith('\n') && (!join || !active)) end();
  }
  end();
  return paras;
}

export type CleanCounts = Partial<Record<CleanKind, number>>;

/** How many edits of each kind are in force (an edit spanning several
 *  pieces counts once). */
export function cleanCounts(c: Cleaned, o: CleanOptions = DEFAULT_CLEAN_OPTIONS, restored: ReadonlySet<number> = NONE): CleanCounts {
  const seen = new Set<number>();
  const out: CleanCounts = {};
  for (const s of c.segs) {
    if (!s.e || seen.has(s.e.id) || !isActive(s.e, o, restored)) continue;
    seen.add(s.e.id);
    out[s.e.kind] = (out[s.e.kind] ?? 0) + 1;
  }
  return out;
}

const LABELS: Record<CleanKind, [string, string]> = {
  ad: ['ad', 'ads'],
  promo: ['promo', 'promos'],
  related: ['related box', 'related boxes'],
  newsletter: ['newsletter box', 'newsletter boxes'],
  share: ['share bar', 'share bars'],
  credit: ['image credit', 'image credits'],
  overlay: ['overlay', 'overlays'],
  box: ['link box', 'link boxes'],
  heading: ['heading', 'headings'],
  footnote: ['footnote marker', 'footnote markers'],
  notes: ['footnote block', 'footnote blocks'],
  figure: ['figure', 'figures'],
  table: ['table', 'tables'],
  pageheader: ['page header', 'page headers'],
  pagenumber: ['page number', 'page numbers'],
  linebreak: ['line break', 'line breaks'],
  hyphen: ['split word', 'split words'],
  space: ['run of spaces', 'runs of spaces'],
};

const ORDER: CleanKind[] = [
  'ad', 'promo', 'related', 'newsletter', 'share', 'box', 'overlay', 'credit', 'heading', 'footnote', 'notes',
  'figure', 'table', 'pageheader', 'pagenumber', 'linebreak', 'hyphen', 'space',
];

export function kindLabel(kind: CleanKind, n = 1): string {
  return LABELS[kind][n === 1 ? 0 : 1];
}

/** "Removed: 2 ads, 3 footnote markers, 1 heading. Joined: 4 line breaks." ('' when nothing). */
export function countLine(counts: CleanCounts): string {
  const part = (kinds: CleanKind[]): string =>
    kinds
      .filter((k) => (counts[k] ?? 0) > 0)
      .map((k) => `${counts[k]} ${kindLabel(k, counts[k])}`)
      .join(', ');
  const removed = part(ORDER.filter((k) => KIND_GROUP[k] !== 'repair' && KIND_GROUP[k] !== 'figure'));
  const figures = part(['figure', 'table']);
  const repaired = part(['linebreak', 'hyphen', 'space']);
  return [removed && `Removed: ${removed}.`, figures && `Omitted: ${figures}.`, repaired && `Repaired: ${repaired}.`].filter(Boolean).join(' ');
}

// ------------------------------------------------------------ building

interface Whole {
  kind: CleanKind;
  id: number;
  /** For figures: the marker and the caption. */
  to: string;
  alt?: string;
  /** A bold one-line paragraph standing in for a heading. */
  sub?: boolean;
}

/** A line (paragraph) as read: inline pieces, or one whole block that an
 *  edit applies to. */
interface Line {
  pieces: CleanSeg[];
  whole?: Whole;
  /** Hard-wrapped text (PDF, <pre>, <br>): line joins apply. */
  pre: boolean;
  /** A blank line came before it (a paragraph break in plain text). */
  gap: boolean;
}

class Ids {
  n = 0;
  next(): number {
    return ++this.n;
  }
}

const lineText = (l: Line): string => l.pieces.map((p) => p.t).join('');

/** Ends a sentence or a clause the line may end on. */
const TERMINAL = /[.!?:;"”’)\]…]$/;
const startsLower = (s: string): boolean => /^[\p{Ll}]/u.test(s.trimStart());

/** Words whose hyphen is real when a line breaks after it ("self-\ndriving"). */
const KEEP_PREFIX = /^(?:self|well|ex|all|half|quasi|cross|so|ill|full|long|short|high|low|far|first|second|third|one|two|three|four|five|six|seven|eight|nine|ten|anti|non|counter|semi|pseudo|neo|mid|post)$/i;

/** "eco-\nnomic": the hyphen goes unless it is a real one. */
/** Every word and every "word-word" pair in the text, lowercased, built
 *  once per clean-up (looking each break up stays linear). */
export interface WordIndex {
  words: Set<string>;
  pairs: Set<string>;
}
export function wordIndex(all: string): WordIndex {
  const lower = all.toLowerCase();
  const words = new Set(lower.match(/\p{L}+/gu) ?? []);
  const pairs = new Set<string>();
  for (const m of lower.matchAll(/(\p{L}+)-(?=(\p{L}+))/gu)) pairs.add(`${m[1]}-${m[2]}`);
  return { words, pairs };
}

function keepHyphen(before: string, after: string, idx: WordIndex): boolean {
  const left = /(\p{L}+)-$/u.exec(before)?.[1] ?? '';
  const right = /^(\p{L}+)/u.exec(after.trimStart())?.[1] ?? '';
  if (!left || !right) return true;
  const joined = (left + right).toLowerCase();
  const hyphened = `${left}-${right}`.toLowerCase();
  // The text itself says which: the word written whole, or with its hyphen.
  if (idx.words.has(joined)) return false;
  if (idx.pairs.has(hyphened)) return true;
  // Already a compound ("state-of-\nthe-art"): its hyphens are real.
  if (/\p{L}-\p{L}+-$/u.test(before) || /^\p{L}+-\p{L}/u.test(after.trimStart())) return true;
  return KEEP_PREFIX.test(left);
}

/** Footnote markers written as text: "growth.[1]", "growth[2, 3]", "growth.¹".
 *  A bracket after a space ("see [3] below") or a year ("[2019]") stays. */
const BRACKET_MARK = /(?<=[\p{L}\p{N}.,;:!?"”’)])\[(?:\d{1,3}(?:\s*[-–,]\s*\d{1,3})*)\]/gu;
const SUPER_MARK = /(?<=\p{L}{3}|[.,;:!?"”’)])[¹²³⁴⁵⁶⁷⁸⁹⁰]+/gu;

/** Split a plain text piece at text footnote markers and runs of spaces. */
function inlineEdits(t: string, ids: Ids, pre: boolean): CleanSeg[] {
  const hits: Array<{ at: number; len: number; kind: CleanKind; to: string }> = [];
  for (const re of [BRACKET_MARK, SUPER_MARK]) {
    re.lastIndex = 0;
    for (let m = re.exec(t); m; m = re.exec(t)) hits.push({ at: m.index, len: m[0].length, kind: 'footnote', to: '' });
  }
  if (pre) {
    const sp = /(?<=\S)[ \t ]{2,}(?=\S)/g;
    for (let m = sp.exec(t); m; m = sp.exec(t)) hits.push({ at: m.index, len: m[0].length, kind: 'space', to: ' ' });
  }
  if (hits.length === 0) return [{ t }];
  hits.sort((a, b) => a.at - b.at);
  const out: CleanSeg[] = [];
  let i = 0;
  for (const h of hits) {
    if (h.at < i) continue;
    if (h.at > i) out.push({ t: t.slice(i, h.at) });
    out.push({ t: t.slice(h.at, h.at + h.len), e: { id: ids.next(), kind: h.kind, to: h.to } });
    i = h.at + h.len;
  }
  if (i < t.length) out.push({ t: t.slice(i) });
  return out;
}

/** "12", "- 12 -", "Page 12", "12 of 30", "p. 12". */
const PAGE_NUMBER = /^(?:[-–—]\s*)?(?:page\s+|p\.\s*)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?(?:\s*[-–—])?$/i;
/** A footnote or endnote line: a marker, then a citation-looking note. */
const NOTE_LINE = /^(?:\[\d{1,3}\]|\d{1,3}[.)]|[¹²³⁴⁵⁶⁷⁸⁹⁰]+|\^)\s*\S/;
const NOTE_HINT_STRONG = /\b(?:ibid|op\.? cit|et al|pp?\.\s*\d|vol\.|https?:|doi|accessed|retrieved)\b/i;
/** A citation-looking note: a strong hint, or a year in a comma-separated
 *  reference ("Smith, Energy Policy, 2020."). A bare year in a sentence
 *  ("1. In 2020 the policy failed") is not enough. */
const NOTE_HINT = { test: (t: string): boolean => NOTE_HINT_STRONG.test(t) || (/\b(?:19|20)\d{2}\b/.test(t) && (t.match(/,/g) ?? []).length >= 2) };

/** Mark notes at the end, page numbers and repeated page headers. */
function markLines(lines: Line[], ids: Ids): void {
  const plain = (): number[] => lines.map((l, i) => (l.whole ? -1 : i)).filter((i) => i >= 0);
  // Footnote text at the end of the selection (never the whole selection).
  const idx = plain();
  let k = idx.length - 1;
  const notes: number[] = [];
  while (k > 0) {
    const t = lineText(lines[idx[k]!]!).trim();
    if (!NOTE_LINE.test(t) || !NOTE_HINT.test(t)) break;
    notes.unshift(idx[k]!);
    k--;
  }
  if (notes.length && notes.length < idx.length) {
    const id = ids.next();
    for (const i of notes) lines[i]!.whole = { kind: 'notes', id, to: '' };
  }
  // Page furniture, in hard-wrapped text only.
  const pre = plain().filter((i) => lines[i]!.pre);
  if (pre.length < 3) return;
  const norm = (s: string): string => s.trim().toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ');
  const seen = new Map<string, number>();
  for (const i of pre) {
    const n = norm(lineText(lines[i]!));
    seen.set(n, (seen.get(n) ?? 0) + 1);
  }
  for (const i of pre) {
    const t = lineText(lines[i]!).trim();
    if (PAGE_NUMBER.test(t)) {
      lines[i]!.whole = { kind: 'pagenumber', id: ids.next(), to: '' };
      continue;
    }
    const n = norm(t);
    const letters = (t.match(/\p{L}/gu) ?? []).length;
    if ((seen.get(n) ?? 0) >= 2 && letters >= 3 && t.length <= 120 && !/[.!?]$/.test(t)) {
      lines[i]!.whole = { kind: 'pageheader', id: ids.next(), to: '' };
    }
  }
}

/** Headings are dropped only when they interrupt text: a selection that is
 *  only headings keeps them, and a bold line must sit between two text lines. */
function settleHeadings(lines: Line[]): void {
  const isText = (l: Line): boolean => !l.whole && lineText(l).trim().length > 0;
  const anyText = lines.some(isText);
  lines.forEach((l, i) => {
    if (l.whole?.kind !== 'heading') return;
    const ok = l.whole.sub ? lines.slice(0, i).some(isText) && lines.slice(i + 1).some(isText) : anyText;
    if (!ok) {
      l.pieces = [{ t: wholeText(l) }];
      delete l.whole;
    }
  });
}

const wholeText = (l: Line): string => lineText(l);

/** Lines → pieces with joins between hard-wrapped lines. */
function serialize(lines: Line[], ids: Ids): CleanSeg[] {
  settleHeadings(lines);
  markLines(lines, ids);
  const all = wordIndex(lines.map(lineText).join('\n'));
  const segs: CleanSeg[] = [];
  const removable = (l: Line): boolean => !!l.whole && KIND_GROUP[l.whole.kind] !== 'figure';
  lines.forEach((l, i) => {
    if (l.whole) {
      const w = l.whole;
      const t = lineText(l);
      const fig = KIND_GROUP[w.kind] === 'figure';
      segs.push({ t: `${t}\n`, e: { id: w.id, kind: w.kind, to: fig ? `${w.to}\n` : '', ...(fig ? { alt: `${w.alt || w.to}\n` } : {}) } });
      return;
    }
    for (const p of l.pieces) {
      if (p.e) segs.push(p);
      else segs.push(...inlineEdits(p.t, ids, l.pre));
    }
    if (i === lines.length - 1) return;
    // The next line the text continues on (past removed blocks).
    let j = i + 1;
    while (j < lines.length && removable(lines[j]!)) j++;
    const b = lines[j];
    const a = lineText(l).replace(/\s+$/, '');
    const next = b && !b.whole ? lineText(b) : '';
    const sep = (): void => void segs.push({ t: '\n' });
    if (!b || b.whole || !next.trim() || (b.gap && j === i + 1)) return sep();
    const bothPre = l.pre && b.pre;
    if (/\p{L}-$/u.test(a) && startsLower(next) && (bothPre || !TERMINAL.test(a))) {
      if (keepHyphen(a, next, all)) {
        segs.push({ t: '\n', e: { id: ids.next(), kind: 'linebreak', to: '' } });
      } else {
        // Take the hyphen off the end of the line's last text.
        const last = segs[segs.length - 1]!;
        if (!last.e && last.t.replace(/\s+$/, '').endsWith('-')) {
          const body = last.t.replace(/\s+$/, '');
          last.t = body.slice(0, -1);
          segs.push({ t: `-${'\n'}`, e: { id: ids.next(), kind: 'hyphen', to: '' } });
        } else {
          sep();
        }
      }
      return;
    }
    if (bothPre && /\S-$/.test(a) && !startsLower(next)) {
      // "COVID-\n19": the hyphen is real; the break is not.
      segs.push({ t: '\n', e: { id: ids.next(), kind: 'linebreak', to: '' } });
      return;
    }
    const join = bothPre ? startsLower(next) || (!TERMINAL.test(a) && a.length >= 30) : !TERMINAL.test(a) && startsLower(next);
    if (join) segs.push({ t: '\n', e: { id: ids.next(), kind: 'linebreak', to: ' ' } });
    else sep();
  });
  // Drop the empty pieces left by trimming.
  return segs.filter((s) => s.t.length > 0 || s.e);
}

// ------------------------------------------------------------ plain text

/** Clean plain text (a PDF copy, a paste): page furniture, footnote
 *  markers and notes, line joins, split words, runs of spaces. */
export function cleanText(text: string): Cleaned {
  const ids = new Ids();
  const lines: Line[] = [];
  let gap = false;
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (!raw.trim()) {
      gap = lines.length > 0;
      continue;
    }
    lines.push({ pieces: [{ t: raw.replace(/^[ \t ]+|[ \t ]+$/g, '') }], pre: true, gap });
    gap = false;
  }
  return { segs: serialize(lines, ids) };
}

// ------------------------------------------------------------ the DOM

const BLOCK = new Set([
  'P', 'DIV', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'TD', 'TH', 'DD', 'DT', 'DL',
  'FIGCAPTION', 'FIGURE', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'MAIN', 'NAV', 'TR', 'TABLE',
  'CAPTION', 'UL', 'OL', 'BODY', 'ADDRESS', 'FORM', 'DETAILS', 'SUMMARY', 'HR', 'CENTER',
]);
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED', 'VIDEO', 'AUDIO', 'CANVAS', 'SVG', 'svg', 'BUTTON', 'SELECT', 'INPUT', 'TEXTAREA']);
/** Never junk by name: the page and article containers themselves. */
const CONTAINERS = new Set(['HTML', 'BODY', 'MAIN', 'ARTICLE']);

const ws = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

/** class / id / test id split into lowercase words ("adSlot" → ad, slot). */
export function nameTokens(el: Element): string[] {
  const raw = [el.getAttribute('class'), el.getAttribute('id'), el.getAttribute('data-testid'), el.getAttribute('data-component')]
    .filter(Boolean)
    .join(' ');
  return raw
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const TOKEN_KIND: Array<[CleanKind, RegExp]> = [
  ['overlay', /^(?:cookie|cookies|consent|gdpr|paywall|regwall|modal|overlay|interstitial|meter|tp|piano)$/],
  ['ad', /^(?:ad|ads|adv|advert|adverts|advertisement|advertisements|adslot|adunit|adbox|adcontainer|adwrapper|adsbygoogle|dfp|gpt|sponsor|sponsored|sponsorship|dianomi)$/],
  ['promo', /^(?:promo|promos|promotion|promotional|promoted|upsell|cta)$/],
  ['newsletter', /^(?:newsletter|newsletters|signup|subscribe|subscription|optin)$/],
  ['related', /^(?:related|recommended|recommend|recommendations|recirc|recirculation|outbrain|taboola|trending|readmore|mostread|morestories)$/],
  ['share', /^(?:share|sharing|sharebar|social|socials)$/],
  ['credit', /^(?:credit|credits|copyright)$/],
  ['notes', /^(?:footnote|footnotes|endnote|endnotes|references|reflist|bibliography|fn|fngroup)$/],
];
const TOKEN_PAIRS: Array<[CleanKind, RegExp]> = [
  ['related', /\b(?:read more|most read|more stories|see also|you may like)\b/],
  ['newsletter', /\bsign up\b/],
];
const ARIA_KIND: Array<[CleanKind, RegExp]> = [
  ['ad', /\b(?:advertisement|advertising|sponsored|ad)\b/i],
  ['related', /\b(?:related|recommended|read more|more stories)\b/i],
  ['newsletter', /\b(?:newsletter|subscribe|sign up)\b/i],
  ['share', /\bshare\b/i],
  ['overlay', /\b(?:cookie|consent|paywall)\b/i],
];

/** What a short paragraph's own words say it is. */
const RELATED_TEXT = /^(?:read more|related(?: (?:stories|articles|coverage|reading|content))?|see also|recommended(?: for you)?|more from [^:]{1,40}|also read|read next|read also|further reading|you may also like|most read|more on this story)\s*(?:[:|—–»›>]|$)/i;
const RELATED_LINKED = /^(?:read more|related|see also|recommended|more from|also read|read next|read also|further reading|watch|listen)\b/i;
const NEWSLETTER_TEXT = /^(?:sign up|subscribe|get (?:our|the) [\w\s]{0,30}newsletter|join our newsletter|enter your email)\b/i;
const SHARE_TEXT = /^(?:share(?: this(?: article| story)?| on)?|follow us)\s*(?:[:|]|$)/i;
const CREDIT_TEXT = /^(?:(?:photo|photograph|image|illustration|picture|graphic|video)s?(?:\s+(?:by|credit))?|credits?)\s*[:|©]|^©\s*\S/i;
const FN_HREF = /#(?:fn|footnote|endnote|cite[_-]?note|ref|note|en|bib|r)[\w:.-]*$/i;
const MARKER_TEXT = /^\s*[[(]?(?:\d{1,3}|[a-z]|[*†‡§])(?:\s*[-–,]\s*\d{1,3})*[\])]?\s*$/i;
const FIGURE_NUM = /^(?:Figure|Fig\.?|Chart|Graph|Exhibit|Table)\s+(\d{1,3}[A-Za-z]?)/i;

function isHidden(el: Element): boolean {
  if (SKIP.has(el.tagName)) return true;
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return true;
  const style = el.getAttribute('style') ?? '';
  return /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style);
}

function isBold(el: Element): boolean {
  if (el.tagName === 'B' || el.tagName === 'STRONG') return true;
  const style = el.getAttribute('style') ?? '';
  if (/font-weight\s*:\s*(?:bold|[6-9]00)/i.test(style)) return true;
  try {
    const w = el.ownerDocument.defaultView?.getComputedStyle(el).fontWeight ?? '';
    return w === 'bold' || Number(w) >= 600;
  } catch {
    return false;
  }
}

/** Every visible letter of `el` is bold. */
/** How far up the tree a check walks. */
const MAX_HOPS = 32;

function boldOnly(el: Element): boolean {
  if (isBold(el)) return true;
  const walker = el.ownerDocument.createTreeWalker(el, 4);
  let any = false;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!ws(n.textContent)) continue;
    any = true;
    let bold = false;
    // Bold markup sits close to its text; a deep page is not walked.
    let hops = 0;
    for (let p = n.parentElement; p && p !== el.parentElement && hops++ < MAX_HOPS; p = p.parentElement) {
      if (isBold(p)) {
        bold = true;
        break;
      }
    }
    if (!bold) return false;
  }
  return any;
}

function hasBlockChild(el: Element): boolean {
  return Array.from(el.children).some((c) => BLOCK.has(c.tagName));
}

interface Unit {
  kind: CleanKind;
  block: boolean;
  sub?: boolean;
}

/** Which kind of junk (or figure, heading, footnote) `el` is, if any. */
/** Past this much text under an element, only the rules that need no text
 *  apply (every text rule wants far less). */
const BIG_SUBTREE = 3000;

function classify(el: Element, selectionLength: number, subtreeLength: number): Unit | null {
  const tag = el.tagName;
  if (CONTAINERS.has(tag)) return null;
  const block = BLOCK.has(tag);
  const big = subtreeLength > BIG_SUBTREE;
  const text = big ? '' : ws(el.textContent);
  // Names can be wrong about big containers ("article share-enabled"):
  // a named box must be small next to the selection.
  const small = !big && text.length <= 2500 && (selectionLength === 0 || text.length <= selectionLength * 0.6);

  if (tag === 'FIGURE' || el.getAttribute('role') === 'figure') return { kind: 'figure', block: true };
  if (tag === 'TABLE') return { kind: 'table', block: true };
  if (/^H[2-6]$/.test(tag) || (el.getAttribute('role') === 'heading' && el.getAttribute('aria-level') !== '1')) {
    return big || text ? { kind: 'heading', block: true } : null;
  }
  const role = el.getAttribute('role') ?? '';
  if (/^doc-(?:endnotes|footnote|bibliography)$/.test(role)) return { kind: 'notes', block: true };
  if (tag === 'LI' && /^(?:fn|cite_note|footnote|endnote)/i.test(el.getAttribute('id') ?? '')) return { kind: 'notes', block: true };

  // Footnote markers. A superscript that is part of a number or a unit
  // ("km²", "10⁶", "xⁿ") is content, unless it links to a note.
  if (tag === 'SUP' && MARKER_TEXT.test(text) && (el.querySelector('a[href]') || el.closest('a[href]') || !mathSup(el, text))) {
    return { kind: 'footnote', block: false };
  }
  if (tag === 'A' && FN_HREF.test(el.getAttribute('href') ?? '') && text.length <= 8 && MARKER_TEXT.test(text.replace(/^\[|\]$/g, ''))) {
    return { kind: 'footnote', block: false };
  }
  if (role === 'doc-noteref') return { kind: 'footnote', block: false };

  if (small) {
    if (role === 'dialog' || el.getAttribute('aria-modal') === 'true') return { kind: 'overlay', block };
    if (tag === 'ASIDE' || role === 'complementary') return { kind: kindByName(el) ?? 'related', block: true };
    const named = kindByName(el);
    if (named) return { kind: named, block };
    const aria = el.getAttribute('aria-label') ?? '';
    for (const [kind, re] of ARIA_KIND) if (re.test(aria)) return { kind, block };
    if (tag === 'NAV') return { kind: 'box', block: true };
  }
  if (!block || !text || text.length > 220) {
    // A bold one-line paragraph standing in for a subheading.
    return null;
  }
  const links = Array.from(el.querySelectorAll('a'));
  if (RELATED_TEXT.test(text) || (links.length && RELATED_LINKED.test(text))) return { kind: 'related', block: true };
  if (NEWSLETTER_TEXT.test(text)) return { kind: 'newsletter', block: true };
  if (SHARE_TEXT.test(text)) return { kind: 'share', block: true };
  if (CREDIT_TEXT.test(text)) return { kind: 'credit', block: true };
  // A short box that is mostly links.
  if (links.length && !hasBlockChild(el)) {
    const linkText = links.reduce((n, a) => n + ws(a.textContent).length, 0);
    if (linkText / text.length >= 0.6 && (tag !== 'P' || links.length >= 2) && tag !== 'LI' && tag !== 'TD' && tag !== 'TH') return { kind: 'box', block: true };
  }
  if ((tag === 'P' || tag === 'DIV') && !hasBlockChild(el) && text.length >= 3 && text.length <= 120 && !/[.,;:?!"”’)]$/.test(text) && !startsLower(text) && boldOnly(el)) {
    // (A bold question or quote is content: an interviewer's question.)
    return { kind: 'heading', block: true, sub: true };
  }
  return null;
}

/** Units a ² or ³ belongs to: "50 km²", "3 m³", "ft²". */
const SUP_UNIT = /(?:^|[^\p{L}])(?:[kcmµn]?m|mi|ft|in|yd|sq|cu|ha|[kcm]?g|s|sec|m\/s|km\/h)$/iu;

/** Text just before an element, inside its paragraph. */
function textBefore(el: Element): string {
  let out = '';
  let n: Node | null = el;
  let hops = 0;
  while (n && out.length < 24 && hops++ < MAX_HOPS * 2) {
    if (n.previousSibling) {
      n = n.previousSibling;
      out = (n.textContent ?? '') + out;
    } else {
      n = n.parentNode;
      if (!n || (n.nodeType === 1 && BLOCK.has((n as Element).tagName))) break;
    }
  }
  return out;
}

/** A superscript that is part of the math: after a digit ("10⁶"), a unit
 *  ("km²") or a one-letter variable ("xⁿ"). */
function mathSup(el: Element, text: string): boolean {
  const before = textBefore(el);
  if (/\d$/.test(before)) return true;
  if (/^[23]$/.test(text.trim()) && SUP_UNIT.test(before)) return true;
  if (/^[a-z]$/i.test(text.trim()) && /(?:^|[^\p{L}])\p{L}$/u.test(before)) return true;
  return false;
}

function kindByName(el: Element): CleanKind | null {
  const tokens = nameTokens(el);
  if (tokens.length === 0) return null;
  for (const [kind, re] of TOKEN_KIND) if (tokens.some((t) => re.test(t))) return kind;
  const joined = tokens.join(' ');
  for (const [kind, re] of TOKEN_PAIRS) if (re.test(joined)) return kind;
  return null;
}

/** The text of `node` inside `range`, with "\n" between blocks. */
function textIn(node: Node, range: Range, pre: boolean): string {
  const out: string[] = [];
  const walk = (n: Node, inPre: boolean): void => {
    if (!range.intersectsNode(n)) return;
    if (n.nodeType === 3) {
      let t = (n as Text).data;
      if (n === range.endContainer) t = t.slice(0, range.endOffset);
      if (n === range.startContainer) t = t.slice(range.startOffset);
      out.push(inPre ? t : t.replace(/[ \t\r\n\f]+/g, ' '));
      return;
    }
    if (n.nodeType !== 1) return;
    const el = n as Element;
    if (isHidden(el)) return;
    if (el.tagName === 'BR') {
      out.push('\n');
      return;
    }
    const b = BLOCK.has(el.tagName);
    if (b) out.push('\n');
    for (const c of Array.from(el.childNodes)) walk(c, inPre || el.tagName === 'PRE');
    if (b) out.push('\n');
  };
  walk(node, pre);
  return tidyParagraphs(out.join(''));
}

function captionOf(el: Element): string {
  const cap = el.querySelector('figcaption, caption');
  if (!cap) return '';
  const copy = cap.cloneNode(true) as Element;
  for (const c of Array.from(copy.querySelectorAll('*'))) {
    if (kindByName(c) === 'credit' || CREDIT_TEXT.test(ws(c.textContent))) c.remove();
  }
  return ws(copy.textContent);
}

/**
 * Clean the selection `range` on the page: the same text the selection
 * shows, with each junk block, heading, footnote marker, figure and
 * layout repair as an edit. Units are found only strictly inside the
 * selection: text selected inside one box is never thrown away.
 */
/** Text length under every node, computed once bottom-up (no textContent
 *  per element, so deep or huge pages stay linear). */
function subtreeLengths(root: Node): Map<Node, number> {
  const out = new Map<Node, number>();
  const stack: Array<[Node, boolean]> = [[root, false]];
  while (stack.length) {
    const [n, done] = stack.pop()!;
    if (n.nodeType === 3) {
      out.set(n, (n as Text).data.length);
      continue;
    }
    if (done) {
      let sum = 0;
      for (let c = n.firstChild; c; c = c.nextSibling) sum += out.get(c) ?? 0;
      out.set(n, sum);
      continue;
    }
    stack.push([n, true]);
    for (let c = n.firstChild; c; c = c.nextSibling) stack.push([c, false]);
  }
  return out;
}

export function cleanRange(range: Range, opts: { isPdf?: boolean } = {}): Cleaned {
  const ids = new Ids();
  const root = range.commonAncestorContainer;
  const selLength = ws(range.toString()).length;
  const lengths = subtreeLengths(root);
  const lines: Line[] = [];
  const figNo = { figure: 0, table: 0 };
  let cur: Line = { pieces: [], pre: !!opts.isPdf, gap: false };
  const flush = (): void => {
    if (cur.pieces.some((p) => p.t.trim())) lines.push(cur);
    cur = { pieces: [], pre: !!opts.isPdf, gap: false };
  };
  const pushText = (t: string): void => {
    if (!t) return;
    const last = cur.pieces[cur.pieces.length - 1];
    if (last && !last.e) last.t += t;
    else cur.pieces.push({ t });
  };

  const visit = (node: Node, pre: boolean): void => {
    if (!range.intersectsNode(node)) return;
    if (node.nodeType === 3) {
      let t = (node as Text).data;
      if (node === range.endContainer) t = t.slice(0, range.endOffset);
      if (node === range.startContainer) t = t.slice(range.startOffset);
      if (!pre) {
        pushText(t.replace(/[ \t\r\n\f]+/g, ' '));
        return;
      }
      cur.pre = true;
      t.split('\n').forEach((part, i) => {
        if (i > 0) {
          cur.pre = true;
          flush();
          cur.pre = true;
        }
        pushText(part);
      });
      return;
    }
    if (node.nodeType !== 1) {
      if (node.nodeType === 9 || node.nodeType === 11) for (const c of Array.from(node.childNodes)) visit(c, pre);
      return;
    }
    const el = node as Element;
    if (isHidden(el)) return;
    if (el.tagName === 'BR') {
      cur.pre = true;
      flush();
      cur.pre = true;
      return;
    }
    const unit = el !== root ? classify(el, selLength, lengths.get(el) ?? 0) : null;
    if (unit?.block) {
      flush();
      const text = textIn(el, range, pre);
      if (unit.kind === 'figure' || unit.kind === 'table') {
        const caption = captionOf(el);
        const own = FIGURE_NUM.exec(caption)?.[1];
        const n = own ?? String(++figNo[unit.kind]);
        if (own) figNo[unit.kind] = Math.max(figNo[unit.kind], Number.parseInt(own, 10) || 0);
        const marker = `<<${unit.kind === 'table' ? 'Table' : 'Figure'} ${n} Omitted>>`;
        lines.push({ pieces: [{ t: text }], whole: { kind: unit.kind, id: ids.next(), to: marker, alt: caption }, pre: false, gap: false });
      } else if (text.trim()) {
        lines.push({ pieces: [{ t: text }], whole: { kind: unit.kind, id: ids.next(), to: '', ...(unit.sub ? { sub: true } : {}) }, pre: false, gap: false });
      }
      return;
    }
    if (unit) {
      const text = textIn(el, range, pre).replace(/\n/g, ' ');
      if (text) cur.pieces.push({ t: text, e: { id: ids.next(), kind: unit.kind, to: '' } });
      return;
    }
    const isBlock = BLOCK.has(el.tagName);
    if (isBlock) flush();
    for (const c of Array.from(el.childNodes)) visit(c, pre || el.tagName === 'PRE');
    if (isBlock) flush();
  };

  let pre0 = false;
  for (let e: Element | null = root.nodeType === 1 ? (root as Element) : root.parentElement; e; e = e.parentElement) {
    if (e.tagName === 'PRE') pre0 = true;
  }
  visit(root, pre0);
  flush();
  return { segs: serialize(lines, ids) };
}
