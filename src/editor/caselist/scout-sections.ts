/**
 * Scout's one heading vocabulary. Every block of a type uses the same
 * section names in the same fixed order, whatever each team called them:
 *
 *   1AC     Overview, Plan, Advocacy, Value, Criterion, Framework,
 *           Inherency, Advantage 1: <name>, Advantage 2: <name>, ...,
 *           Solvency, Framing, Add-ons, Other
 *   DA      Overview, Uniqueness, Link, Internal Link, Impact, AT: <x>, Other
 *   CP      Overview, Text, Solvency, Net Benefit, AT: Perm, AT: <x>, Other
 *   K       Overview, Link, Impact, Alternative, Framework, AT: Perm, AT: <x>, Other
 *   T, Theory  Overview, Interpretation, Violation, Standards, Voters, AT: <x>, Other
 *   Case    Overview, Advantage: <name>, ..., Solvency, Impact Defense, Turns, AT: <x>, Other
 *   Answers Overview, Perm, Theory, AT: Uniqueness, AT: Link, AT: Internal Link,
 *           AT: Impact, AT: Alternative, AT: Framework, AT: Solvency,
 *           AT: Net Benefit, AT: Interpretation, AT: Violation,
 *           AT: Standards, AT: Voters, Other
 *
 * A card goes by its document heading first (the deepest one that maps),
 * then by keywords in its tag, then with the card before it in the same
 * place of the same document; a 1NC shell card with nothing to go by
 * starts the type's first section. Anything left is "Other" — a team's
 * odd heading is never shown as is.
 */

/** What kind of block a section list is for. */
export type BlockKind = 'aff' | 'T' | 'Theory' | 'K' | 'CP' | 'DA' | 'Case' | 'Other' | 'answers';

interface Rule {
  name: string;
  /** Matches a (cleaned, lowercased) heading. */
  head: RegExp;
  /** Matches a card tag or analytic text when no heading maps. */
  tag?: RegExp;
}

/** Placeholders in the order lists. */
const ADVANTAGES = '#advantages';
const AT_ANY = '#at';

const OVERVIEW = /\b(?:overview|ov)\b/;

const LINK_HEAD = /\blinks?\b|^l$|^l\s*[-–—:]/;
const IMPACT_HEAD = /\bimpacts?\b|^i$|^i\s*[-–—:]|\bterminal\b/;
const FRAMEWORK_HEAD = /\bframework\b|\bfw\b|\brole of the (?:ballot|judge)\b|\brob\b|\broj\b/;
const SOLVENCY_HEAD = /\bsolvency\b|\bsolves?\b|\bsolv\b/;

