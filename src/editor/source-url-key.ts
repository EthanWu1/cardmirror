/**
 * Keys for telling whether two cites point at the same article or book:
 * a URL with its spelling noise removed, and a title as plain words. Used by
 * the card library's "sources teams cut" grouping (desktop service) and by
 * the Research panel when it merges a library source with a paper or
 * article. Pure string work.
 */

import { isTrackingParam } from './cite-url.js';
import { findDoi } from './source-id.js';

const WAYBACK = /^(?:https?:\/\/)?web\.archive\.org\/web\/[0-9a-z_*]+\/(.+)$/i;

/**
 * A URL as a grouping key: "nytimes.com/2024/05/01/x" (scheme, "www.",
 * tracking parameters, fragment and trailing slash dropped; a DOI in any
 * spelling is "doi.org/<doi>"; a Wayback link is its archived address), or
 * '' for something that is not a web address or is only a site's home page.
 */
export function normalizeSourceUrl(raw: string): string {
  let t = (raw ?? '').trim();
  if (!t || t.length > 2048) return '';
  const wb = WAYBACK.exec(t);
  if (wb) t = wb[1]!;
  if (/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i.test(t) || /^doi:/i.test(t) || /^10\.\d{4,9}\//.test(t)) {
    const doi = findDoi(t);
    return doi ? `doi.org/${doi.toLowerCase()}` : '';
  }
  t = t.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^\/\//, '');
  const hash = t.indexOf('#');
  if (hash >= 0) t = t.slice(0, hash);
  const qAt = t.indexOf('?');
  const query = qAt >= 0 ? t.slice(qAt + 1) : '';
  const hostPath = qAt >= 0 ? t.slice(0, qAt) : t;
  const slash = hostPath.indexOf('/');
  let host = (slash >= 0 ? hostPath.slice(0, slash) : hostPath).toLowerCase();
  host = host.replace(/:(?:80|443)$/, '').replace(/^www\d*\./, '');
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) return '';
  const path = (slash >= 0 ? hostPath.slice(slash) : '').replace(/\/+$/, '');
  const kept = query
    .replace(/&amp;/g, '&')
    .split('&')
    .filter((pair) => {
      if (!pair) return false;
      const eq = pair.indexOf('=');
      const key = eq >= 0 ? pair.slice(0, eq) : pair;
      return !!key && !isTrackingParam(key, host);
    });
  if (!path && kept.length === 0) return '';
  return `${host}${path}${kept.length ? `?${kept.join('&')}` : ''}`;
}

/** Lowercase letters and digits only, single spaces. */
export function normalizeSourceTitle(t: string): string {
  return (t ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
