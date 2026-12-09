/**
 * Cite parsing for Smart Cite Help — pure, offline, deterministic.
 *
 * Takes the plain text of a debate cite and finds its parts:
 *
 *   Smith 20 [John Smith, Professor of Law, "Title," Journal, 3-4-2020, https://x.org/a, accessed 5-6-2021] //EW
 *   ^short    ^long cite ...
 *
 * Two shapes of short cite are recognised:
 *   - lead (Verbatim):  "Smith 20 [John Smith, ...]" / "Smith & Jones '20 (…)"
 *   - inline (the AI cite creator's style): "John Smith 20, Professor …"
 *
 * Offsets are into the string handed in, so a caller that keeps a 1:1
 * text↔position map (cite-check.ts) can turn any span into document
 * positions. Nothing here touches ProseMirror.
 */

export interface CiteSpan {
  from: number;
  to: number;
  text: string;
}

export interface DateHit extends CiteSpan {
  year: number | null;
  month: number | null;
  day: number | null;
}

export interface ShortCite extends CiteSpan {
  /** Last names (or institution names) as written, in order. */
  authors: string[];
  /** Offsets where each last name starts. */
  authorStarts: number[];
  /** Where the name block starts (first names included). */
  namesFrom: number;
  /** Where the name block ends (before the date token). */
  namesTo: number;
  etAl: boolean;
  /** First names precede the last names ("John Smith 20, …"). */
  inline: boolean;
  /** The date token: "20", "2020", "'20", "9/23", "n.d.". */
  date: CiteSpan;
  /** The full year the token stands for, or null (month/day only, n.d.). */
  year: number | null;
  /** What the cite mark covers by convention: last name(s) + date. */
  markRanges: Array<[number, number]>;
  /** Another accepted mark: a one-name inline short ("The Lantern ’25",
   *  "Grid Readiness ’25") may be an outlet named as the oral
   *  cite, marked whole. */
  altMarkRanges?: Array<[number, number]>;
}

export interface ParsedCite {
  text: string;
  short: ShortCite | null;
  /** Start of the long cite (after the short cite and its separator). */
  longFrom: number;
  long: string;
  /** Full author string ("John Smith", "Brookings Institution"), if found. */
  author: string | null;
  /** Last names for matching (from the short cite, else the author). */
  lastNames: string[];
  title: CiteSpan | null;
  source: string | null;
  /** Dates in the cite outside URLs and the access date, in order. */
  dates: DateHit[];
  /** The publication date: the first date in the long cite. */
  pubDate: DateHit | null;
  /** "n.d." / "no date" / "undated". */
  noDate: CiteSpan | null;
  urls: CiteSpan[];
  accessDate: CiteSpan | null;
  /** A trailing cutter signature such as "//EW". */
  signature: CiteSpan | null;
  /** Nothing in the cite but a URL (and maybe an access date). */
  urlOnly: boolean;
}

// ---------------------------------------------------------------- patterns

const PARTICLE = "(?:[Vv]an|[Vv]on|[Dd]er|[Dd]en|[Dd]e|[Dd]el|[Dd]ella|[Dd]i|[Dd]a|[Dd]u|[Ll]a|[Ll]e|[Dd]os|[Dd]as|[Bb]in|[Ii]bn|[Tt]en|[Tt]er|St\\.)";
// Backtracking safety: WORD can never match a particle (the lookahead),
// so "Van Van Van …" has exactly one way to parse; particle runs and name
// words are bounded; and the alternatives don't overlap ("J." is only the
// second one). With no ambiguity the regexes stay linear in the input.
const WORD = `(?!${PARTICLE}\\s)(?:(?:[Aa]l|[Ee]l)-\\p{Lu}[\\p{L}\\p{M}'’\\-]*|\\p{Lu}[\\p{L}\\p{M}'’\\-]*\\.?)`;
const NAME = `(?:${PARTICLE}\\s+){0,2}${WORD}(?:\\s+(?:${PARTICLE}\\s+){0,2}${WORD}){0,3}`;
/** Longest comma segment tried as a person's name. */
const MAX_NAME_SEGMENT = 120;
const CONNECT = "(?:\\s*,\\s*(?:and\\s+|&\\s*)?|\\s*&\\s*|\\s+and\\s+)";
const ETAL = "\\s+et\\.?\\s*al\\.?";
// "’5-9" (the standard style's time-sensitive month-day) is tried before "’25".
const DATE_TOKEN = "(?:['’](?:1[0-2]|0?[1-9])-(?:3[01]|[12]\\d|0?[1-9])(?![\\d\\-/])|['’]\\d{2}(?!\\d)|\\d{1,2}\\/\\d{1,2}(?:\\/(?:\\d{4}|\\d{2}))?(?![\\d/])|\\d{4}(?!\\d)|\\d{2}(?![\\d/])|\\d(?![\\d/])|n\\.\\s?d\\.?)";
const AFTER_DATE = "(?=$|[\\s,;:\\[\\]()\\-–—.])";