const RULES: Record<BlockKind, Rule[]> = {
  aff: [
    { name: 'Add-ons', head: /\badd[- ]?ons?\b/, tag: /^add[- ]?ons?\b/ },
    { name: 'Framing', head: /\bframing\b|\bunderview\b|\bprecaution|\bextinction first\b|\butil(?:itarianism)?\b/, tag: /\bframing\b|\butilitarian|\bprecaution/ },
    // Solvency before Plan: "Plan solves" is a solvency card.
    { name: 'Solvency', head: SOLVENCY_HEAD, tag: /\bplan solves\b|\bsolvency\b|\bsolves\b/ },
    { name: 'Plan', head: /\bplan(?: text)?\b|\bresolved\b|\bmandates?\b/, tag: /^plan(?: text)?\s*[:–—-]|\bshould\b/ },
    { name: 'Advocacy', head: /\badvocacy\b|\bsoa\b|\bmethod\b/, tag: /^(?:advocacy|we (?:advocate|endorse|affirm))\b/ },
    { name: 'Criterion', head: /\b(?:value )?criterion\b|\bstandard\b/, tag: /\bcriterion\b|\bstandard is\b/ },
    { name: 'Value', head: /\bvalue\b/, tag: /^(?:the |my )?value\b|\bvalue is\b/ },
    { name: 'Framework', head: FRAMEWORK_HEAD, tag: /\brole of the (?:ballot|judge)\b/ },
    { name: 'Inherency', head: /\binheren|\bstatus quo\b|\bsquo\b/, tag: /\binheren/ },
  ],
  DA: [
    { name: 'Uniqueness', head: /\buniqueness\b|\bunique\b|^(?:u|uq)$|^u\s*[-–—:]|^uq\b/, tag: /\b(?:now|status quo|squo|currently|on track|will pass|uniqueness|projected|looming|is (?:high|low|strong|stable|up|down|rising|falling))\b/ },
    { name: 'Internal Link', head: /\binternal links?\b|^il\b|^i\/l\b/, tag: /\binternal link\b/ },
    { name: 'Link', head: LINK_HEAD, tag: /\b(?:plan|the aff|affs?|1ac|link|causes|triggers|trades? off|backlash|costs?)\b/ },
    { name: 'Impact', head: IMPACT_HEAD, tag: /\b(?:extinction|nuclear|war|collapses?|death|kills?|impact|escalat\w*|genocide|famine|catastroph\w*)\b/ },
  ],
  CP: [
    // A bare "Perm" / "Permutations" heading is their answer to the perm.
    { name: 'AT: Perm', head: /^perm/ },
    { name: 'Text', head: /\btext\b|\bplanks?\b|^cps?$|^counter ?plans?$/, tag: /^(?:text|cp text|counter ?plan)\b|\bshould\b/ },
    { name: 'Net Benefit', head: /\bnet ?benefits?\b|^nb\b/, tag: /\bnet benefit\b/ },
    { name: 'Solvency', head: SOLVENCY_HEAD, tag: /\bsolv\w*|\bsolves?\b|\bempirically\b/ },
  ],
  K: [
    { name: 'AT: Perm', head: /^perm/ },
    { name: 'Framework', head: FRAMEWORK_HEAD, tag: /\bframework\b|\brole of the\b|\bballot\b/ },
    { name: 'Alternative', head: /\balt(?:ernative)?s?\b|\badvocacy\b/, tag: /\balt(?:ernative)?\b|\breject\w*|\brefus\w*/ },
    { name: 'Link', head: LINK_HEAD, tag: /\b(?:plan|the aff|affs?|1ac|link|reform\w*|state|policy|liberal\w*)\b/ },
    { name: 'Impact', head: IMPACT_HEAD, tag: /\b(?:extinction|violence|genocide|war|impact|root cause|dehumaniz\w*|value to life)\b/ },
  ],
  T: [],
  Theory: [],
  Case: [
    { name: 'Turns', head: /\bturns?\b/, tag: /\bturns?\b|\bbackfires?\b|\bcounterproductive\b/ },
    { name: 'Solvency', head: /\bsolvency\b|\bcircumvent\w*|\bsolves?\b/, tag: /\bsolv\w*|\bcircumvent\w*|\bwon'?t (?:work|solve)\b|\bfails?\b/ },
    { name: 'Impact Defense', head: /\bimpact (?:d|defense)\b|\bno impact\b|\bdefense\b|\bdef\b|\bimpacts?\b/, tag: /\bno (?:impact|war|escalation|risk)\b|\bwon'?t (?:escalate|happen)\b|\bunlikely\b/ },
  ],
  Other: [],
  answers: [
    { name: 'Perm', head: /\bperm/, tag: /\bperm/ },
    { name: 'Theory', head: /\btheory\b|\bcondo\b|\bconditionality\b|\bpics? bad\b|\babuse\b|\bfiat\b/, tag: /\bcondo\b|\bconditionality\b|\btheory\b/ },
    { name: 'AT: Uniqueness', head: /\bnon-?unique\b|\bnu\b|\buniqueness\b|^u$/, tag: /\bnon-?unique\b/ },
    { name: 'AT: Internal Link', head: /\binternal links?\b|^il\b/ },
    { name: 'AT: Link', head: /\blinks?\b/, tag: /\blink turn\b|\bno link\b/ },
    { name: 'AT: Impact', head: /\bimpacts?\b/, tag: /\bimpact turn\b|\bno impact\b/ },
    { name: 'AT: Alternative', head: /\balt(?:ernative)?s?\b/, tag: /\balt(?:ernative)? fails\b/ },
    { name: 'AT: Framework', head: FRAMEWORK_HEAD },
    { name: 'AT: Solvency', head: /\bsolvency\b|\bdeficits?\b|\bsolves?\b/, tag: /\bsolvency deficit\b/ },
    { name: 'AT: Net Benefit', head: /\bnet ?benefits?\b|^nb\b/ },
    { name: 'AT: Interpretation', head: /\binterp\w*|\bcounter ?interp\w*|\bdefinitions?\b/, tag: /\bcounter ?interp/ },
    { name: 'AT: Violation', head: /\bviolation\b|\bwe meet\b/, tag: /\bwe meet\b/ },
    { name: 'AT: Standards', head: /\bstandards?\b|\blimits\b|\bground\b|\bpredictab\w*|\beducation\b|\bfairness\b/ },
    { name: 'AT: Voters', head: /\bvoters?\b|\breasonab\w*|\bcompeting interp\w*|\bdrop the\b/, tag: /\breasonab/ },
  ],
};
const TOPICALITY: Rule[] = [
  { name: 'Interpretation', head: /\binterp\w*|\bdefinitions?\b|\bcounter ?interp\w*/, tag: /^(?:interp\w*|definition)\b|\bmeans\b|\bis defined\b|\bdefin\w*/ },
  { name: 'Violation', head: /\bviolation\b|\bvio\b/, tag: /\bviolat\w*/ },
  { name: 'Voters', head: /\bvoters?\b|\bvoting issues?\b|\bdrop the\b|\bcompeting interp\w*|\breasonab\w*/, tag: /\bvoters?\b|\bvoting issue\b|\bdrop the\b/ },
  { name: 'Standards', head: /\bstandards?\b|\blimits\b|\bground\b|\bpredictab\w*|\bfairness\b|\beducation\b|\bprecision\b|\bclash\b/, tag: /\blimits\b|\bground\b|\bpredictab\w*|\bfairness\b|\beducation\b|\bprecision\b/ },
];
RULES.T = TOPICALITY;
RULES.Theory = TOPICALITY;

/** Each kind's sections in their fixed order (placeholders included). */
const ORDER: Record<BlockKind, string[]> = {
  aff: ['Overview', 'Plan', 'Advocacy', 'Value', 'Criterion', 'Framework', 'Inherency', ADVANTAGES, 'Solvency', 'Framing', 'Add-ons', AT_ANY, 'Other'],
  DA: ['Overview', 'Uniqueness', 'Link', 'Internal Link', 'Impact', AT_ANY, 'Other'],
  CP: ['Overview', 'Text', 'Solvency', 'Net Benefit', 'AT: Perm', AT_ANY, 'Other'],
  K: ['Overview', 'Link', 'Impact', 'Alternative', 'Framework', 'AT: Perm', AT_ANY, 'Other'],
  T: ['Overview', 'Interpretation', 'Violation', 'Standards', 'Voters', AT_ANY, 'Other'],
  Theory: ['Overview', 'Interpretation', 'Violation', 'Standards', 'Voters', AT_ANY, 'Other'],
  Case: ['Overview', ADVANTAGES, 'Solvency', 'Impact Defense', 'Turns', AT_ANY, 'Other'],
  Other: ['Overview', AT_ANY, 'Other'],
  answers: ['Overview', 'Perm', 'Theory', 'AT: Uniqueness', 'AT: Link', 'AT: Internal Link', 'AT: Impact', 'AT: Alternative', 'AT: Framework', 'AT: Solvency', 'AT: Net Benefit', 'AT: Interpretation', 'AT: Violation', 'AT: Standards', 'AT: Voters', 'Other'],
};

/** The first section a 1NC shell card with nothing to go by belongs to. */
const SHELL_START: Partial<Record<BlockKind, string>> = { DA: 'Uniqueness', CP: 'Text', K: 'Link', T: 'Interpretation', Theory: 'Interpretation' };

// ─── Names ────────────────────────────────────────────────────────────

// The team formatting guide: headers are not abbreviated, except the
// standard type labels (T, K, DA, CP) and "Perm". Common shorthand is
// written out so the same argument still reads one way.
const SHORT: Record<string, string> = {
  hegemony: 'Hegemony',
  heg: 'Hegemony',
  economy: 'Economy',
  econ: 'Economy',
  capitalism: 'Capitalism',
  conditionality: 'Conditionality',
  condo: 'Conditionality',
  topicality: 'T',
  kritik: 'K',
  disadvantage: 'DA',
  counterplan: 'CP',
  permutation: 'Perm',
};

/** An argument name, written one way: "heg" → "Hegemony", "climate
 *  change" → "Climate Change", "AI" and "CP" kept. At most 40 letters. */
export function displayArg(s: string): string {
  const words = s
    .slice(0, 200)
    .replace(/[_*#]+/g, ' ')
    .replace(/\s*[-–—:|/]+\s*$/, '')
    .replace(/^\s*[-–—:|/]+\s*/, '')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      const short = SHORT[w.toLowerCase()];
      if (short) return short;
      if (/^[A-Z0-9]{2,}$/.test(w) || /[A-Z]/.test(w.slice(1))) return w; // CP, AI, NATO, iPhone
      return w[0]!.toUpperCase() + w.slice(1).toLowerCase();
    });
  let out = words.join(' ');
  if (out.length > 40) out = out.slice(0, 40).replace(/\s+\S*$/, '');
  return out;
}

/** What an "AT:" heading answers, written one way. */
export function atName(thing: string): string {
  const t = thing.slice(0, 200).toLowerCase();
  if (/\bperm/.test(t)) return 'Perm';
  if (/\blink turns?\b/.test(t)) return 'Link Turn';
  if (/\bno link\b/.test(t)) return 'No Link';
  if (/\bimpact turns?\b/.test(t)) return 'Impact Turn';
  if (/\bno impact\b|\bimpact d(?:efense)?\b/.test(t)) return 'Impact Defense';
  if (/\bnon-?unique\b|\bnu\b/.test(t)) return 'Non-Unique';
  if (/\btheory\b|\bcondo\b|\bconditionality\b/.test(t)) return 'Theory';
  if (/\balt(?:ernative)? fails?\b/.test(t)) return 'Alt Fails';
  if (/\bcase outweighs\b/.test(t)) return 'Case Outweighs';
  if (/\bsolvency deficits?\b|\bdeficits?\b/.test(t)) return 'Solvency Deficit';
  if (/\bwe meet\b/.test(t)) return 'We Meet';
  if (/\bcounter ?interp\w*/.test(t)) return 'Counter-Interpretation';
  if (/\breasonab\w*/.test(t)) return 'Reasonability';
  if (FRAMEWORK_HEAD.test(t)) return 'Framework';
  return displayArg(thing);
}

const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6 };

/** "Adv 1 - Heg", "Advantage One: Hegemony", "Heg Adv", "Contention 2 –
 *  Warming" → number (when given) and name. Null when not an advantage. */
export function parseAdvantage(text: string): { num: number | null; name: string } | null {
  const c = text.slice(0, 200);
  if (/\badd[- ]?ons?\b/i.test(c)) return null;
  const m = /\b(?:adv(?:antage)?s?|contention)\b|^c(?=\s*\d)/i.exec(c);
  if (!m) return null;
  const before = c.slice(0, m.index).replace(/\b1ac\b/gi, ' ').replace(/[-–—:|/.\s]+$/, '').trim();
  let after = c.slice(m.index + m[0].length).trim();
  let num: number | null = null;
  const nm = /^#?\s*(\d{1,2}|one|two|three|four|five|six|seven|eight|iv|vi|v|i{1,3})\b\s*[-–—:|/.)]*\s*/i.exec(after);
  if (nm) {
    const w = nm[1]!.toLowerCase();
    num = /^\d+$/.test(w) ? Number(w) : (NUMBER_WORDS[w] ?? null);
    after = after.slice(nm[0].length).trim();
  }
  after = after.replace(/^[-–—:|/.\s]+/, '');
  return { num, name: displayArg(after || before) };
}

// ─── Classifying ──────────────────────────────────────────────────────

/** A section a card or analytic goes in. */
export interface SectionRef {
  /** The label shown ("Link", "AT: Perm", "Advantage: Heg"). For 1AC
   *  advantages the label is set when the block is laid out. */
  name: string;
  /** Merge key. */
  key: string;
  /** 1AC / case advantages: the number the team gave, when it gave one. */
  advNum?: number | null;
  advName?: string;
}

const AT_HEAD = /^(?:at|a2|a\/t|answers? to)\b\s*[-–—:|/]*\s*(.+)$/i;
const ENUM = /^(?:[a-h]|\d{1,2}|[ivx]{1,4})[.)]\s+/i;

