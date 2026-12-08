/**
 * Shared writing rules for the argument library tests. Answers must name a
 * specific reason; these phrases answer nothing in particular.
 */
export const BANNED_FILLER = [
  'no warrant',
  'cross-apply',
  'cross apply',
  "they don't prove",
  'they dont prove',
  'they do not prove',
  'extend our',
  'extend my',
  'prefer our ev',
  'see above',
  'same as above',
  'group the args',
  'group their args',
];

/** Returns the banned phrase an answer uses, or null. */
export function fillerIn(text: string, short = ''): string | null {
  const s = `${text} ${short}`.toLowerCase().replace(/[‘’]/g, "'");
  return BANNED_FILLER.find((b) => s.includes(b)) ?? null;
}
