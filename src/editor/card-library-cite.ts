/**
 * Card library cards as the user gets them: the cite written in the user's
 * own cite style (from the fields the library read out of the original),
 * never with the qualifications placeholder, and Insert / Copy with the
 * cleaned tag and that cite in place of the original tag and cite
 * paragraph. The body and all its marks are kept as they are.
 *
 * Shared by the renderer (card-library-ui.ts) and the desktop card library
 * (apps/desktop/src/card-library/cite-normalize.ts). No DOM here.
 */

import type { Node as PMNode } from 'prosemirror-model';
import { schema } from '../schema/index.js';
import { buildStandardCite, DEFAULT_CITE_FORMAT, type CiteFields, type CiteFormat } from './cite-format.js';
import type { CardLibraryCiteFields, CardLibraryHit } from './card-library-protocol.js';
import { cleanTag } from './card-library-tag.js';

/** Cite fields as the cite builder takes them. */
export function citeFieldsOf(f: CardLibraryCiteFields): CiteFields {
  return {
    authors: f.a.map((x) => ({ name: x.n, qual: x.q })),
    ...(f.m ? { moreAuthors: true } : {}),
    date: f.y ? { year: f.y, month: f.mo ?? null, day: f.mo && f.d ? f.d : null } : null,
    title: f.t ?? '',
    publication: f.p ?? '',
    url: f.u ?? '',
  };
}

/** The format library cites are written in: the user's (or the default),
 *  never with the qualifications placeholder. */
export function libraryCiteFormat(fmt: CiteFormat = DEFAULT_CITE_FORMAT): CiteFormat {
  return { ...fmt, elements: fmt.elements.map((e) => ({ ...e })), missingQual: 'omit' };
}

export interface LibraryCite {
  text: string;
  /** [markFrom, markTo) gets the Cite mark (empty: none). */
  markFrom: number;
  markTo: number;
}

/** A hit's cite in `fmt`: rebuilt from its fields when it has them, else
 *  the cleaned cite the library sent. */
export function libraryHitCite(hit: Pick<CardLibraryHit, 'cite' | 'citeMark' | 'citeFields'>, fmt?: CiteFormat, now: Date = new Date()): LibraryCite {
  const f = hit.citeFields;
  if (f && fmt && (f.a.length > 0 || f.y)) {
    const built = buildStandardCite(citeFieldsOf(f), now, libraryCiteFormat(fmt));
    if (built.text) return { text: built.text, markFrom: built.markFrom, markTo: built.markTo };
  }
  const [from, to] = hit.citeMark ?? [0, 0];
  return { text: hit.cite, markFrom: from, markTo: to <= hit.cite.length ? to : 0 };
}

/** The cite to write into an inserted card: null (keep the card's own)
 *  when the library could only send a shortened cleaned copy. */
export function insertCite(hit: Pick<CardLibraryHit, 'cite' | 'citeMark' | 'citeFields'>, fmt?: CiteFormat, now: Date = new Date()): LibraryCite | null {
  if (!hit.cite) return null;
  const c = libraryHitCite(hit, fmt, now);
  const rebuilt = c.text !== hit.cite;
  return rebuilt || !hit.cite.endsWith('…') ? c : null;
}

function citeParagraph(cite: LibraryCite, attrs: Record<string, unknown> | null): PMNode {
  const t = cite.text;
  const kids: PMNode[] = [];
  const from = Math.max(0, Math.min(cite.markFrom, t.length));
  const to = Math.max(from, Math.min(cite.markTo, t.length));
  if (from > 0) kids.push(schema.text(t.slice(0, from)));
  if (to > from) kids.push(schema.text(t.slice(from, to), [schema.marks['cite_mark']!.create()]));
  if (to < t.length) kids.push(schema.text(t.slice(to)));
  return schema.nodes['cite_paragraph']!.create(attrs, kids);
}

/**
 * The card (already checked by libraryCardNode) with its own tag cleaned
 * and the library cite: the tag's text is replaced only when cleaning
 * changed it (so its own marks stay otherwise; an empty tag stays empty),
 * the first cite paragraph is replaced by the cite (one is added after the
 * tag when there was none). Pass a null cite to keep the original.
 * Everything else, the body and its marks included, is kept.
 */
export function withLibraryHead(card: PMNode, cite: LibraryCite | null): PMNode {
  if (card.type.name !== 'card') return card;
  const kids: PMNode[] = [];
  let citeDone = !cite || !cite.text;
  card.forEach((child, _off, i) => {
    if (i === 0 && child.type.name === 'tag') {
      const tag = cleanTag(child.textContent);
      const same = !tag || child.textContent === tag;
      kids.push(same ? child : child.type.create(child.attrs, schema.text(tag)));
      return;
    }
    if (!citeDone && child.type.name === 'cite_paragraph') {
      kids.push(citeParagraph(cite!, child.attrs));
      citeDone = true;
      return;
    }
    kids.push(child);
  });
  if (!citeDone && kids.length > 0) kids.splice(1, 0, citeParagraph(cite!, null));
  const out = card.type.create(card.attrs, kids, card.marks);
  out.check();
  return out;
}