/** Standard 1AC parts a numbered contention may name. */
const STANDARD_PART = /^(?:inheren\w*|solvency|framework|framing|plan(?: text)?|value|criterion|underview|status quo|squo)$/i;

const named = (name: string): SectionRef => ({ name, key: name.toLowerCase() });

function byRules(text: string, kind: BlockKind, field: 'head' | 'tag'): SectionRef | null {
  for (const r of RULES[kind]) {
    const re = r[field];
    if (re && re.test(text)) return named(r.name);
  }
  return null;
}

/** The section a heading of theirs maps to in a block of `kind`. */
export function sectionOfHeading(heading: string, kind: BlockKind): SectionRef | null {
  // Capped first: every regex below (and displayArg's trims) sees at
  // most 200 characters.
  const c = heading.slice(0, 200).replace(ENUM, '').trim();
  if (!c) return null;
  const t = c.toLowerCase();
  if (OVERVIEW.test(t)) return named('Overview');
  const at = AT_HEAD.exec(c);
  if (at) {
    const thing = at[1]!.trim();
    if (kind === 'answers') return byRules(thing.toLowerCase(), 'answers', 'head') ?? byRules(thing.toLowerCase(), 'answers', 'tag');
    const name = `AT: ${atName(thing)}`;
    return named(name);
  }
  if (kind === 'aff' || kind === 'Case') {
    if (kind === 'aff' && /\badd[- ]?ons?\b/.test(t)) return named('Add-ons');
    const adv = parseAdvantage(c);
    // "Contention 1: Inherency" is the Inherency section, not an advantage.
    if (adv && !STANDARD_PART.test(adv.name)) {
      const key = adv.name ? `adv:${adv.name.toLowerCase()}` : `adv#${adv.num ?? 0}`;
      return { name: kind === 'Case' ? `Advantage: ${adv.name || adv.num}` : '', key, advNum: adv.num, advName: adv.name };
    }
  }
  return byRules(t, kind, 'head');
}

