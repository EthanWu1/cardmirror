/**
 * Card library ranking: how well the TAG matches the query first, then the
 * card's quality. Bands (best first):
 *
 *   0  the query's words together in the tag (match tiers 0–3)
 *   1  every query word in the tag, apart (tiers 4–5; also every word
 *      once plurals and endings are ignored: "causes" finds "caused")
 *   2  some query word only in the cite (tier 6)
 *   3  all but one of the query's main words in the tag (a long claim
 *      like "nuclear war causes extinction" rarely appears whole)
 *
 * Within a band, higher quality first; equal quality keeps match order.
 */

/** Words that carry no meaning of their own in a claim. */
const STOP = new Set(
  'a an the of to in on at by for from and or but is are was were be been being it its this that these those as with into than then so such which who whom will would can could should may might must do does did not no nor'.split(' '),
);

/** Tier given to cards found by a relaxed query (some word missing). */
export const RELAXED_TIER = 7;

export function bandOf(tier: number): number {
  if (tier <= 3) return 0;
  if (tier <= 5) return 1;
  if (tier === 6) return 2;
  return 3;
}

/** "causes" -> "caus", "warming" -> "warm": a stem that, as a substring,
 *  matches the word's other forms. Short words are left alone. */
export function stemToken(t: string): string {
  const m = /^(.{4,}?)(?:ing|ed|es|s)$/.exec(t);
  return m ? m[1]! : t;
}

/** The query's lowercase words without stopwords. */
export function contentTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((t) => t && !STOP.has(t));
}

export interface QueryVariant {
  query: string;
  /** Tier the variant's tag matches are given at best. */
  minTier: number;
}

/** Extra queries run when the typed one finds few cards: every main word
 *  stemmed (band 1), then each main word left out in turn (band 3). */
export function relaxedQueries(query: string): QueryVariant[] {
  const words = contentTokens(query);
  const typed = query.toLowerCase().split(/\s+/).filter(Boolean).join(' ');
  const out: QueryVariant[] = [];
  const seen = new Set<string>([typed]);
  const push = (q: string, minTier: number): void => {
    if (!q || seen.has(q)) return;
    seen.add(q);
    out.push({ query: q, minTier });
  };
  const stems = words.map(stemToken);
  if (stems.length > 0) push(stems.join(' '), 4);
  if (stems.length >= 3) {
    for (let i = 0; i < stems.length; i++) push(stems.filter((_s, j) => j !== i).join(' '), RELAXED_TIER);
  }
  return out;
}

export interface Ranked {
  tier: number;
  quality: number;
  /** The body has highlighting (a fully cut card). False only when known
   *  to have none; undefined (not scored yet) ranks as highlighted. */
  highlighted?: boolean;
}

/** Sort in place: band, then highlighted (fully cut) cards before cards
 *  with no highlighting, then quality (unscored counts as 50), then the
 *  order the items came in. */
export function rankByBandAndQuality<T extends Ranked>(items: T[]): T[] {
  const order = new Map<T, number>();
  items.forEach((x, i) => order.set(x, i));
  const q = (x: Ranked): number => (x.quality < 0 ? 50 : x.quality);
  const cut = (x: Ranked): number => (x.highlighted === false ? 1 : 0);
  return items.sort((a, b) => bandOf(a.tier) - bandOf(b.tier) || cut(a) - cut(b) || q(b) - q(a) || order.get(a)! - order.get(b)!);
}
