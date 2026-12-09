/**
 * Card from URL / text: read the free scholarly metadata services into one
 * record shape. Pure parsing (JSON.parse / DOMParser), no network: the
 * caller (card-resolve.ts) fetches, these functions only read answers.
 *
 *   Crossref   api.crossref.org/works/{doi}        (and ?query.bibliographic=)
 *   OpenAlex   api.openalex.org/works/doi:{doi}    (abstract, open-access links)
 *   arXiv      export.arxiv.org/api/query?id_list= (Atom XML)
 *   PubMed     eutils … efetch.fcgi?db=pubmed      (PubMed XML)
 *   PMC        eutils … efetch.fcgi?db=pmc         (JATS XML, full text when open)
 *   Semantic Scholar  api.semanticscholar.org/graph/v1/paper/DOI:{doi}
 *   publisher pages   citation_doi / citation_pdf_url / abstract meta tags
 *
 * Every string is whitespace-tidied and length-capped: answers come from
 * outside and are treated as data only.
 */

import type { ArticleAuthor, ArticleDate } from './article-extract.js';
import { cleanName, parseLooseDate } from './article-extract.js';
import { cleanParagraph } from './article-text.js';
import { findDoi, parseArxivId } from './source-id.js';

export interface OaLink {
  url: string;
  /** Who serves it, for the dialog ("arXiv", "PubMed Central", a repository name). */
  via: string;
  pdf: boolean;
}

export interface ScholarRecord {
  title: string;
  authors: ArticleAuthor[];
  date: ArticleDate | null;
  journal: string;
  publisher: string;
  doi: string;
  abstract: string[];
  oa: OaLink[];
  pmid: string;
  pmcid: string;
  arxivId: string;
  landingUrl: string;
  /** Journal volume / issue / pages ("35", "2", "324-333"), when known. */
  volume?: string;
  issue?: string;
  pages?: string;
}

export const emptyRecord = (): ScholarRecord => ({
  title: '',
  authors: [],
  date: null,
  journal: '',
  publisher: '',
  doi: '',
  abstract: [],
  oa: [],
  pmid: '',
  pmcid: '',
  arxivId: '',
  landingUrl: '',
});

type Json = Record<string, unknown>;