/** The section a card's tag (or an analytic's text) points to. */
export function sectionOfTag(tag: string, kind: BlockKind): SectionRef | null {
  const t = tag.toLowerCase().slice(0, 300);
  if (!t) return null;
  if (kind === 'K' || kind === 'CP') {
    if (/^perm\w*\b/.test(t)) return named('AT: Perm');
  }
  return byRules(t, kind, 'tag');
}

export interface Classifiable {
  /** Their headings for this item, shallowest first (cleaned). */
  heads: string[];
  /** Card tag or analytic text. */
  text: string;
  /** Off-case 1NC shell? */
  shell: boolean;
}

/**
 * Sections for items in document order (newest document first, each in
 * its order): heading, else tag, else the item before it under the same
 * headings in the same document, else the shell's first section, else
 * Other. `sameSpot(i)` says whether item i sits where item i-1 does.
 */
export function classifyAll(items: Classifiable[], kind: BlockKind, sameSpot: (i: number) => boolean): SectionRef[] {
  const out: SectionRef[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    let ref: SectionRef | null = null;
    for (let h = it.heads.length - 1; h >= 0 && !ref; h--) ref = sectionOfHeading(it.heads[h]!, kind);
    const hadHeading = it.heads.length > 0;
    if (!ref) ref = sectionOfTag(it.text, kind);
    if (!ref && i > 0 && sameSpot(i)) ref = out[i - 1]!;
    if (!ref && !hadHeading && it.shell && SHELL_START[kind]) ref = named(SHELL_START[kind]!);
    out.push(ref ?? named('Other'));
  }
  // "Advantage 1" and "Advantage 1 - Heg" are one advantage: the bare
  // number joins the named one with that number.
  const byNum = new Map<number, SectionRef>();
  for (const r of out) if (r.key.startsWith('adv:') && r.advNum != null && !byNum.has(r.advNum)) byNum.set(r.advNum, r);
  return out.map((r) => (r.key.startsWith('adv#') && r.advNum != null ? (byNum.get(r.advNum) ?? r) : r));
}

