/**
 * Card from URL / text: what did the user give us? Pure string work.
 *
 *   - a DOI in any dress: "10.1234/abc", "doi:10.1234/abc", "DOI 10.1234/abc",
 *     "https://doi.org/10.1234/abc", "dx.doi.org/…", or a publisher URL with
 *     the DOI in its path (…/doi/full/10.1080/…, link.springer.com/article/10.1007/…);
 *   - an arXiv id ("2301.01234", "arXiv:2301.01234v2", "hep-th/9901001") or URL;
 *   - a PubMed id ("PMID: 12345678", pubmed.ncbi.nlm.nih.gov/12345678);
 *   - a PubMed Central id ("PMC1234567", …/pmc/articles/PMC1234567);
 *   - SSRN (abstract_id=N → 10.2139/ssrn.N) and JSTOR (stable/N → 10.2307/N);
 *   - any other http(s) address;
 *   - a short single line that is none of those: a title or a reference
 *     string, looked up by the caller;
 *   - otherwise: the article text itself.
 */

export type SourceId =
  | { kind: 'doi'; doi: string; url?: string }
  | { kind: 'arxiv'; id: string }
  | { kind: 'pmid'; id: string }
  | { kind: 'pmcid'; id: string }
  | { kind: 'url'; url: string }
  | { kind: 'reference'; query: string }
  | { kind: 'text' };

