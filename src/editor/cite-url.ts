/**
 * URL sanitizing for cites (team formatting guide: "URLs, when included,
 * should always be sanitized such that they do not include any extraneous
 * tracking information"). Pure string work, no URL() round trip, so the
 * address keeps its exact spelling (case, trailing slash, encoded or
 * unencoded characters) apart from what is removed:
 *
 *   - tracking query parameters (utm_*, mod, share / shareToken, fbclid,
 *     gclid, mc_cid, mc_eid, ref, cmpid, smid, ...) and `page=1`;
 *   - text fragments (`#:~:text=...`), keeping a real anchor before them;
 *   - an "&utm_..." tail glued onto the path with no "?" (only when every
 *     parameter in that tail is tracking);
 *   - `&amp;` left over from HTML, an empty "?" / "#", trailing sentence
 *     punctuation.
 *
 * Parameters that identify the content (id=, v=, p=, q=, ...) are kept:
 * anything not known to be tracking stays. A DOI in any spelling
 * ("doi:10.x/y", "10.x/y", "dx.doi.org/10.x/y") becomes https://doi.org/10.x/y.
 * Text that is not a web address ("Ch. 4", "p. 65-67") comes back as is.
 */

/** Tracking parameters, lower case, matched exactly. */
const TRACKING = new Set([
  'mod', 'share', 'sharetoken', 'share_token', 'shareid', 'fbclid', 'gclid', 'gclsrc', 'dclid', 'msclkid', 'yclid',
  'twclid', 'ttclid', 'li_fat_id', 'igshid', 'igsh', 'mc_cid', 'mc_eid', 'ref', 'ref_src', 'ref_url', 'referrer',
  'cmpid', 'cmp', 'smid', 'smtyp', 's_cid', 'sc_cid', 'icid', 'ocid', 'ncid', 'sref', 'spm', 'sr_share', 'ito',
  'mbid', 'rss', 'emc', 'trk', 'trkcampaign', 'mkt_tok', '_hsenc', '_hsmi', 'hsctatracking', 'oly_enc_id',
  'oly_anon_id', 'vero_id', 'vero_conv', 'wt.mc_id', 'wt_mc', 'xtor', 'campaign_id', 'ftag', 'ftcamp', 'tpcc',
  'guccounter', 'guce_referrer', 'guce_referrer_sig', '_ga', '_gl', 'cid_source', 'algo_offer', 'gift_source',
]);
/** Tracking parameter prefixes. */
const TRACKING_PREFIX = ['utm_', 'mtm_', 'pk_', 'matomo_', 'hsa_', 'ns_', 'at_', 'wt.', 'oly_', 'vero_', 'mc_'];
/** Parameters that are tracking only on some hosts (they carry content elsewhere). */
const HOST_TRACKING: Array<{ host: RegExp; keys: Set<string> }> = [
  { host: /(?:^|\.)(?:youtube\.com|youtu\.be)$/i, keys: new Set(['si', 'feature', 'pp']) },
  { host: /(?:^|\.)(?:twitter\.com|x\.com)$/i, keys: new Set(['s', 't']) },
  { host: /(?:^|\.)(?:spotify\.com)$/i, keys: new Set(['si']) },
];
/** Hosts where `ref` names content (a branch or tag), not a referrer. */
const REF_IS_CONTENT = /(?:^|\.)(?:github\.com|gitlab\.com|bitbucket\.org)$/i;