const LEAD_RE = new RegExp(
  `^(\\s*)((?:${NAME})(?:${CONNECT}(?:${NAME})){0,5}(?:${ETAL})?)\\s*,?\\s*(${DATE_TOKEN})${AFTER_DATE}`,
  'u',
);
const NAME_RE = new RegExp(NAME, 'gu');
const PARTICLE_RE = new RegExp(`^${PARTICLE}$`, 'u');
const PERSON_SEGMENT_RE = new RegExp(
  `^(?:(?:Dr|Prof|Professor|Sen|Senator|Rep|Gen|Col|Amb|Ambassador)\\.?\\s+)?(?:${NAME})(?:${CONNECT}(?:${NAME})){0,5}(?:${ETAL})?$`,
  'u',
);
const PERSON_PREFIX_RE = new RegExp(
  `^((?:${NAME})(?:${CONNECT}(?:${NAME})){0,5}(?:${ETAL})?)\\s+(?:is|was|are|were|has|serves)\\b`,
  'u',
);

/** Words that start sentences, never a cite's author. */
const STOP_FIRST = new Set([
  'In', 'On', 'At', 'By', 'For', 'From', 'As', 'Since', 'After', 'Before', 'During', 'Of', 'To',
  'Until', 'Through', 'Over', 'Under', 'With', 'And', 'But', 'If', 'When', 'While', 'Between', 'About',
  'Around', 'Circa', 'Updated', 'Published', 'Posted', 'Accessed', 'Retrieved', 'Vol', 'Volume', 'No',
]);

const MONTHS: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4, may: 5, june: 6, jun: 6,
  july: 7, jul: 7, august: 8, aug: 8, september: 9, sep: 9, sept: 9, october: 10, oct: 10,
  november: 11, nov: 11, december: 12, dec: 12,
};
const MONTH = '(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)\\.?';
const SEASON = '(Spring|Summer|Fall|Autumn|Winter)';

interface DatePattern {
  re: RegExp;
  read: (m: RegExpExecArray) => { y: number | null; mo: number | null; d: number | null };
}

/** Most specific first; later patterns skip text an earlier one took. */
const DATE_PATTERNS: DatePattern[] = [
  { re: new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'gi'), read: (m) => ({ mo: monthNum(m[1]), d: +m[2]!, y: +m[3]! }) },
  { re: new RegExp(`\\b(\\d{1,2})\\s+${MONTH},?\\s+(\\d{4})\\b`, 'gi'), read: (m) => ({ d: +m[1]!, mo: monthNum(m[2]), y: +m[3]! }) },
  { re: /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g, read: (m) => ({ y: +m[1]!, mo: +m[2]!, d: +m[3]! }) },
  { re: /\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4}|\d{2})(?![\d/])/g, read: (m) => ({ mo: +m[1]!, d: +m[2]!, y: twoOrFour(m[3]!) }) },
  { re: new RegExp(`\\b${MONTH},?\\s+(\\d{4})\\b`, 'gi'), read: (m) => ({ mo: monthNum(m[1]), d: null, y: +m[2]! }) },
  { re: new RegExp(`\\b${SEASON},?\\s+(\\d{4})\\b`, 'gi'), read: (m) => ({ mo: null, d: null, y: +m[2]! }) },
  { re: /(?<![\d.\-/])(1[5-9]\d{2}|20\d{2}|21\d{2})(?![\d/])/g, read: (m) => ({ mo: null, d: null, y: +m[1]! }) },
];

function monthNum(s: string | undefined): number | null {
  if (!s) return null;
  return MONTHS[s.toLowerCase().replace(/\.$/, '')] ?? null;
}

/** A two-digit year in a full date: the nearest century that is not in
 *  the future (one year of slack for forthcoming issues). */
function twoOrFour(s: string, nowYear = new Date().getFullYear()): number {
  if (s.length === 4) return +s;
  return expandTwoDigitYear(+s, nowYear);
}