/** A DOI: "10." + registrant + "/" + suffix (no whitespace). */
const DOI_CORE = /10\.\d{4,9}\/[^\s"<>]+/;

/** Trailing punctuation a DOI picked up from prose, and URL debris after it. */
export function tidyDoi(raw: string): string {
  let d = raw.trim();
  try {
    d = decodeURIComponent(d);
  } catch {
    /* keep */
  }
  d = d.replace(/[?#].*$/, '');
  // Path segments publishers append after the DOI.
  d = d.replace(/\/(?:full|abstract|pdf|epdf|fulltext|html|meta|references|figures|suppl|summary)(?:\/.*)?$/i, '');
  // A file extension from a PDF / HTML link (link.springer.com/content/pdf/10.1007/x.pdf).
  d = d.replace(/\.(?:pdf|html?|xml|epub)$/i, '');
  // A ")" that closes a "(" inside the DOI stays: 10.1016/s0140-6736(20)30183-5.
  for (;;) {
    const before = d;
    d = d.replace(/[.,;:\]}>'"”’]+$/, '');
    if (d.endsWith(')') && (d.match(/\(/g) ?? []).length < (d.match(/\)/g) ?? []).length) d = d.slice(0, -1);
    if (d === before) break;
  }
  return d.toLowerCase();
}

/** The DOI inside any string (bare, doi:, doi.org URL, publisher path), or null. */
export function findDoi(s: string): string | null {
  const m = DOI_CORE.exec(s);
  if (!m) return null;
  const doi = tidyDoi(m[0]);
  // No "." / ".." path segments: the DOI goes into API URL paths.
  return /^10\.\d{4,9}\/\S+$/.test(doi) && !/(?:^|\/)\.{1,2}(?:\/|$)/.test(doi) ? doi : null;
}

const ARXIV_NEW = /^(\d{4}\.\d{4,5})(v\d+)?$/;
const ARXIV_OLD = /^([a-z-]+(?:\.[A-Z]{2})?\/\d{7})(v\d+)?$/i;

/** "arXiv:2301.01234v2" → "2301.01234v2"; null when not an arXiv id. */
export function parseArxivId(s: string): string | null {
  const t = s.trim().replace(/^arxiv\s*:\s*/i, '');
  const m = ARXIV_NEW.exec(t) ?? ARXIV_OLD.exec(t);
  return m ? m[1]! + (m[2] ?? '') : null;
}

function asUrl(s: string): URL | null {
  const t = s.trim();
  if (/\s/.test(t)) return null;
  const withScheme = /^https?:\/\//i.test(t) ? t : /^(?:www\.|dx\.doi\.org\/|doi\.org\/|arxiv\.org\/)/i.test(t) ? `https://${t}` : '';
  if (!withScheme) return null;
  try {
    const u = new URL(withScheme);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

/** Ids a known scholarly URL carries. */
function fromUrl(u: URL): SourceId {
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  let path = u.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    /* a literal "%" ("50%-off"): keep the raw path */
  }
  if (host === 'doi.org' || host === 'dx.doi.org') {
    const doi = findDoi(path.slice(1));
    if (doi) return { kind: 'doi', doi };
  }
  if (host === 'arxiv.org' || host === 'export.arxiv.org') {
    const m = /^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?\/?$/.exec(path);
    const id = m ? parseArxivId(m[1]!) : null;
    if (id) return { kind: 'arxiv', id };
  }
  if (host === 'pubmed.ncbi.nlm.nih.gov') {
    const m = /^\/(\d{1,9})\/?$/.exec(path);
    if (m) return { kind: 'pmid', id: m[1]! };
  }
  if (host === 'ncbi.nlm.nih.gov' || host === 'pmc.ncbi.nlm.nih.gov' || host === 'europepmc.org') {
    const pmc = /\/(PMC\d{3,9})\b/i.exec(path);
    if (pmc) return { kind: 'pmcid', id: pmc[1]!.toUpperCase() };
    const pm = /^\/pubmed\/(\d{1,9})\/?$/.exec(path) ?? /^\/(?:abstract|article)\/MED\/(\d{1,9})/i.exec(path);
    if (pm) return { kind: 'pmid', id: pm[1]! };
  }
  if (/(?:^|\.)ssrn\.com$/.test(host)) {
    const id = u.searchParams.get('abstract_id') ?? u.searchParams.get('abstractid') ?? /\/abstract=(\d+)/.exec(path)?.[1];
    if (id && /^\d{3,9}$/.test(id)) return { kind: 'doi', doi: `10.2139/ssrn.${id}`, url: u.href };
  }
  if (host === 'jstor.org') {
    const m = /^\/stable\/(?:pdf\/)?(\d{3,12})(?:\.pdf)?\/?$/.exec(path);
    if (m) return { kind: 'doi', doi: `10.2307/${m[1]}`, url: u.href };
    const d = /^\/stable\/(10\.\d{4,9}\/.+)$/.exec(path);
    if (d) return { kind: 'doi', doi: tidyDoi(d[1]!), url: u.href };
  }
  // Publisher URLs with the DOI in the path (Wiley, T&F, SAGE, Springer, Nature …).
  const doi = findDoi(path);
  if (doi) return { kind: 'doi', doi, url: u.href };
  return { kind: 'url', url: u.href };
}

/** Does a single line read like a title or a reference rather than prose? */
function looksLikeReference(line: string): boolean {
  const t = line.trim();
  if (t.length < 12 || t.length > 400) return false;
  const words = t.split(/\s+/);
  if (words.length < 3) return false;
  // Two or more full sentences is prose.
  if ((t.match(/[a-z]{2}[.!?]\s+[A-Z]/g) ?? []).length >= 2) return false;
  return true;
}

export function identifySource(input: string): SourceId {
  const t = input.trim();
  if (!t) return { kind: 'text' };
  const lines = t.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length === 1) {
    const one = lines[0]!.trim();
    const u = asUrl(one);
    if (u) return fromUrl(u);
    const bare = one.replace(/^(?:doi|DOI)\s*[:=]?\s*/, '');
    if (/^10\.\d{4,9}\/\S+$/.test(bare)) return { kind: 'doi', doi: tidyDoi(bare) };
    const ax = parseArxivId(one);
    if (ax) return { kind: 'arxiv', id: ax };
    const pmid = /^PMID\s*:?\s*(\d{1,9})$/i.exec(one);
    if (pmid) return { kind: 'pmid', id: pmid[1]! };
    const pmc = /^(?:PMCID\s*:?\s*)?(PMC\d{3,9})$/i.exec(one);
    if (pmc) return { kind: 'pmcid', id: pmc[1]!.toUpperCase() };
    if (looksLikeReference(one)) return { kind: 'reference', query: one };
  }
  return { kind: 'text' };
}
