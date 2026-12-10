/**
 * Cite text that leaked into a card's body. Teams often paste the long
 * cite, the authors' qualifications or a book's section heading as the
 * first paragraphs of the body:
 *
 *   Alan Robock. Distinguished Professor of Climate Science … Owen B. Toon.
 *   *English not native language. Ziva Rozen-Bakher, March 17 2022, …
 *   1.6.2 Nuclear Weapons: The Forgotten Threat68 A nearly …
 *
 * The card library leaves those out of the preview and out of an inserted
 * card. Only paragraphs BEFORE the first underlined or highlighted text are
 * looked at, and only ones that read like a cite (names with titles,
 * "Professor", a date, a URL, a leading "*") or a numbered heading; real
 * evidence text is never dropped. No DOM here (shared by the renderer and
 * the desktop card library).
 */

const URL_RE = /\bhttps?:\/\/\S+|\bwww\.\S+\.\S+/i;
const MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?';
const DATE_RE = new RegExp(
  `\\b\\d{1,2}[/.\\-]\\d{1,2}[/.\\-]\\d{2,4}\\b|\\b${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}\\b|\\b\\d{1,2}\\s+${MONTH},?\\s+\\d{4}\\b|\\b${MONTH},?\\s+\\d{4}\\b|\\b(?:19|20)\\d{2}\\b`,
  'i',
);
/** Words of a qualification. */
const QUAL_RE =
  /\b(?:professor|prof\.|director|fellow|lecturer|researcher|scientist|analyst|editor|correspondent|journalist|writer|author|chair|dean|president|founder|ceo|senior|associate|assistant|adjunct|emeritus|candidate|university|institute|college|school of|department|center for|centre for|ph\.?\s?d|dphil|m\.a\.|b\.a\.|j\.d\.|m\.d\.|degree|graduate|holds|received|served as|member of|policy|staff|expert)\b/i;
/** "Name Surname" or "Surname, First" at the start. */
const NAME_START = /^\*?\s*(?:Dr\.?\s+|Prof\.?\s+)?\p{Lu}[\p{L}'’.\-]*(?:\s+(?:\p{Lu}\.|\p{Lu}[\p{L}'’\-]*|van|von|de|del|der|da|di|la|le|bin|al-?\p{Lu}\p{L}*)){0,3}\s*[,.;(]/u;
/** "Smith 20", "Smith and Jones ’19", "Smith et al. 21" at the start. */
const SHORT_CITE_START = /^\*?\s*\p{Lu}[\p{L}'’.\-]*(?:\s+(?:and|&)\s+\p{Lu}[\p{L}'’.\-]*|\s+\p{Lu}[\p{L}'’.\-]*)*(?:,?\s+et\.?\s*al\.?)?\s*,?\s*['’‘]?\d{2}(?:\d{2})?['’]?(?=[\s,.;:([\]–—-]|$)/u;
/** A numbered section heading: "1.6.2 Nuclear Weapons", "3. Indicators of …", "B. Democracy". */
const HEADING = /^(?:\d+(?:\.\d+)+\.?|\d{1,2}[.)]|[A-H][.)]|[IVX]{1,5}[.)])\s+\p{Lu}/u;

/** Does this body paragraph (plain text) read like a cite, qualifications
 *  or a section heading rather than evidence? */
