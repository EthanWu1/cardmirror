/**
 * Small, pure readers for cite metadata that does not come from a page's
 * head: the outlet a web address belongs to, and the byline / date /
 * title lines at the top of pasted article text ("Title / By X / March 3,
 * 2024"). Card from URL uses both when a source carries no metadata of
 * its own. Offline and deterministic.
 */

import { authorLastNames, findDates, type DateHit } from './cite-parse.js';

/** Well-known outlets, for an address with no other publication name. */
const OUTLETS: Record<string, string> = {
  'nytimes.com': 'New York Times',
  'washingtonpost.com': 'Washington Post',
  'wsj.com': 'Wall Street Journal',
  'theguardian.com': 'The Guardian',
  'foreignaffairs.com': 'Foreign Affairs',
  'foreignpolicy.com': 'Foreign Policy',
  'brookings.edu': 'Brookings Institution',
  'rand.org': 'RAND Corporation',
  'politico.com': 'Politico',
  'reuters.com': 'Reuters',
  'apnews.com': 'Associated Press',
  'bbc.com': 'BBC',
  'bbc.co.uk': 'BBC',
  'cnn.com': 'CNN',
  'bloomberg.com': 'Bloomberg',
  'economist.com': 'The Economist',
  'theatlantic.com': 'The Atlantic',
  'vox.com': 'Vox',
  'npr.org': 'NPR',
  'axios.com': 'Axios',
  'ft.com': 'Financial Times',
  'nature.com': 'Nature',
  'science.org': 'Science',
  'warontherocks.com': 'War on the Rocks',
  'lawfaremedia.org': 'Lawfare',
  'cfr.org': 'Council on Foreign Relations',
  'csis.org': 'CSIS',
  // Think tanks and government sources: their PDFs carry no page meta, so
  // the host names the publication.
  'heritage.org': 'Heritage Foundation',
  'cato.org': 'Cato Institute',
  'carnegieendowment.org': 'Carnegie Endowment for International Peace',
  'hoover.org': 'Hoover Institution',
  'aei.org': 'American Enterprise Institute',
  'belfercenter.org': 'Belfer Center',
  'atlanticcouncil.org': 'Atlantic Council',
  'americanprogress.org': 'Center for American Progress',
  'urban.org': 'Urban Institute',
  'niskanencenter.org': 'Niskanen Center',
  'thirdway.org': 'Third Way',
  'lowyinstitute.org': 'Lowy Institute',
  'chathamhouse.org': 'Chatham House',
  'crsreports.congress.gov': 'Congressional Research Service',
  'everycrsreport.com': 'Congressional Research Service',
  'gao.gov': 'Government Accountability Office',
  'cbo.gov': 'Congressional Budget Office',
  'federalregister.gov': 'Federal Register',
  'osti.gov': 'Office of Scientific and Technical Information',
  'thehill.com': 'The Hill',
  'nbcnews.com': 'NBC News',
  'cbsnews.com': 'CBS News',
  'abcnews.go.com': 'ABC News',
  'aljazeera.com': 'Al Jazeera',
  'forbes.com': 'Forbes',
  'wired.com': 'Wired',
  'newyorker.com': 'The New Yorker',
  'time.com': 'Time',
};

/** The outlet's name for a known host, else the host itself; null when
 *  the text is not an address. */
export function outletFromUrl(url: string): string | null {
  const m = /^(?:https?:\/\/)?(?:www\.)?([^/?#:]+)/i.exec(url.trim());
  if (!m) return null;
  const host = m[1]!.toLowerCase();
  for (const [domain, name] of Object.entries(OUTLETS)) {
    if (host === domain || host.endsWith(`.${domain}`)) return name;
  }
  return host;
}

export interface UrlMeta {
  author: string | null;
  title: string | null;
  publication: string | null;
  date: DateHit | null;
  /** Indices (into the lines handed in) that were read as metadata. */
  consumed: number[];
}

const BYLINE_RE = /^\s*(?:by|written by|authors?:?)\s+(.+)$/i;
const DATE_FILLER = /\b(?:published|updated|posted|last|modified|on|at|am|pm|et|est|edt|pt|gmt|utc|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)\b|\d{1,2}:\d{2}|[|•·,–—-]/gi;

/** A byline's names: "Ann Smith and Bo Jones", stopping at a separator. */
function bylineNames(rest: string): { names: string; tail: string } | null {
  const cut = /\s*(?:[|•·]|\s[–—-]\s|,\s*(?=(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|\d))|\s+(?:on|updated|published)\s)/i.exec(rest);
  const names = (cut ? rest.slice(0, cut.index) : rest).trim().replace(/[.,]$/, '');
  const tail = cut ? rest.slice(cut.index + cut[0].length) : '';
  if (!names || names.length > 80 || !/^\p{Lu}/u.test(names) || authorLastNames(names).length === 0) return null;
  return { names, tail };
}

/**
 * Read a byline, a date and a title out of the first lines of a pasted
 * article. Stops at the first line that is plain body text. Null when
 * there's no date or no author/outlet to cite.
 */
export function extractUrlMeta(lines: readonly string[], url: string, now: Date): UrlMeta | null {
  const nowYear = now.getFullYear();
  let author: string | null = null;
  let title: string | null = null;
  let date: DateHit | null = null;
  const consumed: number[] = [];
  for (let i = 0; i < lines.length && i < 6; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (line.length > 200) break;
    const by = BYLINE_RE.exec(line);
    if (by && !author) {
      const names = bylineNames(by[1]!);
      if (names) {
        author = names.names;
        const d = findDates(names.tail, [], nowYear).find((h) => h.year !== null);
        if (d && !date) date = d;
        consumed.push(i);
        continue;
      }
    }
    const dates = findDates(line, [], nowYear).filter((h) => h.year !== null);
    if (dates.length > 0 && !date) {
      let rest = line;
      for (const d of [...dates].reverse()) rest = rest.slice(0, d.from) + rest.slice(d.to);
      const leftover = rest.replace(DATE_FILLER, ' ').trim().split(/\s+/).filter(Boolean);
      if (leftover.length <= 1) {
        date = dates[0]!;
        consumed.push(i);
        continue;
      }
    }
    const words = line.split(/\s+/).length;
    const reads = /^[\p{Lu}"“'‘\d]/u.test(line) && words >= 2 && words <= 30 && !/[.]$/.test(line);
    if (!title && !author && !date && reads) {
      title = line.replace(/^["“]|["”]$/g, '');
      consumed.push(i);
      continue;
    }
    break;
  }
  const publication = outletFromUrl(url);
  if (!date || (!author && !publication)) return null;
  return { author, title, publication, date, consumed };
}