/** Whether a query parameter is tracking on `host`. */
export function isTrackingParam(key: string, host = ''): boolean {
  const k = safeDecode(key).toLowerCase();
  if (k === 'ref' && REF_IS_CONTENT.test(host)) return false;
  if (TRACKING.has(k)) return true;
  if (TRACKING_PREFIX.some((p) => k.startsWith(p))) return true;
  return HOST_TRACKING.some((h) => h.host.test(host) && h.keys.has(k));
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** Keep the parameters that are not tracking (and not page=1). */
function keepParams(pairs: string[], host: string): string[] {
  return pairs.filter((pair) => {
    if (!pair) return false;
    const eq = pair.indexOf('=');
    const key = eq >= 0 ? pair.slice(0, eq) : pair;
    const value = eq >= 0 ? pair.slice(eq + 1) : '';
    if (!key) return false;
    if (isTrackingParam(key, host)) return false;
    if (key.toLowerCase() === 'page' && value === '1') return false;
    return true;
  });
}

const DOI_RE = /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/|(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/\S+)$/i;

/** One cite URL, sanitized (see the module comment). */
/** Archive links (Wayback, archive.today and its mirrors, Perma.cc) hold
 *  the archived page's own address: they are left exactly as written. */
export const ARCHIVE_URL = /^(?:https?:\/\/)?(?:[\w-]+\.)*(?:web\.archive\.org|archive\.org\/web|archive\.today|archive\.ph|archive\.is|archive\.li|archive\.vn|archive\.fo|archive\.md|webcitation\.org|perma\.cc)(?:[/:?#]|$)/i;

export function sanitizeCiteUrl(raw: string): string {
  if (ARCHIVE_URL.test(raw.trim())) return raw.trim();
  let s = raw.trim().replace(/&amp;/gi, '&');
  if (!s) return '';
  const doi = DOI_RE.exec(s);
  if (doi) s = `https://doi.org/${doi[1]!}`;
  if (!/^(?:https?:\/\/|www\.)/i.test(s)) return s;

  // Fragment: a text directive (and anything after it) goes; a tracking
  // fragment ("#utm_source=...", "#xtor=...") goes.
  let frag = '';
  const hash = s.indexOf('#');
  if (hash >= 0) {
    frag = s.slice(hash + 1);
    s = s.slice(0, hash);
    const dir = frag.indexOf(':~:');
    if (dir >= 0) frag = frag.slice(0, dir);
    if (/^(?:utm_|xtor=|at_|ns_)/i.test(frag)) frag = '';
  }
  let query = '';
  const q = s.indexOf('?');
  if (q >= 0) {
    query = s.slice(q + 1);
    s = s.slice(0, q);
  }
  const hostM = /^(?:https?:\/\/)?([^/?#:]+)/i.exec(s);
  const host = hostM ? hostM[1]!.toLowerCase() : '';

  // "…/orders&utm_campaign=x&utm_term=y" — parameters glued to the path.
  const pathAt = s.indexOf('/', s.indexOf('//') + 2);
  if (pathAt >= 0) {
    const amp = s.indexOf('&', pathAt);
    if (amp >= 0) {
      const tail = s.slice(amp + 1).split('&');
      const allPairs = tail.every((p) => /^[\w.\-%]+=/.test(p));
      if (allPairs && tail.every((p) => isTrackingParam(p.slice(0, p.indexOf('=')), host))) s = s.slice(0, amp);
    }
  }

  const kept = keepParams(query.split('&'), host);
  // Trailing sentence punctuation the paste carried along (a closing
  // paren only when the address opened none).
  let out = s + (kept.length > 0 ? `?${kept.join('&')}` : '') + (frag ? `#${frag}` : '');
  for (;;) {
    const before = out;
    out = out.replace(/[.,;:!'"”’]+$/, '');
    if (out.endsWith(')') && (out.match(/\(/g)?.length ?? 0) < (out.match(/\)/g)?.length ?? 0)) out = out.slice(0, -1);
    out = out.replace(/[?&#]+$/, '');
    if (out === before) break;
  }
  return out;
}

const URL_IN_TEXT = /\b(?:https?:\/\/|www\.)[^\s<>"“”\]]+/gi;

/** Every web address in `text`, sanitized in place (for cites a model or
 *  a paste wrote). Sentence punctuation after an address is kept. */
export function sanitizeUrlsInText(text: string): string {
  return text.replace(URL_IN_TEXT, (m) => {
    // The trailing punctuation belongs to the sentence: keep it outside.
    const trail = /[.,;:!'"”’)]*$/.exec(m)![0];
    let core = m.slice(0, m.length - trail.length);
    let tail = trail;
    // A ")" the address itself opened stays with it.
    if (trail.startsWith(')') && core.includes('(')) {
      core += ')';
      tail = trail.slice(1);
    }
    const clean = sanitizeCiteUrl(core);
    return clean ? clean + tail : m;
  });
}