/**
 * Order the sections of a block and give 1AC advantages their labels.
 * Fixed sections by the kind's order; "AT:" sections the list does not
 * name, and advantages, in order of first appearance (advantages by the
 * number the team gave first); Other last.
 */
export function orderSections<T extends { ref: SectionRef; first: number }>(sections: T[], kind: BlockKind): Array<T & { label: string }> {
  const order = ORDER[kind];
  const slot = (s: T): number => {
    const fixed = order.indexOf(s.ref.name);
    if (fixed >= 0) return fixed;
    if (s.ref.key.startsWith('adv')) return order.indexOf(ADVANTAGES);
    if (s.ref.name.startsWith('AT: ')) return order.indexOf(AT_ANY);
    return order.indexOf('Other');
  };
  const sorted = [...sections].sort((a, b) => {
    const d = slot(a) - slot(b);
    if (d !== 0) return d;
    if (a.ref.key.startsWith('adv') && b.ref.key.startsWith('adv')) {
      const na = a.ref.advNum ?? Infinity;
      const nb = b.ref.advNum ?? Infinity;
      if (na !== nb) return na - nb;
    }
    return a.first - b.first;
  });
  let adv = 0;
  return sorted.map((s) => {
    if (kind === 'aff' && s.ref.key.startsWith('adv')) {
      adv += 1;
      return { ...s, label: s.ref.advName ? `Advantage ${adv}: ${s.ref.advName}` : `Advantage ${adv}` };
    }
    return { ...s, label: s.ref.name };
  });
}