export function expandTwoDigitYear(yy: number, nowYear: number): number {
  const y = 2000 + yy;
  return y <= nowYear + 1 ? y : 1900 + yy;
}

const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"“”\]]+|\bdoi:\s*10\.\d{4,9}\/[^\s"<>\]]+|(?<![\w/.])10\.\d{4,9}\/[^\s"<>\])]+|(?<![\w.\-])(?:[a-z0-9-]{1,63}\.){1,6}(?:com|org|net|edu|gov|int|mil|io|co|us|uk|ca|au|de|fr|in|info|news)\/[^\s<>"“”\]]*/gi;

const ACCESS_RE = /\b(?:date\s+(?:last\s+)?accessed|last\s+accessed|accessed(?:\s+on)?|access(?:ed)?\s+date|retrieved(?:\s+on)?|DOA|acc\.)\s*:?\s*/gi;
const ND_RE = /(?<=^|[\s,(\[;])(n\.\s?d\.?|no date|undated)(?=$|[\s,;)\].])/gi;
const SIGNATURE_RE = /(?:^|[\s\])])(\/\/\s*[\p{L}][\p{L}\p{N}.\- ]{0,15})\s*$/u;

// ---------------------------------------------------------------- helpers

/** Placeholder the callers use for non-text inline nodes (images,
 *  footnotes, reading markers): one char per position. */
export const OBJ = '￼';

function overlaps(a: { from: number; to: number }, list: Array<{ from: number; to: number }>): boolean {
  return list.some((b) => a.from < b.to && b.from < a.to);
}

export function findUrls(text: string): CiteSpan[] {
  const out: CiteSpan[] = [];
  URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_RE.exec(text))) {
    let t = m[0];
    // Trailing punctuation belongs to the sentence, not the URL; a closing
    // paren only when the URL opened none.
    while (/[.,;:'’"”]$/.test(t) || (t.endsWith(')') && !t.includes('('))) t = t.slice(0, -1);
    if (t.length < 4) continue;
    out.push({ from: m.index, to: m.index + t.length, text: t });
  }
  return out;
}

/** Every date in `text`, skipping the `exclude` spans (URLs, access date). */
export function findDates(text: string, exclude: Array<{ from: number; to: number }> = [], nowYear = new Date().getFullYear()): DateHit[] {
  const taken: Array<{ from: number; to: number }> = [...exclude];
  const hits: DateHit[] = [];
  for (const p of DATE_PATTERNS) {
    p.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = p.re.exec(text))) {
      const span = { from: m.index, to: m.index + m[0].length };
      if (overlaps(span, taken)) continue;
      const r = p.read(m);
      if (r.mo !== null && (r.mo < 1 || r.mo > 12)) continue;
      if (r.d !== null && (r.d < 1 || r.d > 31)) continue;
      // Two-digit years in m/d/yy dates resolve against "now".
      let y = r.y;
      if (y !== null && y < 100) y = expandTwoDigitYear(y, nowYear);
      taken.push(span);
      hits.push({ ...span, text: m[0], year: y, month: r.mo, day: r.d });
    }
  }
  return hits.sort((a, b) => a.from - b.from);
}

/** Split on commas / semicolons that sit outside quotes and brackets. */
export function topLevelSegments(text: string, base = 0): CiteSpan[] {
  const out: CiteSpan[] = [];
  let depth = 0;
  let inQuote = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') inQuote = !inQuote;
    else if (c === '“') inQuote = true;
    else if (c === '”') inQuote = false;
    else if (!inQuote && (c === '(' || c === '[')) depth++;
    else if (!inQuote && (c === ')' || c === ']')) depth = Math.max(0, depth - 1);
    else if (!inQuote && depth === 0 && (c === ',' || c === ';')) {
      out.push(trimSpan(text, start, i, base));
      start = i + 1;
    }
  }
  out.push(trimSpan(text, start, text.length, base));
  return out.filter((s) => s.text.length > 0);
}

function trimSpan(text: string, from: number, to: number, base: number): CiteSpan {
  while (from < to && /\s/.test(text[from]!)) from++;
  while (to > from && /\s/.test(text[to - 1]!)) to--;
  return { from: base + from, to: base + to, text: text.slice(from, to) };
}

/** Split one author name into its words; the last name is the last word
 *  plus any particles before it ("Van Buren", "de la Cruz"). Returns the
 *  offset (within `name`) where the last name starts. */