export function citeLikeParagraph(text: string): boolean {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return false;
  const words = t.split(' ').length;
  // A numbered heading: short, and not a sentence.
  if (HEADING.test(t) && words <= 14 && !/[.!?]["”’]?$/.test(t.replace(/^\S+\s+/, ''))) return true;
  // A multi-level section number with its heading run into the text
  // ("1.6.2 Nuclear Weapons: The Forgotten Threat68 A nearly …") is
  // handled by headingPrefix; a whole paragraph is not dropped for it.
  if (t.length > 700) return false;
  const url = URL_RE.test(t);
  const date = DATE_RE.test(t);
  const qual = QUAL_RE.test(t);
  if (/^\*/.test(t) && (qual || date || url)) return true;
  // A bracketed long cite: "[Savitri, "Do Coral Reefs …," 2021, https://…]",
  // "(Joachim H. Spangenberg, 2025, “The roadmap …,” Consumption …)".
  if (/^\[/.test(t) && (qual || date || url) && /\]\s*\S{0,40}$|^\[[^\]]{0,600}$/.test(t)) return true;
  if (/^\(/.test(t) && (date || url) && /\)\s*\S{0,40}$|^\([^)]{0,600}$/.test(t) && NAME_START.test(t.slice(1))) return true;
  if (SHORT_CITE_START.test(t) && (qual || date || url || /[[(]/.test(t))) return true;
  if (url && (date || qual || /["“].{3,}["”]/.test(t))) return true;
  if (NAME_START.test(t) && qual && words <= 120) {
    // Names and titles ("Alan Rock. Distinguished Professor of Climate
    // Science, Example University. Owen B. Tune. …") are mostly capitalized
    // words; sentences of argument are not.
    const caps = t.split(' ').filter((w) => /^["“(]?\p{Lu}/u.test(w)).length;
    if (caps / words >= 0.45) return true;
    if (date && words <= 40 && caps / words >= 0.3) return true;
  }
  if (NAME_START.test(t) && date && /["“].{3,}["”]/.test(t)) return true;
  return false;
}

/** A section heading run into the first sentence ("1.6.2 Nuclear Weapons:
 *  The Forgotten Threat68 A nearly …"): the characters it takes, or 0. */
export function headingPrefix(text: string): number {
  const m = /^(\d+(?:\.\d+)+\.?\s+[^.!?]{3,120}?\p{L})(\d{1,3})\s+(?=\p{Lu})/u.exec(text);
  return m ? m[0].length : 0;
}

export interface BodyPara {
  text: string;
  /** Any underlined, emphasized or highlighted text in it. */
  marked: boolean;
}

/** How many leading paragraphs are cite text to leave out: all cite-like
 *  paragraphs before the first marked one. None when that would leave out
 *  every paragraph, or when no paragraph is marked (nothing then shows
 *  where the evidence starts). */
export function leadingCiteParas(paras: readonly BodyPara[], markedLater = false): number {
  if (!markedLater && !paras.some((p) => p.marked)) return 0;
  let n = 0;
  while (n < paras.length && !paras[n]!.marked && (citeLikeParagraph(paras[n]!.text) || !paras[n]!.text.trim())) n++;
  // Everything is cite: a cut-off preview shows nothing rather than the
  // cite; a whole body is never emptied.
  if (n >= paras.length) return markedLater ? n : 0;
  // Blank paragraphs after the cite go with it; the count ends on a real one.
  return n;
}

/** Marker text ("==hl==", "<u>u</u>", "**<u>e</u>**"; card-preview.ts) as
 *  plain text, and whether it has any marks. */
function markerPara(p: string): BodyPara {
  const marked = /==|<u>/i.test(p);
  const text = p.replace(/==|\*\*|<\/?u>/gi, '').replace(/​/g, '');
  return { text, marked };
}

/**
 * A card library preview (marker text, paragraphs split by a blank line)
 * with leaked cite paragraphs before the first marked text left out, and a
 * section heading run into the first unmarked paragraph cut off.
 * `markedLater`: the card has underlined or highlighted text somewhere.
 */
export function stripPreviewCite(preview: string, markedLater = false): string {
  if (!preview) return preview;
  const paras = preview.split(/\n{2,}/);
  // A cut-off preview ("…") of a card the library knows is underlined or
  // highlighted: its marked text comes after what the preview shows.
  const n = leadingCiteParas(paras.map(markerPara), markedLater && /…$/.test(preview.trimEnd()));
  const rest = paras.slice(n);
  const first = rest[0];
  if (first !== undefined && !markerPara(first).marked) {
    const cut = headingPrefix(first);
    if (cut > 0) rest[0] = first.slice(cut);
  }
  return rest.join('\n\n');
}
