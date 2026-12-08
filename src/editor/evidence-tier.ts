/**
 * Evidence match tiers and query tokenization — the ONE definition shared by
 * the renderer's in-memory search (file-search.ts `searchEvidenceRows`) and
 * the out-of-process evidence index (apps/desktop/src/evidence-index/).
 *
 * Pure string logic, no DOM and no ProseMirror, so the utility-process
 * bundle can import it without dragging the editor in. Keeping it in one
 * place is what makes "the service ranks with the same tiers" a fact rather
 * than a promise: both paths call these functions.
 */

/** Lowercased whitespace-split query tokens — the palette's shared
 *  tokenization. Tokens never contain whitespace, which is what lets an
 *  index split fields on whitespace and still answer substring queries
 *  exactly (a token can never straddle two words). */
export function tokenizeQuery(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** Does `tok` begin at a word boundary anywhere in `text` (both lowercased)?
 *  "war" is a word-start of "at: warming" but not of "software". */
export function startsAtWordBoundary(text: string, tok: string): boolean {
  for (let i = text.indexOf(tok); i >= 0; i = text.indexOf(tok, i + 1)) {
    if (i === 0 || !/[a-z0-9]/.test(text[i - 1]!)) return true;
  }
  return false;
}

/** Whitespace other than single spaces. Extraction already collapses it, so
 *  this only trips for rows built elsewhere (tests, older producers). */
const IRREGULAR_WHITESPACE = /\s\s|[^\S ]/;

/** A row's text as the ranker sees it: lowercased, whitespace-normalized
 *  only when it holds irregular whitespace (normalized extraction output is
 *  left untouched, so this is byte-identical to what `evidenceSearchText`
 *  has always produced as its first line). */
export function evidenceLowerText(text: string): string {
  const lower = text.toLowerCase();
  return IRREGULAR_WHITESPACE.test(lower) ? lower.replace(/\s+/g, ' ') : lower;
}

/** Rank a row whose search fields already contain every token; `p` is its
 *  lowercase, whitespace-normalized text.
 *    0 exact · 1 prefix · 2 phrase at word-start · 3 phrase · 4 word-start
 *    scatter · 5 substring scatter · 6 some token only in label/file/folder */
export function matchTierLower(p: string, tokens: readonly string[], q: string, t0: string): number {
  if (p === q) return 0;
  if (p.startsWith(q)) return 1;
  // PHRASE tiers: the query's words appear together, in order. Without
  // these, "climate change" in a tag ranked no higher than a 600-word body
  // that happened to contain "climate" near the top and "change" near the
  // bottom — and since bodies are long, scattered matches outnumbered real
  // phrase hits and the results read as random. `p` is whitespace-normalized
  // (see evidenceLowerText), so a line break in the source doesn't hide a
  // phrase from `includes`.
  if (p.includes(q)) return startsAtWordBoundary(p, q) ? 2 : 3;
  if (tokens.every((tok) => p.includes(tok))) return startsAtWordBoundary(p, t0) ? 4 : 5;
  return 6;
}

/** Number of match tiers `matchTierLower` can return. */
export const EVIDENCE_TIER_COUNT = 7;

/** Longest snippet body (chars, before the "..." ends). */
export const EVIDENCE_SNIPPET_MAX = 240;

/** Preview window centered on the match. A row can qualify via a SECONDARY
 *  field (label/filename/folder) that isn't in `text` at all, so not every
 *  token is guaranteed to appear here — but when several ARE, the window
 *  spans from the earliest to the latest hit instead of just the first
 *  query token, so a multi-word match doesn't read as if only one word had
 *  been searched. */
export function evidenceSnippet(text: string, query: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const lower = clean.toLowerCase();
  const tokens = tokenizeQuery(query);
  const hits = tokens
    .map((tok) => ({ tok, at: lower.indexOf(tok) }))
    .filter((h) => h.at >= 0);
  if (hits.length === 0) return clean.length > 150 ? `${clean.slice(0, 147)}...` : clean;
  const firstAt = Math.min(...hits.map((h) => h.at));
  const lastHit = hits.reduce((a, b) => (b.at > a.at ? b : a));
  const lastEnd = lastHit.at + Math.max(lastHit.tok.length, 1);
  const from = Math.max(0, firstAt - 52);
  // Capped: hits far apart in a long card body would otherwise ship (and
  // render) most of the body as the "snippet" on every keystroke.
  const to = Math.min(clean.length, Math.max(firstAt + 90, lastEnd + 20), from + EVIDENCE_SNIPPET_MAX);
  const prefix = from > 0 ? '...' : '';
  const suffix = to < clean.length ? '...' : '';
  return `${prefix}${clean.slice(from, to)}${suffix}`;
}