function lastNameOf(name: string): { last: string; at: number; firstNames: boolean } {
  const words: Array<{ w: string; at: number }> = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(name))) words.push({ w: m[0], at: m.index });
  if (words.length === 0) return { last: name, at: 0, firstNames: false };
  let i = words.length - 1;
  while (i > 0 && PARTICLE_RE.test(words[i - 1]!.w)) i--;
  const at = words[i]!.at;
  return { last: name.slice(at).trim(), at, firstNames: i > 0 };
}

interface NameBlock {
  names: Array<{ text: string; from: number }>;
  etAl: boolean;
}

/** The individual names inside a matched name block (offsets relative to
 *  the block). */
function splitNameBlock(block: string): NameBlock {
  let etAl = false;
  let body = block;
  const et = /\s+et\.?\s*al\.?$/.exec(body);
  if (et) {
    etAl = true;
    body = body.slice(0, et.index);
  }
  const names: Array<{ text: string; from: number }> = [];
  NAME_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NAME_RE.exec(body))) {
    // "and" is a connector, never a name — NAME only matches capitalised
    // words, so a lowercase "and" already falls between matches.
    names.push({ text: m[0], from: m.index });
  }
  return { names, etAl };
}

/** Parse a short-cite date token. */
export function readDateToken(token: string, nowYear: number): { year: number | null; month: number | null; day: number | null } {
  const t = token.replace(/^['’]/, '');
  if (/^n\.\s?d\.?$/i.test(t)) return { year: null, month: null, day: null };
  const dash = /^(\d{1,2})-(\d{1,2})$/.exec(t);
  if (dash && token !== t && +dash[1]! >= 1 && +dash[1]! <= 12) return { year: null, month: +dash[1]!, day: +dash[2]! };
  const md = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(t);
  if (md) {
    const y = md[3] ? (md[3].length === 4 ? +md[3] : expandTwoDigitYear(+md[3], nowYear)) : null;
    return { year: y, month: +md[1]!, day: +md[2]! };
  }
  if (/^\d{4}$/.test(t)) return { year: +t, month: null, day: null };
  if (/^\d{1,2}$/.test(t)) return { year: expandTwoDigitYear(+t, nowYear), month: null, day: null };
  return { year: null, month: null, day: null };
}

// ---------------------------------------------------------------- short cite

function shortFromMatch(text: string, m: RegExpExecArray, nowYear: number): ShortCite | null {
  const lead = m[1]!.length;
  const block = m[2]!;
  const token = m[3]!;
  const namesFrom = lead;
  const namesTo = lead + block.length;
  const dateFrom = m.index + m[0].length - token.length;
  const dateTo = dateFrom + token.length;
  const { names, etAl } = splitNameBlock(block);
  if (names.length === 0) return null;
  const firstWord = names[0]!.text.split(/\s+/)[0]!;
  if (names.length === 1 && !etAl && STOP_FIRST.has(firstWord.replace(/\.$/, ''))) return null;
  const parsed = names.map((n) => ({ ...lastNameOf(n.text), from: n.from }));
  const multiWord = parsed.some((p) => p.firstNames);
  // A multi-word name is "First Last" (inline) unless a bracketed long
  // cite follows the date — then it's a lead institution ("Human Rights
  // Watch 20 [...]") or particle name.
  const after = text.slice(dateTo).replace(/^\s*,?\s*/, '');
  const inline = multiWord && !/^[[(]/.test(after);
  const authors = parsed.map((p) => (inline ? p.last : names[parsed.indexOf(p)]!.text.trim()));
  const authorStarts = parsed.map((p) => namesFrom + p.from + (inline ? p.at : 0));
  const markRanges: Array<[number, number]> = [];
  if (!inline) {
    markRanges.push([namesFrom, dateTo]);
  } else {
    for (let i = 0; i < authorStarts.length; i++) {
      if (i < authorStarts.length - 1) markRanges.push([authorStarts[i]!, namesFrom + names[i + 1]!.from]);
      else markRanges.push([authorStarts[i]!, dateTo]);
    }
  }
  const d = readDateToken(token, nowYear);
  return {
    from: namesFrom,
    to: dateTo,
    text: text.slice(namesFrom, dateTo),
    authors,
    authorStarts,
    namesFrom,
    namesTo,
    etAl,
    inline,
    date: { from: dateFrom, to: dateTo, text: token },
    year: d.year,
    markRanges,
    // An outlet named as the oral cite ("The Lantern ’25", "Readiness
    // Weekly ’25") is marked whole; a person's first name never is.
    ...(inline && names.length === 1 && (/^The\s/.test(block) || PUB_RE.test(block)) ? { altMarkRanges: [[namesFrom, dateTo] as [number, number]] } : {}),
  };
}

/** Lenient fallback when the text is cite-marked but doesn't read as a
 *  short cite (lowercase names, odd spacing): the first marked run, if it
 *  ends in a date token. */
function shortFromMarks(text: string, marked: Array<[number, number]>, nowYear: number): ShortCite | null {
  const first = marked[0];
  if (!first || first[0] > 80) return null;
  const run = text.slice(first[0], first[1]);
  if (run.length > 80) return null; // a short cite is name-sized
  const m = new RegExp(`^(\\s*)(.+?)\\s*,?\\s*(${DATE_TOKEN})\\s*$`, 'u').exec(run);
  // Only a name-sized run: no quotes, brackets, digits or URLs before the
  // date (a whole long cite in cite style is not a short cite).
  if (!m || !/\p{L}/u.test(m[2]!) || m[2]!.length > 40 || /["“”[\]()\d/:]/.test(m[2]!)) return null;
  const namesFrom = first[0] + m[1]!.length;
  const block = m[2]!;
  const namesTo = namesFrom + block.length;
  const token = m[3]!;
  const dateTo = first[0] + run.trimEnd().length;
  const dateFrom = dateTo - token.length;
  const parts = block.split(/\s*(?:&|\band\b|,)\s*/).filter(Boolean);
  const etAl = /\bet\.?\s*al\.?$/i.test(block);
  const authors = parts.map((p) => p.replace(/\s+et\.?\s*al\.?$/i, '').trim()).filter(Boolean);
  const d = readDateToken(token, nowYear);
  return {
    from: namesFrom,
    to: dateTo,
    text: text.slice(namesFrom, dateTo),
    authors,
    authorStarts: [namesFrom],
    namesFrom,
    namesTo,
    etAl,
    inline: false,
    date: { from: dateFrom, to: dateTo, text: token },
    year: d.year,
    markRanges: [[namesFrom, dateTo]],
  };
}

// ---------------------------------------------------------------- parse

export interface ParseOptions {
  /** Offsets of cite-marked text (lets odd short cites be found). */
  marked?: Array<[number, number]>;
  now?: Date;
}

export function parseCite(text: string, opts: ParseOptions = {}): ParsedCite {
  const nowYear = (opts.now ?? new Date()).getFullYear();
  const urls = findUrls(text);

  // Access date: keyword, then (usually) a date right after it.
  let accessDate: CiteSpan | null = null;
  ACCESS_RE.lastIndex = 0;
  let am: RegExpExecArray | null;
  while ((am = ACCESS_RE.exec(text))) {
    if (overlaps({ from: am.index, to: am.index + am[0].length }, urls)) continue;
    const kwEnd = am.index + am[0].length;
    const near = findDates(text.slice(kwEnd, kwEnd + 40), [], nowYear).find((d) => d.from <= 1);
    const to = near ? kwEnd + near.to : kwEnd;
    accessDate = { from: am.index, to, text: text.slice(am.index, to) };
    break;
  }

  let signature: CiteSpan | null = null;
  const sm = SIGNATURE_RE.exec(text);
  if (sm && !/\.\p{L}{2,}/u.test(sm[1]!) && !/\/\/.*\//.test(sm[1]!)) {
    const from = sm.index + sm[0].indexOf(sm[1]!);
    signature = { from, to: from + sm[1]!.trimEnd().length, text: sm[1]!.trimEnd() };
  }

  // Short cite.
  let short: ShortCite | null = null;
  const head = text.slice(0, 220);
  const lm = LEAD_RE.exec(head);
  if (lm) short = shortFromMatch(text, lm, nowYear);
  if (short && overlaps(short, urls)) short = null;
  if (!short && opts.marked && opts.marked.length > 0) short = shortFromMarks(text, opts.marked, nowYear);

  let longFrom = 0;
  if (short) {
    longFrom = short.to;
    while (longFrom < text.length && /[\s,;:–—\-]/.test(text[longFrom]!)) longFrom++;
  } else {
    while (longFrom < text.length && /\s/.test(text[longFrom]!)) longFrom++;
  }
  const long = text.slice(longFrom);

  // n.d.
  let noDate: CiteSpan | null = null;
  ND_RE.lastIndex = 0;
  const nd = ND_RE.exec(text);
  if (nd) noDate = { from: nd.index, to: nd.index + nd[0].length, text: nd[0] };

  const excluded = [...urls, ...(accessDate ? [accessDate] : []), ...(short ? [short.date] : [])];
  const dates = findDates(text, excluded, nowYear).filter((d) => !short || d.from >= short.to || d.to <= short.from);
  const pubDate = dates.find((d) => d.from >= longFrom) ?? null;

  // Long-cite fields: strip an enclosing bracket for segmenting.
  let body = long;
  let bodyBase = longFrom;
  if (/^[[(]/.test(body)) {
    body = body.slice(1);
    bodyBase += 1;
  }
  const segments = topLevelSegments(body, bodyBase);

  let author: string | null = null;
  const firstSeg = segments[0];
  if (short && short.inline) {
    author = text.slice(short.namesFrom, short.namesTo).trim();
  } else if (firstSeg && !overlaps(firstSeg, urls)) {
    const seg = firstSeg.text.replace(/^[[(]/, '').slice(0, MAX_NAME_SEGMENT + 1);
    if (seg.length > MAX_NAME_SEGMENT) {
      // Too long to be a name; don't hand it to the name regexes.
    } else if (PERSON_SEGMENT_RE.test(seg) && !/\d/.test(seg)) author = seg;
    else {
      const pm = PERSON_PREFIX_RE.exec(seg);
      if (pm) author = pm[1]!;
    }
  }
  if (!author && short) author = short.authors.join(' & ');
  if (!author && !short) {
    // A standard cite still waiting for its oral cite: "Mara Quill. Student at…".
    const firstEl = citeElements(text, 0)[0];
    const name = firstEl && firstEl.text.length <= MAX_NAME_SEGMENT ? firstEl.text.replace(/\.$/, '') : '';
    if (name && PERSON_SEGMENT_RE.test(name) && !/\d/.test(name) && !STOP_FIRST.has(name.split(/\s+/)[0]!)) author = name;
  }

  // Title: the first quoted run outside URLs.
  let title: CiteSpan | null = null;
  const qre = /["“]\s*([^"“”]{2,}?)\s*["”]/g;
  let qm: RegExpExecArray | null;
  while ((qm = qre.exec(text))) {
    const span = { from: qm.index, to: qm.index + qm[0].length };
    if (overlaps(span, urls) || span.from < longFrom) continue;
    if (!/\p{L}{2,}/u.test(qm[1]!)) continue;
    title = { ...span, text: qm[1]!.replace(/[,.]$/, '') };
    break;
  }

  // Source: the segment after the title; else the segment before the
  // publication date; else a segment that names a publisher.
  let source: string | null = null;
  const isDateSeg = (s: CiteSpan): boolean => dates.some((d) => d.from >= s.from && d.to <= s.to && s.text.length - d.text.length < 12);
  const usable = (s: CiteSpan | undefined): s is CiteSpan =>
    !!s && !overlaps(s, urls) && !(title && overlaps(s, [title])) && !isDateSeg(s) && !(accessDate && overlaps(s, [accessDate])) && /\p{L}{2,}/u.test(s.text) && s.text.length <= 140;
  if (title) {
    // The run right after the title's closing quote, up to the next
    // comma / semicolon / closing bracket.
    const m = /^[\s,.;:]*([^,;\])]*)/.exec(text.slice(title.to));
    if (m && m[1]!.trim()) {
      const from = title.to + m[0].length - m[1]!.length;
      const next = trimSpan(text, from, from + m[1]!.length, 0);
      if (usable(next) && !/^(?:pp?\.|vol\.|no\.|issue)/i.test(next.text)) source = next.text;
    }
  }
  if (!source && pubDate) {
    const idx = segments.findIndex((s) => s.to >= pubDate.to);
    const prev = idx > 0 ? segments[idx - 1] : undefined;
    if (usable(prev) && prev.text !== author && !QUAL_RE.test(prev.text)) source = prev.text;
  }
  if (!source) {
    const pub = segments.find((s) => usable(s) && PUB_RE.test(s.text) && s.text !== author);
    if (pub) source = pub.text;
  }
  // standard cites are period-separated elements, not comma segments: the
  // publication is the element after the title; a court case's title is
  // its "X v. Y" element and its publication the reporter element.
  if (short && isStandardShort(text, short)) {
    const els = citeElements(text, short.to);
    if (title) {
      const i = els.findIndex((e) => e.from >= title!.to - 1);
      const next = i >= 0 ? els[i] : undefined;
      if (next && usable(next) && !/^(?:https?:|www\.|doi:)/i.test(next.text)) source = next.text.replace(/\.$/, '');
    } else {
      const caseAt = els.findIndex((e) => /\sv\.\s|^ex parte\b|^in re\b/i.test(e.text));
      if (caseAt >= 0) title = { from: els[caseAt]!.from, to: els[caseAt]!.to, text: els[caseAt]!.text.replace(/\.$/, '') };
      const rep = els.find((e) => REPORTER_RE.test(e.text));
      if (rep) source = rep.text.replace(/\.$/, '');
    }
  }

  const lastNames = short ? short.authors.map(lastWordOf) : author ? authorLastNames(author) : [];

  let rest = text;
  for (const s of [...urls, ...(accessDate ? [accessDate] : []), ...(signature ? [signature] : [])].sort((a, b) => b.from - a.from)) {
    rest = rest.slice(0, s.from) + rest.slice(s.to);
  }
  const urlOnly = urls.length > 0 && rest.replace(/[\s[\]().,;:<>\-–—|]/g, '').replace(new RegExp(OBJ, 'g'), '') === '';

  return { text, short, longFrom, long, author, lastNames, title, source, dates, pubDate, noDate, urls, accessDate, signature, urlOnly };
}

/** A court reporter citation: "351 U.S. 570", "512 So. 2d 880", "5 F.4th 12". */
export const REPORTER_RE = /\b\d{1,4}\s+(?:U\.\s?S\.|S\.\s?Ct\.|L\.\s?Ed\.(?:\s?2d)?|F\.(?:\s?Supp\.)?(?:\s?\d(?:d|th))?|So\.(?:\s?\d(?:d|th))?|[A-Z][A-Za-z]*\.(?:\s?[A-Z][A-Za-z]*\.)+(?:\s?\d(?:d|th))?|[A-Z][A-Za-z]*\.\s?\d(?:d|th))\s+\d{1,5}\b/;

/**
 * A standard-shaped short cite: the oral cite's year written with an
 * apostrophe ("’25", "’5-9") and the cite going on with a period
 * ("Mara Quill ’25. Undergraduate student…"), not a bracket or comma.
 */
export function isStandardShort(text: string, s: ShortCite): boolean {
  // A four-digit year is standard too when two digits would misread it
  // ("John Smith 1920. Professor…", see oralDateToken).
  return (/^['’]/.test(s.date.text) || (s.inline && /^\d{4}$/.test(s.date.text))) && /^\.(?:\s|$)/.test(text.slice(s.to));
}

/** Whether a parsed cite is in the standard style shape (see `isStandardShort`). */
export function isStandardCite(p: ParsedCite): boolean {
  return !!p.short && isStandardShort(p.text, p.short);
}

/** Abbreviations a standard element may contain before a space ("vol. 35",
 *  "Case v. Name", "U.S.", "J. Smith"). */
const ELEMENT_ABBR = /\b(?:vol|no|nos|pp?|ch|v|vs|et|al|mr|mrs|ms|dr|jr|sr|st|inc|co|corp|ltd|ed|eds|dept|univ|u\.s|so|supp|ct|cir|app|mach)\.$/i;
/** A single capital initial ("J.", "U.S."), case-sensitive. */
const ELEMENT_INITIAL = /(?:^|[\s.])\p{Lu}\.$/u;

/** The period-separated elements of a standard cite after `from`. */
export function citeElements(text: string, from: number): CiteSpan[] {
  const out: CiteSpan[] = [];
  let start = from;
  while (start < text.length && /[\s.]/.test(text[start]!)) start++;
  let inQuote = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    let closing = false;
    if (c === '“') inQuote = true;
    else if (c === '”') (inQuote = false), (closing = true);
    else if (c === '"') (closing = inQuote), (inQuote = !inQuote);
    if (inQuote || !(/[.?!]/.test(c) || closing)) continue;
    const next = text[i + 1];
    if (next !== undefined && next !== ' ') continue;
    // (A URL's own dots are never followed by a space.)
    const tail = text.slice(Math.max(start, i - 6), i + 1);
    if (c === '.' && (ELEMENT_ABBR.test(tail) || ELEMENT_INITIAL.test(tail))) continue;
    out.push(trimSpan(text, start, i + 1, 0));
    start = i + 1;
    while (start < text.length && text[start] === ' ') start++;
    i = start - 1;
  }
  if (start < text.length) out.push(trimSpan(text, start, text.length, 0));
  return out.filter((e) => e.text.length > 0);
}

const QUAL_RE = /\b(?:professor|prof\.|fellow|director|ph\.?d|j\.?d|is a|was a|at the|lecturer|researcher|analyst|editor|reporter|author|chair|president|senior|associate|assistant|student|candidate|dean|scholar|correspondent|columnist|former)\b/i;
const PUB_RE = /\b(?:journal|review|times|post|news|press|institute|institution|report|foundation|quarterly|magazine|policy|affairs|studies|center|centre|council|bulletin|proceedings|law|tribune|herald|gazette|daily|weekly|monthly|economist|atlantic|guardian|reuters|bloomberg|politico|wire|blog|podcast|university|congress|senate|committee|agency|department|ministry|commission|bank|fund|rand|brookings|heritage|cato|hoover|chatham|nber|cbo|crs|gao|un|who|imf)\b|\.(?:com|org|edu|gov|net)\b/i;

function lastWordOf(name: string): string {
  return lastNameOf(name.trim()).last;
}

/** Last names in a full author string ("John Smith & Ann Lee" → Smith, Lee). */
export function authorLastNames(author: string): string[] {
  const { names } = splitNameBlock(author.replace(/^(?:Dr|Prof|Professor|Sen|Senator|Rep|Gen|Col|Amb|Ambassador)\.?\s+/, ''));
  return names.map((n) => lastWordOf(n.text));
}

/** Fold a name for comparison: case, accents, curly apostrophes. */
export function foldName(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[’']/g, "'")
    .toLowerCase()
    .trim();
}

// ---------------------------------------------------------------- formatting

/** 'standard' is the team guide's curly-apostrophe year ("’25"); the setting
 *  offers the other three for classic cites. */
export type ShortCiteFormat = 'yy' | 'yyyy' | 'apos' | 'standard';
export type CiteDateFormat = 'mdy-dash' | 'mdy-slash' | 'iso' | 'long';

/** The year as the short cite should show it. Two-digit forms fall back to
 *  four digits for years a two-digit token would read as the next century. */
export function formatShortYear(year: number, fmt: ShortCiteFormat, nowYear: number): string {
  if (fmt === 'yyyy') return String(year);
  // Two digits only when they read back as the same year: 2035 (future)
  // and 1910 (a century back) keep four digits.
  if (expandTwoDigitYear(year % 100, nowYear) !== year) return String(year);
  const yy = String(year % 100).padStart(2, '0');
  return fmt === 'apos' ? `'${yy}` : fmt === 'standard' ? `’${yy}` : yy;
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function formatCiteDate(d: { year: number; month: number | null; day: number | null }, fmt: CiteDateFormat): string {
  const { year, month, day } = d;
  if (month === null) return String(year);
  if (day === null) {
    if (fmt === 'long') return `${MONTH_NAMES[month - 1]} ${year}`;
    if (fmt === 'iso') return `${year}-${String(month).padStart(2, '0')}`;
    return `${month}${fmt === 'mdy-slash' ? '/' : '-'}${year}`;
  }
  switch (fmt) {
    case 'mdy-slash': return `${month}/${day}/${year}`;
    case 'iso': return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    case 'long': return `${MONTH_NAMES[month - 1]} ${day}, ${year}`;
    default: return `${month}-${day}-${year}`;
  }
}

export function formatToday(now: Date, fmt: CiteDateFormat): string {
  return formatCiteDate({ year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() }, fmt);
}

/** "Smith", "Smith & Jones", "Smith et al." from last names. */
export function joinShortNames(authors: readonly string[], etAl: boolean): string {
  if (authors.length === 0) return '';
  if (etAl || authors.length > 2) return `${authors[0]} et al.`;
  return authors.join(' & ');
}

/** Title-case a name written in capitals ("SMITH" → "Smith",
 *  "O'NEIL" → "O'Neil", "SMITH-JONES" → "Smith-Jones"). */
export function titleCaseName(s: string): string {
  return s.toLowerCase().replace(/(^|[\s'’\-])(\p{L})/gu, (_m, p: string, c: string) => p + c.toUpperCase());
}
