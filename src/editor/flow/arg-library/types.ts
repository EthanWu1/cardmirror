/**
 * Flow argument library: common debate arguments, how to recognise them on
 * a flow, and strong analytics that answer them. Pure data; the matcher is
 * flow-arg-match.ts and the hint UI is flow-arg-hints.ts.
 *
 * Writing rules for entries (quality is the whole point):
 *  - Answers are analytics a debater can read as-is: one claim plus its
 *    warrant, 10 to 30 words, plain flow language (common abbreviations are
 *    fine: CP, DA, K, alt, perm, T, condo, ev, uq). Each names the specific
 *    mechanism, warrant or comparison; nothing that would fit any argument
 *    ("no warrant", "cross-apply", "they don't prove it").
 *  - Answers come from the side opposite `side`. 3 to 5 per argument, each
 *    a distinct real line of response, strongest first.
 *  - `short` is how it would be written on a flow cell (under 40 chars).
 *  - Triggers are lowercase words, phrases and abbreviations a debater
 *    would actually write on the flow for this argument.
 *  - Original wording only; never copy card text or published blocks.
 */

export type ArgFamily =
  | 'theory'
  | 'topicality'
  | 'framework'
  | 'kritik'
  | 'counterplan'
  | 'disad'
  | 'case'
  | 'ld'
  | 'pf';

export type ArgSide = 'aff' | 'neg' | 'either';

export interface ArgAnswer {
  /** The analytic, ready to read. */
  text: string;
  /** Flow-cell shorthand, under 40 chars. */
  short?: string;
}

export interface ArgPattern {
  /** Stable kebab-case id, unique across the whole library. */
  id: string;
  /** Display name, e.g. "Reasonability". */
  name: string;
  family: ArgFamily;
  /** Who usually makes this argument. */
  side: ArgSide;
  /** One sentence: what the argument claims. Shown in the tooltip. */
  summary: string;
  /** Words likely in the SHEET name when this argument is on it
   *  (lowercase), e.g. ['t', 'topicality'] or ['condo']. */
  sheetHints: string[];
  /** Lowercase words/phrases/abbreviations that signal the argument in an
   *  entry's text, e.g. ['reasonability', 'reasonable', 'good enough']. */
  triggers: string[];
  /** 3 to 6 example entries as a debater would flow them (for matching). */
  examples: string[];
  /** Analytics that answer it, best first. */
  answers: ArgAnswer[];
  /** How to extend it if the other side drops or mishandles it. */
  extensions?: string[];
  /** Ids of arguments usually made in response (answers to answers). */
  relatedIds?: string[];
}