const MAX_FIELD = 600;
const ws = (s: unknown): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, MAX_FIELD) : '');
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const firstStr = (v: unknown): string => (typeof v === 'string' ? ws(v) : ws(arr(v).find((x) => typeof x === 'string')));
const httpUrl = (s: unknown): string => {
  const t = typeof s === 'string' ? s.trim() : '';
  return /^https?:\/\/[^\s<>"]+$/i.test(t) && t.length <= 2048 ? t : '';
};

function parseJson(text: string): Json | null {
  try {
    const v: unknown = JSON.parse(text);
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

/** "Title: Subtitle" from Crossref's title + subtitle arrays. */
function joinTitle(title: string, subtitle: string): string {
  if (!subtitle || title.toLowerCase().includes(subtitle.toLowerCase())) return title;
  return /[:?!.]$/.test(title) ? `${title} ${subtitle}` : `${title}: ${subtitle}`;
}

/** Paragraphs from an abstract carrying JATS / HTML tags (Crossref, PubMed). */
export function abstractParagraphs(raw: string): string[] {
  if (!raw) return [];
  const blocks = raw
    .slice(0, 50_000)
    .replace(/<(?:jats:)?title>\s*abstract\s*<\/(?:jats:)?title>/gi, '')
    .split(/<\/(?:jats:)?p>|<\/(?:jats:)?sec>|\n\s*\n/i)
    .map((b) => b.replace(/<[^>]*>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&'))
    .map((b) => cleanParagraph(b).replace(/^abstract[:.\s]+(?=\p{Lu})/iu, ''))
    .filter((b) => b.length > 0 && !/^abstract$/i.test(b));
  return blocks;
}

function dateFromParts(v: unknown): ArticleDate | null {
  if (!isObj(v)) return null;
  const parts = arr(arr(v['date-parts'])[0]);
  const [y, m, d] = parts.map((x) => (typeof x === 'number' ? x : typeof x === 'string' ? parseInt(x, 10) : NaN));
  if (!y || !Number.isFinite(y) || y < 1500 || y > 2200) return null;
  const month = m && m >= 1 && m <= 12 ? m : null;
  const day = month && d && d >= 1 && d <= 31 ? d : null;
  return { year: y, month, day };
}

function personName(given: string, family: string, literal: string): string {
  const full = literal || [given, family].filter(Boolean).join(' ');
  return cleanName(full);
}

// ---------------------------------------------------------------- Crossref

function crossrefWork(m: Json): ScholarRecord {
  const r = emptyRecord();
  r.doi = (findDoi(ws(m['DOI'])) ?? '').toLowerCase();
  r.title = joinTitle(firstStr(m['title']), firstStr(m['subtitle']));
  for (const a of arr(m['author'])) {
    if (!isObj(a)) continue;
    const name = personName(ws(a['given']), ws(a['family']), ws(a['name']));
    if (!name) continue;
    const aff = arr(a['affiliation']).map((x) => (isObj(x) ? ws(x['name']) : '')).find(Boolean) ?? '';
    r.authors.push({ name, qual: aff });
  }
  r.date = dateFromParts(m['issued']) ?? dateFromParts(m['published']) ?? dateFromParts(m['published-print']) ?? dateFromParts(m['published-online']) ?? dateFromParts(m['created']);
  r.journal = firstStr(m['container-title']);
  r.publisher = ws(m['publisher']);
  setBiblio(r, ws(m['volume']), ws(m['issue']), ws(m['page']));
  r.abstract = abstractParagraphs(typeof m['abstract'] === 'string' ? m['abstract'] : '');
  r.landingUrl = httpUrl(m['URL']) || (r.doi ? `https://doi.org/${r.doi}` : '');
  return r;
}

/** Volume / issue / pages, kept only when they look like numbers. */
function setBiblio(r: ScholarRecord, volume: string, issue: string, pages: string): void {
  if (/^[\w.\-–]{1,12}$/.test(volume)) r.volume = volume;
  if (/^[\w.\-–/]{1,12}$/.test(issue)) r.issue = issue;
  if (/^[A-Za-z]?\d{1,6}(?:\s*[-–]\s*[A-Za-z]?\d{1,6})?$/.test(pages)) r.pages = pages.replace(/\s*[-–]\s*/, '–');
}

/** api.crossref.org/works/{doi} → record, or null when the answer is not one work. */
export function fromCrossref(text: string): ScholarRecord | null {
  const j = parseJson(text);
  const m = j && isObj(j['message']) ? (j['message'] as Json) : null;
  if (!m || (!m['DOI'] && !m['title'])) return null;
  return crossrefWork(m);
}

/** Lowercase words of 3+ letters (title matching). */
function words(s: string): string[] {
  return (s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[\p{L}\p{N}]{3,}/gu) ?? []);
}

/** Share of the title's words that appear in the query (0..1). */
export function titleCoverage(title: string, query: string): number {
  const tw = words(title);
  if (tw.length === 0) return 0;
  const q = new Set(words(query));
  return tw.filter((w) => q.has(w)).length / tw.length;
}

/**
 * ?query.bibliographic= → the best work, only when its title is plainly in
 * the query (most of the title's words present), so an arbitrary sentence
 * never turns into somebody's paper.
 */
export function fromCrossrefSearch(text: string, query: string): ScholarRecord | null {
  const j = parseJson(text);
  const items = j && isObj(j['message']) ? arr((j['message'] as Json)['items']) : [];
  let best: { rec: ScholarRecord; cov: number } | null = null;
  for (const it of items.slice(0, 5)) {
    if (!isObj(it)) continue;
    const rec = crossrefWork(it);
    if (!rec.title) continue;
    const cov = titleCoverage(rec.title, query);
    // Both ways: most of the title is in the query, and the title is a real
    // share of the query (a two-word title inside a long sentence is chance).
    const back = titleCoverage(query, rec.title);
    const ok = cov >= 0.8 && ((words(rec.title).length >= 4 && back >= 0.3) || back >= 0.6);
    if (ok && (!best || cov > best.cov)) best = { rec, cov };
  }
  return best?.rec ?? null;
}

// ---------------------------------------------------------------- OpenAlex

/** OpenAlex's abstract_inverted_index → text. Positions are capped (hostile input). */
export function invertedAbstract(index: unknown): string {
  if (!isObj(index)) return '';
  const slots: string[] = [];
  let count = 0;
  for (const [word, positions] of Object.entries(index)) {
    for (const p of arr(positions)) {
      if (typeof p !== 'number' || !Number.isInteger(p) || p < 0 || p >= 20_000) continue;
      if (++count > 20_000) break;
      slots[p] = word;
    }
  }
  return slots.filter((w) => typeof w === 'string').join(' ');
}

function locationVia(loc: Json, fallback: string): string {
  const src = isObj(loc['source']) ? (loc['source'] as Json) : null;
  return ws(src?.['display_name']) || fallback;
}

export function fromOpenAlex(text: string): ScholarRecord | null {
  const w = parseJson(text);
  if (!w || (!w['id'] && !w['title'] && !w['display_name'])) return null;
  const r = emptyRecord();
  r.doi = findDoi(ws(w['doi'])) ?? '';
  r.title = ws(w['title']) || ws(w['display_name']);
  for (const a of arr(w['authorships'])) {
    if (!isObj(a)) continue;
    const au = isObj(a['author']) ? (a['author'] as Json) : {};
    const name = cleanName(ws(au['display_name']) || ws(a['raw_author_name']));
    if (!name) continue;
    const inst = arr(a['institutions']).map((x) => (isObj(x) ? ws(x['display_name']) : '')).find(Boolean) ?? '';
    const raw = arr(a['raw_affiliation_strings']).map(ws).find(Boolean) ?? '';
    r.authors.push({ name, qual: inst || raw });
  }
  r.date = parseLooseDate(ws(w['publication_date'])) ?? (typeof w['publication_year'] === 'number' ? { year: w['publication_year'], month: null, day: null } : null);
  const primary = isObj(w['primary_location']) ? (w['primary_location'] as Json) : null;
  const psrc = primary && isObj(primary['source']) ? (primary['source'] as Json) : null;
  r.journal = ws(psrc?.['display_name']);
  r.publisher = ws(psrc?.['host_organization_name']);
  const bib = isObj(w['biblio']) ? (w['biblio'] as Json) : {};
  const fp = ws(bib['first_page']);
  const lp = ws(bib['last_page']);
  setBiblio(r, ws(bib['volume']), ws(bib['issue']), fp && lp && lp !== fp ? `${fp}-${lp}` : fp);
  r.landingUrl = httpUrl(primary?.['landing_page_url']);
  const abs = invertedAbstract(w['abstract_inverted_index']);
  r.abstract = abs ? abstractParagraphs(abs) : [];
  const ids = isObj(w['ids']) ? (w['ids'] as Json) : {};
  r.pmid = /(\d{1,9})\/?$/.exec(ws(ids['pmid']))?.[1] ?? '';
  r.pmcid = /(PMC\d{3,9})/i.exec(ws(ids['pmcid']))?.[1]?.toUpperCase() ?? '';
  // Open-access copies: the best location first, then every other OA location.
  const seen = new Set<string>();
  const add = (url: string, via: string, pdf: boolean): void => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    r.oa.push({ url, via, pdf });
  };
  const locs = [w['best_oa_location'], ...arr(w['locations'])].filter(isObj) as Json[];
  for (const loc of locs) {
    if (loc['is_oa'] === false) continue;
    const via = locationVia(loc, 'an open-access repository');
    add(httpUrl(loc['pdf_url']), via, true);
  }
  for (const loc of locs) {
    if (loc['is_oa'] === false) continue;
    add(httpUrl(loc['landing_page_url']), locationVia(loc, 'an open-access repository'), false);
  }
  const oaInfo = isObj(w['open_access']) ? (w['open_access'] as Json) : null;
  if (oaInfo && oaInfo['is_oa'] === true) add(httpUrl(oaInfo['oa_url']), 'an open-access copy', /\.pdf(?:$|[?#])/i.test(ws(oaInfo['oa_url'])));
  for (const loc of locs) {
    const arx = /arxiv\.org\/(?:abs|pdf)\/([^\s?#]+?)(?:\.pdf)?$/i.exec(httpUrl(loc['landing_page_url']) || httpUrl(loc['pdf_url']));
    if (arx && !r.arxivId) r.arxivId = parseArxivId(arx[1]!) ?? '';
  }
  return r;
}

// ---------------------------------------------------------------- Semantic Scholar

export function fromSemanticScholar(text: string): ScholarRecord | null {
  const p = parseJson(text);
  if (!p || (!p['paperId'] && !p['title'])) return null;
  const r = emptyRecord();
  r.title = ws(p['title']);
  for (const a of arr(p['authors'])) if (isObj(a) && ws(a['name'])) r.authors.push({ name: cleanName(ws(a['name'])), qual: '' });
  r.date = parseLooseDate(ws(p['publicationDate'])) ?? (typeof p['year'] === 'number' ? { year: p['year'], month: null, day: null } : null);
  r.journal = ws(p['venue']);
  const ext = isObj(p['externalIds']) ? (p['externalIds'] as Json) : {};
  r.doi = findDoi(ws(ext['DOI'])) ?? '';
  r.arxivId = parseArxivId(ws(ext['ArXiv'])) ?? '';
  r.pmid = /^\d{1,9}$/.test(ws(ext['PubMed'])) ? ws(ext['PubMed']) : '';
  r.abstract = abstractParagraphs(ws(p['abstract']) ? String(p['abstract']).slice(0, 50_000) : '');
  const oa = isObj(p['openAccessPdf']) ? (p['openAccessPdf'] as Json) : null;
  const url = httpUrl(oa?.['url']);
  if (url) r.oa.push({ url, via: 'Semantic Scholar', pdf: true });
  return r;
}

// ---------------------------------------------------------------- XML helpers

function parseXml(text: string): Document | null {
  if (!text || text.length > 10 * 1024 * 1024) return null;
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) return null;
  return doc;
}

/** Descendants by local name (ignores namespaces / prefixes). */
function all(el: Element | Document, name: string): Element[] {
  return Array.from(el.getElementsByTagName('*')).filter((e) => e.localName === name);
}
function one(el: Element | Document, name: string): Element | null {
  return all(el, name)[0] ?? null;
}
/** Direct children by local name. */
function kids(el: Element, name: string): Element[] {
  return Array.from(el.children).filter((e) => e.localName === name);
}
const txt = (el: Element | null | undefined): string => ws(el?.textContent ?? '');

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
function monthOf(s: string): number | null {
  if (/^\d{1,2}$/.test(s)) {
    const n = +s;
    return n >= 1 && n <= 12 ? n : null;
  }
  const i = MONTHS.indexOf(s.slice(0, 3).toLowerCase());
  return i >= 0 ? i + 1 : null;
}
function ymd(el: Element | null): ArticleDate | null {
  if (!el) return null;
  const year = parseInt(txt(one(el, 'Year') ?? one(el, 'year')), 10);
  if (!year || year < 1500 || year > 2200) {
    const loose = txt(one(el, 'MedlineDate'));
    return loose ? parseLooseDate(loose) : null;
  }
  const month = monthOf(txt(one(el, 'Month') ?? one(el, 'month')));
  const dayN = parseInt(txt(one(el, 'Day') ?? one(el, 'day')), 10);
  return { year, month, day: month && dayN >= 1 && dayN <= 31 ? dayN : null };
}

// ---------------------------------------------------------------- arXiv

export function fromArxiv(text: string): ScholarRecord | null {
  const doc = parseXml(text);
  const entry = doc ? one(doc, 'entry') : null;
  if (!entry) return null;
  const id = parseArxivId(/arxiv\.org\/abs\/(.+)$/.exec(txt(kids(entry, 'id')[0]))?.[1] ?? '');
  const title = txt(kids(entry, 'title')[0]);
  if (!id || !title || /^error$/i.test(title)) return null;
  const r = emptyRecord();
  r.arxivId = id;
  r.title = title;
  for (const a of kids(entry, 'author')) {
    const name = cleanName(txt(kids(a, 'name')[0]));
    if (name) r.authors.push({ name, qual: txt(kids(a, 'affiliation')[0]) });
  }
  r.date = parseLooseDate(txt(kids(entry, 'published')[0]));
  r.doi = findDoi(txt(kids(entry, 'doi')[0])) ?? '';
  const jref = txt(kids(entry, 'journal_ref')[0]);
  // "Phys. Rev. D 76, 013009 (2007)" → "Phys. Rev. D".
  r.journal = jref ? jref.replace(/[\s,(]+\d{4}\)?.*$/, '').replace(/\s+\d+(?:\s*\(\d+\))?$/, '') : '';
  r.publisher = 'arXiv';
  r.abstract = abstractParagraphs(entry ? (kids(entry, 'summary')[0]?.textContent ?? '') : '');
  r.landingUrl = `https://arxiv.org/abs/${id}`;
  r.oa.push({ url: `https://arxiv.org/pdf/${id}`, via: 'arXiv', pdf: true });
  return r;
}

// ---------------------------------------------------------------- PubMed

export function fromPubmed(text: string): ScholarRecord | null {
  const doc = parseXml(text);
  const art = doc ? one(doc, 'PubmedArticle') : null;
  const article = art ? one(art, 'Article') : null;
  if (!art || !article) return null;
  const r = emptyRecord();
  r.pmid = txt(one(art, 'PMID'));
  r.title = txt(one(article, 'ArticleTitle')).replace(/\.$/, '');
  for (const a of all(article, 'Author')) {
    const collective = txt(one(a, 'CollectiveName'));
    const name = collective || cleanName([txt(one(a, 'ForeName')) || txt(one(a, 'Initials')), txt(one(a, 'LastName'))].filter(Boolean).join(' '));
    if (!name) continue;
    r.authors.push({ name, qual: txt(one(a, 'Affiliation')) });
  }
  const journal = one(article, 'Journal');
  r.journal = txt(journal ? one(journal, 'Title') : null);
  r.date = ymd(journal ? one(journal, 'PubDate') : null) ?? ymd(one(article, 'ArticleDate'));
  r.abstract = all(article, 'AbstractText')
    .map((p) => {
      const label = ws(p.getAttribute('Label'));
      const body = cleanParagraph(p.textContent ?? '');
      return label && body ? `${label.charAt(0)}${label.slice(1).toLowerCase()}: ${body}` : body;
    })
    .filter(Boolean);
  for (const idEl of all(art, 'ArticleId')) {
    const type = idEl.getAttribute('IdType');
    if (type === 'doi' && !r.doi) r.doi = findDoi(txt(idEl)) ?? '';
    if (type === 'pmc' && !r.pmcid) r.pmcid = /^PMC\d{3,9}$/i.test(txt(idEl)) ? txt(idEl).toUpperCase() : '';
  }
  r.landingUrl = r.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${r.pmid}/` : '';
  return r;
}

// ---------------------------------------------------------------- PMC (JATS)

/** Body paragraphs of a JATS article: section text only, no tables, figures, formulas or reference markers. */
function jatsBody(body: Element): string[] {
  const clone = body.cloneNode(true) as Element;
  for (const e of Array.from(clone.getElementsByTagName('*'))) {
    const n = e.localName;
    if (n === 'table-wrap' || n === 'fig' || n === 'disp-formula' || n === 'supplementary-material' || n === 'fn-group' || n === 'ref-list') e.remove();
    else if (n === 'xref' && e.getAttribute('ref-type') === 'bibr' && /^[\s\d,–\-[\]()]*$/.test(e.textContent ?? '')) e.remove();
  }
  return all(clone, 'p')
    .filter((p) => !all(p, 'p').length)
    .map((p) => cleanParagraph(p.textContent ?? ''))
    .filter((p) => p.length > 0);
}

/** efetch db=pmc (JATS) → record with full-text paragraphs (empty when PMC holds no open text). */
export function fromPmcJats(text: string): { record: ScholarRecord; body: string[] } | null {
  const doc = parseXml(text);
  const article = doc ? one(doc, 'article') : null;
  if (!article) return null;
  const meta = one(article, 'article-meta');
  if (!meta) return null;
  const r = emptyRecord();
  for (const idEl of all(meta, 'article-id')) {
    const t = idEl.getAttribute('pub-id-type');
    const v = txt(idEl);
    if (t === 'doi') r.doi = findDoi(v) ?? '';
    else if (t === 'pmid') r.pmid = /^\d{1,9}$/.test(v) ? v : '';
    else if (t === 'pmc' || t === 'pmcid') r.pmcid = v.toUpperCase().startsWith('PMC') ? v.toUpperCase() : `PMC${v}`;
  }
  r.title = txt(one(meta, 'article-title'));
  const affs = new Map<string, string>();
  for (const aff of all(article, 'aff')) {
    const c = aff.cloneNode(true) as Element;
    for (const l of all(c, 'label')) l.remove();
    const v = txt(c).replace(/^[\s,;]+/, '');
    if (v) affs.set(aff.getAttribute('id') ?? `#${affs.size}`, v);
  }
  for (const c of all(meta, 'contrib')) {
    if ((c.getAttribute('contrib-type') ?? 'author') !== 'author') continue;
    const nm = one(c, 'name');
    const name = nm ? cleanName([txt(one(nm, 'given-names')), txt(one(nm, 'surname'))].filter(Boolean).join(' ')) : txt(one(c, 'collab'));
    if (!name) continue;
    const rid = all(c, 'xref').find((x) => x.getAttribute('ref-type') === 'aff')?.getAttribute('rid') ?? '';
    const qual = (rid && affs.get(rid.split(/\s+/)[0]!)) || txt(one(c, 'aff')) || (affs.size === 1 ? [...affs.values()][0]! : '');
    r.authors.push({ name, qual });
  }
  const dates = all(meta, 'pub-date');
  const pick =
    dates.find((d) => /^(?:epub|pub)$/.test(d.getAttribute('pub-type') ?? d.getAttribute('date-type') ?? '')) ??
    dates.find((d) => (d.getAttribute('pub-type') ?? d.getAttribute('date-type')) === 'ppub') ??
    dates[0] ??
    null;
  r.date = ymd(pick);
  r.journal = txt(one(article, 'journal-title'));
  r.publisher = txt(one(article, 'publisher-name'));
  const abs = one(meta, 'abstract');
  r.abstract = abs ? all(abs, 'p').map((p) => cleanParagraph(p.textContent ?? '')).filter(Boolean) : [];
  r.landingUrl = r.pmcid ? `https://pmc.ncbi.nlm.nih.gov/articles/${r.pmcid}/` : '';
  const body = one(article, 'body');
  return { record: r, body: body ? jatsBody(body) : [] };
}

// ---------------------------------------------------------------- publisher pages

export interface PageScholar {
  doi: string;
  pdfUrl: string;
  abstract: string[];
  arxivId: string;
  pmid: string;
}

function metaValues(doc: Document, ...names: string[]): string[] {
  const want = new Set(names.map((n) => n.toLowerCase()));
  return Array.from(doc.querySelectorAll('meta'))
    .filter((m) => want.has((m.getAttribute('name') ?? m.getAttribute('property') ?? '').toLowerCase()))
    .map((m) => ws(m.getAttribute('content')))
    .filter(Boolean);
}

/**
 * The scholarly identifiers a publisher page carries in its head (Highwire
 * citation_*, Dublin Core, PRISM, bepress, JSON-LD), served even when the
 * article itself sits behind a paywall, plus its visible abstract.
 */
export function pageScholar(doc: Document, pageUrl: string): PageScholar {
  const doiCandidates = [
    ...metaValues(doc, 'citation_doi', 'prism.doi', 'bepress_citation_doi', 'dc.identifier', 'dcterms.identifier', 'dc.identifier.doi', 'eprints.id_number'),
  ];
  for (const s of Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))) {
    const m = /"(?:identifier|sameAs|@id|doi)"\s*:\s*"([^"]*10\.\d{4,9}\/[^"]+)"/.exec((s.textContent ?? '').slice(0, 200_000));
    if (m) doiCandidates.push(m[1]!);
  }
  let doi = '';
  for (const c of doiCandidates) {
    const d = findDoi(c);
    if (d) {
      doi = d;
      break;
    }
  }
  let pdfUrl = '';
  for (const c of metaValues(doc, 'citation_pdf_url', 'eprints.document_url', 'bepress_citation_pdf_url')) {
    try {
      const u = new URL(c, pageUrl || undefined);
      if (u.protocol === 'https:' || u.protocol === 'http:') {
        pdfUrl = u.href;
        break;
      }
    } catch {
      /* skip */
    }
  }
  let abstract: string[] = [];
  const absMeta = metaValues(doc, 'citation_abstract', 'dc.description', 'dcterms.abstract', 'eprints.abstract').find((v) => v.length > 120);
  const absEl = doc.querySelector('section.abstract, div.abstract, #abstract, [class*="abstract-content"], [id^="abstract"], [class~="Abstract"], [itemprop="description"]');
  if (absEl) {
    const ps = Array.from(absEl.querySelectorAll('p')).map((p) => cleanParagraph(p.textContent ?? '')).filter((p) => p.length > 0);
    abstract = ps.length > 0 ? ps : abstractParagraphs(absEl.textContent ?? '');
  }
  if (abstract.join(' ').length < 120 && absMeta) abstract = abstractParagraphs(absMeta);
  const arxivId = parseArxivId(metaValues(doc, 'citation_arxiv_id')[0] ?? '') ?? '';
  const pmid = metaValues(doc, 'citation_pmid').find((v) => /^\d{1,9}$/.test(v)) ?? '';
  return { doi, pdfUrl, abstract, arxivId, pmid };
}

// ---------------------------------------------------------------- merging

/** Author list: the first source that has names; quals filled from later sources by name. */
function mergeAuthors(lists: ArticleAuthor[][]): ArticleAuthor[] {
  const base = lists.find((l) => l.length > 0);
  if (!base) return [];
  const out = base.map((a) => ({ ...a }));
  const lastOf = (n: string): string => n.toLowerCase().split(/\s+/).pop() ?? '';
  for (const list of lists) {
    for (const a of list) {
      if (!a.qual) continue;
      const hit = out.find((o) => !o.qual && lastOf(o.name) === lastOf(a.name));
      if (hit) hit.qual = a.qual;
    }
  }
  return out;
}

/** Combine records, strongest first: first non-empty field wins; OA links are pooled. */
export function mergeRecords(...recs: Array<ScholarRecord | null | undefined>): ScholarRecord {
  const rs = recs.filter((r): r is ScholarRecord => !!r);
  const r = emptyRecord();
  const pick = <K extends keyof ScholarRecord>(k: K): ScholarRecord[K] | undefined => rs.map((x) => x[k]).find((v) => (Array.isArray(v) ? v.length > 0 : !!v));
  r.title = pick('title') ?? '';
  r.authors = mergeAuthors(rs.map((x) => x.authors));
  // Dates: the most precise of the strongest sources that agree on the year.
  const dates = rs.map((x) => x.date).filter((d): d is ArticleDate => !!d);
  const year = dates[0]?.year;
  r.date = dates.filter((d) => d.year === year).sort((a, b) => (b.day ? 2 : b.month ? 1 : 0) - (a.day ? 2 : a.month ? 1 : 0))[0] ?? null;
  r.journal = pick('journal') ?? '';
  r.publisher = pick('publisher') ?? '';
  r.doi = pick('doi') ?? '';
  // The longest abstract (Crossref's are often truncated or missing).
  r.abstract = rs.map((x) => x.abstract).sort((a, b) => b.join(' ').length - a.join(' ').length)[0] ?? [];
  r.pmid = pick('pmid') ?? '';
  r.pmcid = pick('pmcid') ?? '';
  r.arxivId = pick('arxivId') ?? '';
  r.landingUrl = pick('landingUrl') ?? '';
  // Volume / issue / pages travel together, from the first record with a volume.
  const bib = rs.find((x) => x.volume) ?? rs.find((x) => x.issue || x.pages);
  if (bib?.volume) r.volume = bib.volume;
  if (bib?.issue) r.issue = bib.issue;
  if (bib?.pages) r.pages = bib.pages;
  const seen = new Set<string>();
  for (const x of rs) for (const l of x.oa) if (!seen.has(l.url)) (seen.add(l.url), r.oa.push(l));
  return r;
}
