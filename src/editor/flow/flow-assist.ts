/**
 * Typing help in a Flow entry: shorthand expansion and ghost-text
 * completion. Pure functions plus one module-level config the app sets
 * from Settings (so the Flow modules never read settings themselves).
 *
 * - Shorthand: after a space or punctuation, a token in the dictionary is
 *   replaced by its expansion ("b/c " -> "because "). Case follows the
 *   token: "B/c" -> "Because", "SQ" -> "STATUS QUO".
 * - Completion: at the end of the text, the word being typed is completed
 *   from words already on the flow and in the speech doc's headings; when
 *   the whole entry so far starts a heading, the heading is offered.
 */

export const DEFAULT_FLOW_SHORTHAND = [
  'b/c = because',
  'w/ = with',
  'w/o = without',
  'w/in = within',
  'ev = evidence',
  'xt = extend',
  'impx = impacts',
  'adv = advantage',
  'solv = solvency',
  'uq = uniqueness',
  'sq = status quo',
  'arg = argument',
  'prolif = proliferation',
  'econ = economy',
].join('; ');

export interface FlowAssistConfig {
  shorthandEnabled: boolean;
  shorthand: ReadonlyMap<string, string>;
  autocomplete: boolean;
  /** Heading texts of the speech doc (or the document being sent from). */
  headingPhrases: () => readonly string[];
}

let config: FlowAssistConfig = {
  shorthandEnabled: true,
  shorthand: parseShorthand(DEFAULT_FLOW_SHORTHAND),
  autocomplete: true,
  headingPhrases: () => [],
};

export function configureFlowAssist(next: Partial<FlowAssistConfig>): void {
  config = { ...config, ...next };
}

export function flowAssistConfig(): FlowAssistConfig {
  return config;
}

/** "a = b; c = d" (or one pair per line) -> map from lower-cased token. */
export function parseShorthand(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of String(text ?? '').split(/[;\n]/)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim();
    if (!key || !value || /\s/.test(key)) continue;
    out.set(key, value);
  }
  return out;
}

const DELIMITER = /^[\s.,;:!?)]$/;

export interface Expansion {
  value: string;
  caret: number;
}

/**
 * Expand the token that ends just before the delimiter at `caret - 1`.
 * Returns null when there is nothing to expand.
 */
export function expandShorthandAt(value: string, caret: number, dict: ReadonlyMap<string, string>): Expansion | null {
  if (caret < 2 || dict.size === 0) return null;
  const delimiter = value.charAt(caret - 1);
  if (!DELIMITER.test(delimiter)) return null;
  const before = value.slice(0, caret - 1);
  const match = /([^\s(]+)$/.exec(before);
  if (!match) return null;
  const token = match[1]!;
  const expansion = dict.get(token.toLowerCase());
  if (!expansion) return null;
  const replaced = matchCase(token, expansion);
  const start = before.length - token.length;
  const next = value.slice(0, start) + replaced + value.slice(caret - 1);
  return { value: next, caret: start + replaced.length + 1 };
}

function matchCase(token: string, expansion: string): string {
  const letters = token.replace(/[^A-Za-z]/g, '');
  if (letters.length > 1 && letters === letters.toUpperCase()) return expansion.toUpperCase();
  if (letters && letters[0] === letters[0]!.toUpperCase()) return expansion.charAt(0).toUpperCase() + expansion.slice(1);
  return expansion;
}

/** Word -> how often it appears, keyed by lower case (first spelling kept). */
export type Vocabulary = Map<string, { word: string; count: number }>;

const WORD = /[A-Za-z][A-Za-z0-9'’-]{3,}/g;

export function buildVocabulary(texts: Iterable<string>): Vocabulary {
  const vocab: Vocabulary = new Map();
  for (const text of texts) {
    for (const word of String(text ?? '').match(WORD) ?? []) {
      const key = word.toLowerCase();
      const hit = vocab.get(key);
      if (hit) hit.count += 1;
      else vocab.set(key, { word, count: 1 });
    }
  }
  return vocab;
}

/**
 * The ghost text to show after `value` (caret at the end), or null.
 * A heading that the whole entry starts (3+ characters typed) wins; else
 * the most frequent longer word starting with the word being typed (2+).
 */
export function suggestCompletion(value: string, vocab: Vocabulary, phrases: readonly string[]): string | null {
  const typed = String(value ?? '');
  const lead = typed.replace(/^\s+/, '');
  if (lead.length >= 3 && !lead.includes('\n')) {
    const lower = lead.toLowerCase();
    let best: string | null = null;
    for (const phrase of phrases) {
      if (phrase.length > lead.length && phrase.toLowerCase().startsWith(lower)) {
        if (!best || phrase.length < best.length) best = phrase;
      }
    }
    if (best) return best.slice(lead.length);
  }
  const match = /([A-Za-z][A-Za-z0-9'’-]*)$/.exec(typed);
  if (!match || match[1]!.length < 2) return null;
  const word = match[1]!;
  const lower = word.toLowerCase();
  let pick: { word: string; count: number } | null = null;
  for (const [key, hit] of vocab) {
    if (key.length <= lower.length || !key.startsWith(lower)) continue;
    if (!pick || hit.count > pick.count || (hit.count === pick.count && hit.word.length < pick.word.length)) pick = hit;
  }
  return pick ? pick.word.slice(word.length) : null;
}
