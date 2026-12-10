/**
 * Card from URL / text: turn a DOI, arXiv / PubMed / PMC id, scholarly URL,
 * title / reference string or plain URL into cite fields plus the text it
 * is legal to read.
 *
 * Cite: Crossref and OpenAlex (and arXiv / PubMed for their ids), merged,
 * with the publisher page's own meta tags as a fallback. These work for
 * paywalled papers too: the metadata is public even when the text is not.
 *
 * Text, first that works:
 *   1. the publisher's page, when it serves the full text (or a PDF);
 *   2. an open-access copy: arXiv PDF, PubMed Central full text, OpenAlex's
 *      open-access locations, Semantic Scholar's open-access PDF;
 *   3. the abstract, with a note that only the abstract is free.
 * Nothing here gets around a paywall: every request is an ordinary,
 * credential-free fetch through the main process (article-fetch.ts), and
 * no shadow library is ever asked.
 *
 * Network and PDF reading are injected, so tests run on recorded answers.
 */

import { extractArticle, isLoginHandle, isRolePhrase, sameAuthor, shortenAffiliation, splitNames, type ArticleDate, type ArticleMeta, type ExtractedArticle } from './article-extract.js';
import { outletFromUrl } from './cite-fix.js';
import { journalPublication } from './cite-format.js';
import { extractPdfText, type PdfExtract } from './pdf-text.js';
import {
  fromArxiv,
  fromCrossref,
  fromCrossrefSearch,
  fromOpenAlex,
  fromPmcJats,
  fromPubmed,
  fromSemanticScholar,
  mergeRecords,
  pageScholar,
  type OaLink,
  type PageScholar,
  type ScholarRecord,
} from './scholarly-meta.js';
import { findDoi, parseArxivId, type SourceId } from './source-id.js';

export interface FetchResult {
  ok: boolean;
  kind?: 'html' | 'pdf' | 'json' | 'xml';
  html?: string;
  text?: string;
  bytes?: Uint8Array;
  finalUrl?: string;
  error?: string;
  status?: number;
}
export type Fetcher = (url: string, mode?: 'page' | 'api') => Promise<FetchResult>;

export type OriginKind = 'publisher' | 'open-access' | 'pmc' | 'abstract' | 'none' | 'page' | 'pdf' | 'pasted';

export interface SourceOrigin {
  kind: OriginKind;
  /** Shown above the text in the dialog. */
  label: string;
  /** A second line, e.g. the abstract-only advice; '' for none. */
  note: string;
}

export type ResolvedArticle = ExtractedArticle & { unchecked: number[] };

export interface Resolved {
  article: ResolvedArticle;
  origin: SourceOrigin;
}

export interface ResolveDeps {
  fetch: Fetcher;
  pdfText?: (bytes: Uint8Array) => Promise<PdfExtract>;
  progress?: (msg: string) => void;
  now?: Date;
}

export const ABSTRACT_NOTE = 'Only the abstract is free; paste the full text to cut more.';
export const NO_TEXT_NOTE = 'No free text was found. The cite is filled in; paste the article text to cut it.';

