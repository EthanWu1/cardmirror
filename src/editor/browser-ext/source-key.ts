/**
 * Source keys for the duplicate check: a normalized URL ("url:host/path?q")
 * and a normalized DOI ("doi:10.x/y"). Two cards cite the same source when
 * any key matches. Tracking parameters, the fragment, "www.", a trailing
 * slash and http vs https do not make a page different.
 */

import type { Node as PMNode } from 'prosemirror-model';
import { findDoi } from '../source-id.js';

const TRACKING = /^(?:utm_[a-z_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref|ref_src|cmpid|smid|sr_share|_ga|share|s_cid)$/i;

/** "url:news.example/story?id=3", or null for anything not http(s). */
export function urlKey(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  // A DOI link is the DOI.
  if (/^(?:dx\.)?doi\.org$/i.test(u.hostname)) {
    const d = doiKey(decodeURIComponent(u.pathname.slice(1)));
    if (d) return d;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING.test(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const q = params.length ? `?${params.map(([k, v]) => `${k}=${v}`).join('&')}` : '';
  const path = u.pathname.replace(/\/+$/, '') || '';
  return `url:${host}${path}${q}`;
}

/** "doi:10.1234/abc" (lower case), or null. */
export function doiKey(raw: string): string | null {
  const d = findDoi(raw);
  return d ? `doi:${d.toLowerCase()}` : null;
}

/** A site's front page ("https://news.example/", no query). Some sites name it
 *  as every article's canonical URL, which would make every page look alike. */
export function isHomepage(raw: string): boolean {
  const k = raw ? urlKey(raw) : null;
  return !!k && k.startsWith('url:') && !k.slice(4).includes('/') && !k.includes('?');
}

/** Every key a source has: its page URL, canonical URL and DOI. A front
 *  page counts only when no other address is known. */
export function sourceKeys(urls: readonly string[], doi: string): string[] {
  const out = new Set<string>();
  const usable = urls.filter((u) => u && !isHomepage(u));
  for (const u of usable.length ? usable : urls) {
    const k = u ? urlKey(u) : null;
    if (k) out.add(k);
  }
  const d = doi ? doiKey(doi) : null;
  if (d) out.add(d);
  return [...out];
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"”’)\]]+/gi;

/** The source keys of one cite paragraph: its links, the addresses written
 *  in it, and a DOI in it. */
export function citeKeys(cite: PMNode): string[] {
  const out = new Set<string>();
  const text = cite.textContent;
  cite.descendants((n) => {
    for (const m of n.marks) {
      if (m.type.name === 'link' && typeof m.attrs['href'] === 'string') {
        const k = urlKey(m.attrs['href'] as string);
        if (k) out.add(k);
      }
    }
    return true;
  });
  for (const m of text.match(URL_IN_TEXT) ?? []) {
    const k = urlKey(m.replace(/[.,;:]+$/, ''));
    if (k) out.add(k);
  }
  const d = doiKey(text);
  if (d) out.add(d);
  return [...out];
}

const docCache = new WeakMap<PMNode, Set<string>>();

/** Every source key cited in a document (cached per document node). */
export function docSourceKeys(doc: PMNode): Set<string> {
  const hit = docCache.get(doc);
  if (hit) return hit;
  const out = new Set<string>();
  doc.descendants((n) => {
    if (n.type.name === 'cite_paragraph') {
      for (const k of citeKeys(n)) out.add(k);
      return false;
    }
    return !n.isTextblock;
  });
  docCache.set(doc, out);
  return out;
}