const NCBI = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi';
/** A DOI in a URL path: only the characters that would break the URL are escaped. */
const doiPath = (doi: string): string => doi.replace(/[?#%\s]/g, (c) => encodeURIComponent(c));
const doiUrl = (doi: string): string => `https://doi.org/${doiPath(doi)}`;

export class ResolveError extends Error {}

// ---------------------------------------------------------------- small helpers

async function api(deps: ResolveDeps, url: string): Promise<string | null> {
  try {
    const r = await deps.fetch(url, 'api');
    return r.ok && typeof r.text === 'string' ? r.text : null;
  } catch {
    return null;
  }
}

async function page(deps: ResolveDeps, url: string): Promise<FetchResult | null> {
  try {
    const r = await deps.fetch(url, 'page');
    return r.ok ? r : r.error ? r : null;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function readPdf(deps: ResolveDeps, bytes: Uint8Array): Promise<PdfExtract | null> {
  deps.progress?.('Reading the PDF…');
  try {
    return await (deps.pdfText ?? ((b: Uint8Array) => extractPdfText(b)))(bytes);
  } catch {
    return null;
  }
}

const textLength = (ps: readonly string[]): number => ps.reduce((n, p) => n + p.length, 0);

/** A page that carries the article, not just the abstract and a login box. */
export function looksLikeFullText(paragraphs: readonly string[], abstract: readonly string[]): boolean {
  const total = textLength(paragraphs);
  return paragraphs.length >= 6 && total >= 2500 && total >= textLength(abstract) * 3;
}

/** Title block, author lines, affiliations at the top of a PDF; the references at its end. */
function pdfUnchecked(x: PdfExtract): number[] {
  const out = new Set(x.unchecked);
  x.paragraphs.slice(0, 10).forEach((p, i) => {
    if (p.split(/\s+/).length < 8 && !/[.!?"”]$/.test(p)) out.add(i);
  });
  return [...out].sort((a, b) => a - b);
}

function recordMeta(rec: ScholarRecord, fallback: ArticleMeta | null, url: string): ArticleMeta {
  const authors = rec.authors.length > 0 ? rec.authors.map((a) => ({ ...a, qual: shortenAffiliation(a.qual) })) : (fallback?.authors ?? []).map((a) => ({ ...a }));
  // The page's own quals ("Professor of Law at …") beat a registry's bare
  // affiliation: take the page's for each person it names.
  if (rec.authors.length > 0 && fallback) {
    for (const a of authors) {
      const hit = fallback.authors.find((b) => b.qual.trim() && sameAuthor(a.name, b.name));
      if (hit && (!a.qual || /\s(?:at|of)\s/i.test(hit.qual) || isRolePhrase(hit.qual))) a.qual = hit.qual;
    }
  }
  return {
    authors,
    date: rec.date ?? fallback?.date ?? null,
    title: rec.title || fallback?.title || '',
    // A journal carries its place: "Journal, vol. 35, no. 2, p. 324–333".
    publication: rec.journal ? journalPublication(rec.journal, rec.volume, rec.issue, rec.pages) : rec.publisher || fallback?.publication || '',
    url,
  };
}

const article = (meta: ArticleMeta, paragraphs: string[], unchecked: number[] = []): ResolvedArticle => ({ meta, paragraphs, unchecked });

// ---------------------------------------------------------------- lookups

async function crossref(deps: ResolveDeps, doi: string): Promise<ScholarRecord | null> {
  const t = await api(deps, `https://api.crossref.org/works/${doiPath(doi)}`);
  return t ? fromCrossref(t) : null;
}
async function openalex(deps: ResolveDeps, doi: string): Promise<ScholarRecord | null> {
  const t = await api(deps, `https://api.openalex.org/works/https://doi.org/${doiPath(doi)}`);
  return t ? fromOpenAlex(t) : null;
}
async function semanticScholar(deps: ResolveDeps, doi: string): Promise<ScholarRecord | null> {
  const t = await api(deps, `https://api.semanticscholar.org/graph/v1/paper/DOI:${doiPath(doi)}?fields=title,authors,year,venue,publicationDate,externalIds,openAccessPdf,abstract`);
  return t ? fromSemanticScholar(t) : null;
}
async function arxiv(deps: ResolveDeps, id: string): Promise<ScholarRecord | null> {
  const t = await api(deps, `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`);
  return t ? fromArxiv(t) : null;
}
async function pubmed(deps: ResolveDeps, pmid: string): Promise<ScholarRecord | null> {
  const t = await api(deps, `${NCBI}?db=pubmed&id=${encodeURIComponent(pmid)}&retmode=xml&tool=CardMirror`);
  return t ? fromPubmed(t) : null;
}
async function pmc(deps: ResolveDeps, pmcid: string): Promise<{ record: ScholarRecord; body: string[] } | null> {
  const t = await api(deps, `${NCBI}?db=pmc&id=${encodeURIComponent(pmcid.replace(/^PMC/i, ''))}&retmode=xml&tool=CardMirror`);
  return t ? fromPmcJats(t) : null;
}

/** Crossref + OpenAlex for a DOI, merged (Crossref first: its authors carry affiliations as given). */
async function lookupDoi(deps: ResolveDeps, doi: string): Promise<ScholarRecord | null> {
  deps.progress?.('Looking up the citation…');
  const [cr, oa] = await Promise.all([crossref(deps, doi), openalex(deps, doi)]);
  if (!cr && !oa) return null;
  const rec = mergeRecords(cr, oa);
  if (!rec.doi) rec.doi = doi;
  return rec;
}

/**
 * Cite fields for a DOI from Crossref + OpenAlex, the page's own fields
 * filling gaps; the cite URL is the DOI link (as Card from URL writes it
 * for a scholarly page). Null when neither registry knows the DOI.
 */
export async function citeMetaForDoi(deps: ResolveDeps, doi: string, fallback: ArticleMeta | null): Promise<ArticleMeta | null> {
  const rec = await lookupDoi(deps, doi);
  if (!rec) return null;
  return recordMeta(rec, fallback, doiUrl(rec.doi || doi));
}

// ---------------------------------------------------------------- text chain

interface TextFound {
  paragraphs: string[];
  unchecked: number[];
  origin: SourceOrigin;
}

interface PageHint {
  html: string;
  finalUrl: string;
  scholar: PageScholar;
  meta: ArticleMeta;
  paragraphs: string[];
}

function readPage(html: string, finalUrl: string, now: Date): PageHint {
  const ex = extractArticle(html, finalUrl, now);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return { html, finalUrl, scholar: pageScholar(doc, finalUrl), meta: ex.meta, paragraphs: ex.paragraphs };
}

const origin = (kind: OriginKind, label: string, note = ''): SourceOrigin => ({ kind, label, note });

async function fromPdfUrl(deps: ResolveDeps, url: string): Promise<PdfExtract | null> {
  const r = await page(deps, url);
  if (!r?.ok || r.kind !== 'pdf' || !r.bytes) return null;
  return readPdf(deps, r.bytes);
}

/**
 * The text chain for a record: publisher page → open-access copies →
 * abstract. `hint` is a publisher page already fetched (the URL the user
 * gave); otherwise the DOI's landing page is fetched.
 */
async function findText(deps: ResolveDeps, rec: ScholarRecord, hint: PageHint | null, now: Date): Promise<{ text: TextFound; hint: PageHint | null }> {
  let pageAbstract: string[] = [];
  // 1. The publisher.
  if (!hint && rec.doi) {
    deps.progress?.('Checking the publisher’s page…');
    const r = await page(deps, doiUrl(rec.doi));
    if (r?.ok && r.kind === 'pdf' && r.bytes) {
      const x = await readPdf(deps, r.bytes);
      if (x) return { text: { paragraphs: x.paragraphs, unchecked: pdfUnchecked(x), origin: origin('publisher', 'Full-text PDF from the publisher') }, hint };
    } else if (r?.ok && r.kind === 'html' && typeof r.html === 'string') {
      hint = readPage(r.html, r.finalUrl ?? doiUrl(rec.doi), now);
    }
  }
  if (hint) {
    pageAbstract = hint.scholar.abstract;
    const abs = rec.abstract.length > 0 ? rec.abstract : pageAbstract;
    if (looksLikeFullText(hint.paragraphs, abs)) {
      return { text: { paragraphs: hint.paragraphs, unchecked: [], origin: origin('publisher', 'Full text from the publisher') }, hint };
    }
  }

  // 2. Open-access copies, best first.
  const tried = new Set<string>();
  if (rec.arxivId) {
    deps.progress?.('Fetching the open-access PDF (arXiv)…');
    const url = `https://arxiv.org/pdf/${rec.arxivId}`;
    tried.add(url);
    const x = await fromPdfUrl(deps, url);
    if (x) return { text: { paragraphs: x.paragraphs, unchecked: pdfUnchecked(x), origin: origin('open-access', 'Open-access PDF via arXiv') }, hint };
  }
  if (rec.pmcid) {
    deps.progress?.('Fetching the full text from PubMed Central…');
    const p = await pmc(deps, rec.pmcid);
    if (p && p.body.length >= 3) return { text: { paragraphs: p.body, unchecked: [], origin: origin('pmc', 'Full text via PubMed Central') }, hint };
  }
  const links: OaLink[] = [...rec.oa];
  if (hint?.scholar.pdfUrl) links.push({ url: hint.scholar.pdfUrl, via: 'the publisher', pdf: true });
  let s2Asked = false;
  let attempts = 0;
  for (let i = 0; i <= links.length && attempts < 4; i++) {
    if (i === links.length) {
      // Semantic Scholar only when nothing else worked (it rate-limits keyless clients).
      if (s2Asked || !rec.doi) break;
      s2Asked = true;
      const s2 = await semanticScholar(deps, rec.doi);
      for (const l of s2?.oa ?? []) links.push(l);
      if (i === links.length) break;
    }
    const link = links[i]!;
    if (tried.has(link.url)) continue;
    tried.add(link.url);
    attempts++;
    deps.progress?.(`Fetching the open-access copy (${link.via})…`);
    const r = await page(deps, link.url);
    if (!r?.ok) continue;
    if (r.kind === 'pdf' && r.bytes) {
      const x = await readPdf(deps, r.bytes);
      const fromPublisher = link.via === 'the publisher';
      if (x) return { text: { paragraphs: x.paragraphs, unchecked: pdfUnchecked(x), origin: origin(fromPublisher ? 'publisher' : 'open-access', fromPublisher ? 'Full-text PDF from the publisher' : `Open-access PDF via ${link.via}`) }, hint };
    } else if (r.kind === 'html' && typeof r.html === 'string') {
      const h = readPage(r.html, r.finalUrl ?? link.url, now);
      if (looksLikeFullText(h.paragraphs, rec.abstract)) {
        return { text: { paragraphs: h.paragraphs, unchecked: [], origin: origin('open-access', `Open-access copy via ${link.via}`) }, hint };
      }
      // A repository landing page often links the PDF itself.
      if (h.scholar.pdfUrl && !tried.has(h.scholar.pdfUrl)) links.splice(i + 1, 0, { url: h.scholar.pdfUrl, via: link.via, pdf: true });
    }
  }

  // 3. The abstract.
  const abstract = rec.abstract.length > 0 ? rec.abstract : pageAbstract;
  if (abstract.length > 0) return { text: { paragraphs: abstract, unchecked: [], origin: origin('abstract', 'Abstract only', ABSTRACT_NOTE) }, hint };
  // A short piece (commentary, news-and-views) whose page text is all there is.
  if (hint && hint.paragraphs.length > 0) return { text: { paragraphs: hint.paragraphs, unchecked: [], origin: origin('page', 'Text from the web page') }, hint };
  return { text: { paragraphs: [], unchecked: [], origin: origin('none', 'No free text found', NO_TEXT_NOTE) }, hint };
}

async function finish(deps: ResolveDeps, rec: ScholarRecord, hint: PageHint | null, citeUrl: string, now: Date): Promise<Resolved> {
  const { text, hint: h } = await findText(deps, rec, hint, now);
  const meta = recordMeta(rec, h?.meta ?? null, citeUrl);
  return { article: article(meta, text.paragraphs, text.unchecked), origin: text.origin };
}

// ---------------------------------------------------------------- per input kind

async function resolveDoi(deps: ResolveDeps, doi: string, givenUrl: string | undefined, now: Date): Promise<Resolved> {
  let hint: PageHint | null = null;
  if (givenUrl) {
    deps.progress?.('Fetching the page…');
    const r = await page(deps, givenUrl);
    if (r?.ok && r.kind === 'html' && typeof r.html === 'string') hint = readPage(r.html, r.finalUrl ?? givenUrl, now);
    else if (r?.ok && r.kind === 'pdf' && r.bytes) return resolvePdfBytes(deps, r.bytes, r.finalUrl ?? givenUrl, now, doi);
  }
  const rec = await lookupDoi(deps, doi);
  if (!rec && !hint) throw new ResolveError(`No record was found for DOI ${doi}. Check it, or paste the article text instead.`);
  const merged = mergeRecords(rec, hint ? pageRecord(hint) : null);
  if (!merged.doi) merged.doi = doi;
  if (!merged.arxivId && hint?.scholar.arxivId) merged.arxivId = hint.scholar.arxivId;
  return finish(deps, merged, hint, doiUrl(merged.doi), now);
}

/** A publisher page's own identifiers as a (weak) record. */
function pageRecord(h: PageHint): ScholarRecord {
  return {
    ...mergeRecords(),
    doi: h.scholar.doi,
    abstract: h.scholar.abstract,
    arxivId: h.scholar.arxivId,
    pmid: h.scholar.pmid,
  };
}

async function resolveArxiv(deps: ResolveDeps, id: string, now: Date): Promise<Resolved> {
  deps.progress?.('Looking up the citation…');
  const ax = await arxiv(deps, id);
  if (!ax) throw new ResolveError(`arXiv has no paper ${id}. Check the id, or paste the article text instead.`);
  // A published version's DOI adds the journal (an arXiv DOI, 10.48550, adds nothing).
  const cr = ax.doi && !ax.doi.startsWith('10.48550/') ? await crossref(deps, ax.doi) : null;
  const rec = mergeRecords(ax, cr ? { ...cr, authors: [], title: '' } : null);
  return finish(deps, { ...rec, doi: '' }, null, `https://arxiv.org/abs/${ax.arxivId}`, now);
}

async function resolvePmid(deps: ResolveDeps, pmid: string, now: Date): Promise<Resolved> {
  deps.progress?.('Looking up the citation…');
  const pm = await pubmed(deps, pmid);
  if (!pm) throw new ResolveError(`PubMed has no record ${pmid}. Check the id, or paste the article text instead.`);
  const more = pm.doi ? await lookupDoi(deps, pm.doi) : null;
  const rec = mergeRecords(pm, more);
  return finish(deps, rec, null, rec.doi ? doiUrl(rec.doi) : pm.landingUrl, now);
}

async function resolvePmcid(deps: ResolveDeps, pmcid: string, now: Date): Promise<Resolved> {
  deps.progress?.('Looking up the citation…');
  const p = await pmc(deps, pmcid);
  if (!p) throw new ResolveError(`PubMed Central has no article ${pmcid}. Check the id, or paste the article text instead.`);
  const more = p.record.doi ? await lookupDoi(deps, p.record.doi) : null;
  const rec = mergeRecords(p.record, more);
  const url = rec.doi ? doiUrl(rec.doi) : p.record.landingUrl;
  if (p.body.length >= 3) return { article: article(recordMeta(rec, null, url), p.body), origin: origin('pmc', 'Full text via PubMed Central') };
  return finish(deps, { ...rec, pmcid: '' }, null, url, now);
}

async function resolveReference(deps: ResolveDeps, query: string, now: Date): Promise<Resolved | null> {
  deps.progress?.('Looking up the title…');
  const t = await api(deps, `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(query.slice(0, 400))}&rows=5`);
  const hit = t ? fromCrossrefSearch(t, query) : null;
  if (!hit?.doi) return null;
  try {
    return await resolveDoi(deps, hit.doi, undefined, now);
  } catch (err) {
    // The user typed a title, not a DOI: a failed follow-up lookup means "treat it as text".
    if (err instanceof ResolveError) return null;
    throw err;
  }
}

const COVER_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const COVER_MONTH = '(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?';
/** "May 12, 2021", "May 2021", "12 May 2021", or ISO "2021-05-12" (a 4-digit year always). */
const COVER_DATE = new RegExp(
  `\\b${COVER_MONTH}\\s+(?:(\\d{1,2})(?:st|nd|rd|th)?,?\\s+)?(\\d{4})\\b` +
    `|\\b(\\d{1,2})\\s+${COVER_MONTH}\\s+(\\d{4})\\b` +
    `|\\b(\\d{4})-(\\d{2})-(\\d{2})\\b`,
  'gi',
);
/** A document-number line: its date belongs to the document cited, not this one
 *  ("Executive Order 14028 of May 12, 2021", "Public Law 117-58", "FR Doc. 2024-1234"). */
const DOC_NUMBER_LINE = /\b(?:executive\s+order|proclamation|public\s+law|pub\.\s*l\.|docket|fr\s+doc|report\s+(?:no|number)|no\.|number|vol\.|volume)\s*[A-Z]{0,4}[-\s]?\d/i;

/**
 * The date on a report's cover, read from the top of page 1. Only a date with
 * a month name ("March 2024", "Updated May 3, 2024") or a full ISO date counts:
 * bare numbers this high up are as often version, section or report numbers.
 * The last such date wins (a cover lists the original before "Updated ..."),
 * and lines that cite another document by number are skipped.
 */
export function pdfCoverDate(headText: string, now: Date): ArticleDate | null {
  const top = headText.slice(0, 1200);
  const maxYear = now.getFullYear() + 1;
  let best: ArticleDate | null = null;
  for (const line of top.split(/\r?\n/)) {
    if (DOC_NUMBER_LINE.test(line)) continue;
    COVER_DATE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = COVER_DATE.exec(line))) {
      let year: number;
      let month: number;
      let day: number | null;
      if (m[7]) {
        year = Number(m[7]);
        month = Number(m[8]);
        day = Number(m[9]);
      } else if (m[5]) {
        year = Number(m[6]);
        month = COVER_MONTHS.indexOf(m[5].slice(0, 3).toLowerCase()) + 1;
        day = Number(m[4]);
      } else {
        year = Number(m[3]);
        month = COVER_MONTHS.indexOf((m[1] ?? '').slice(0, 3).toLowerCase()) + 1;
        day = m[2] ? Number(m[2]) : null;
      }
      if (year < 1900 || year > maxYear || month < 1 || month > 12) continue;
      if (day !== null && (day < 1 || day > 31)) continue;
      best = { year, month, day };
    }
  }
  return best;
}

/** A PDF (fetched or a local file): its text, and a cite from its DOI / arXiv id when it names one. */
export async function resolvePdfBytes(deps: ResolveDeps, bytes: Uint8Array, url: string, now: Date, knownDoi?: string): Promise<Resolved> {
  const x = await (async () => {
    deps.progress?.('Reading the PDF…');
    try {
      return await (deps.pdfText ?? ((b: Uint8Array) => extractPdfText(b)))(bytes);
    } catch (err) {
      throw new ResolveError(err instanceof Error ? err.message : 'This file could not be read as a PDF.');
    }
  })();
  const label = url ? 'Text from the PDF' : 'Text from the PDF file';
  // The paper's own DOI: one labelled "doi" / doi.org, else one near the top of
  // page 1 (a DOI further down is more likely a cited reference).
  const labelled = /(?:\bdoi\b\s*[:.]?\s*|doi\.org\/)(10\.\d{4,9}\/\S+)/i.exec(x.headText)?.[1];
  const pageDoi = (labelled && findDoi(labelled)) || findDoi(x.headText.slice(0, 1500));
  const axId = /arxiv\s*:\s*([\w./-]+?)(?:\s|\[|$)/i.exec(x.headText)?.[1];
  const arxivId = axId ? parseArxivId(axId) : null;
  let rec: ScholarRecord | null = null;
  try {
    for (const doi of [knownDoi, pageDoi]) {
      if (!rec && doi) rec = await lookupDoi(deps, doi);
    }
    if (!rec && arxivId) rec = await arxiv(deps, arxivId);
  } catch {
    rec = null;
  }
  const citeUrl = rec?.doi ? doiUrl(rec.doi) : rec?.arxivId ? `https://arxiv.org/abs/${rec.arxivId}` : url;
  const fallback: ArticleMeta = {
    // The info dictionary's author is often the login that made the file ("jdoe").
    authors: splitNames(x.info.author)
      .filter((name) => !isLoginHandle(name))
      .map((name) => ({ name, qual: '' })),
    date: pdfCoverDate(x.headText, now),
    title: x.info.title && !/^(?:untitled|microsoft word|document\d*)\b/i.test(x.info.title) && !/\.(?:docx?|pdf|tex)$/i.test(x.info.title) ? x.info.title : '',
    publication: url ? outletFromUrl(url) ?? '' : '',
    url: citeUrl,
  };
  const meta = rec ? recordMeta(rec, fallback, citeUrl) : fallback;
  return { article: article(meta, x.paragraphs, pdfUnchecked(x)), origin: origin('pdf', label) };
}

async function resolveUrl(deps: ResolveDeps, url: string, now: Date): Promise<Resolved> {
  deps.progress?.('Fetching the page…');
  const r = await page(deps, url);
  if (!r?.ok) throw new ResolveError(r?.error ?? 'Could not fetch the page. Paste the article text instead.');
  const finalUrl = r.finalUrl ?? url;
  if (r.kind === 'pdf' && r.bytes) return resolvePdfBytes(deps, r.bytes, finalUrl, now);
  if (typeof r.html !== 'string') throw new ResolveError('Could not fetch the page. Paste the article text instead.');
  const hint = readPage(r.html, finalUrl, now);
  // A scholarly page (it names its DOI): the cite comes from the registries.
  const doi = hint.scholar.doi || findDoi(new URL(finalUrl).pathname) || '';
  if (doi) {
    const rec = await lookupDoi(deps, doi);
    const merged = mergeRecords(rec, pageRecord(hint));
    if (!merged.doi) merged.doi = doi;
    return finish(deps, merged, hint, doiUrl(merged.doi), now);
  }
  if (hint.paragraphs.length === 0) throw new ResolveError('No article text was found on that page. Copy the article from your browser and paste it here.');
  return { article: article(hint.meta, hint.paragraphs), origin: origin('page', 'Text from the web page') };
}

/**
 * Resolve one identified source. Returns null only for a `reference` that
 * matched nothing (the caller then treats the line as text); throws
 * ResolveError with a plain-language message when the source cannot be read.
 */
export async function resolveSource(id: SourceId, deps: ResolveDeps): Promise<Resolved | null> {
  const now = deps.now ?? new Date();
  switch (id.kind) {
    case 'doi':
      return resolveDoi(deps, id.doi, id.url, now);
    case 'arxiv':
      return resolveArxiv(deps, id.id, now);
    case 'pmid':
      return resolvePmid(deps, id.id, now);
    case 'pmcid':
      return resolvePmcid(deps, id.id, now);
    case 'url':
      return resolveUrl(deps, id.url, now);
    case 'reference':
      return resolveReference(deps, id.query, now);
    case 'text':
      return null;
  }
}
