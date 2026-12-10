/**
 * Team-guide rules added to cite building, Check Cites and Fix Cite:
 * the qualifications placeholder, cites kept plain (no underline /
 * highlight / bold outside the oral cite), tracking codes in URLs,
 * publication lists trimmed from quals. Invented names and sites only.
 */
import { describe, expect, it } from 'vitest';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { checkCardLocal, type CiteCheckOptions, type CiteIssueKind } from '../../src/editor/cite-check.js';
import { buildFixTransaction, type CiteFixOptions } from '../../src/editor/cite-fix.js';
import { buildStandardCite, defaultCiteFormat, QUAL_PLACEHOLDER, sanitizeCiteFormat, trimQual, type CiteFields } from '../../src/editor/cite-format.js';
import { buildCard, buildCite } from '../../src/editor/card-from-url.js';
import { sanitizeCiteUrl } from '../../src/editor/cite-url.js';

const NOW = new Date(2026, 11, 8);
const OPTS: CiteCheckOptions = { shortFormat: 'yy', requireUrl: true, now: NOW };
const FIX: CiteFixOptions = { ...OPTS, dateFormat: 'mdy-dash', style: 'standard' };
/** Check Cites while the user writes the Default (guide) style. */
const STD: CiteCheckOptions = { ...OPTS, format: defaultCiteFormat() };

const tag = (t: string) => schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(t));
const body = (t: string) => schema.nodes['card_body']!.create(null, schema.text(t));
const m = (name: string, attrs?: Record<string, unknown>): Mark => schema.marks[name]!.create(attrs);
const citeOf = (...parts: Array<[string, Mark[]]>) => schema.nodes['cite_paragraph']!.create(null, parts.map(([t, marks]) => schema.text(t, marks)));
const card = (...k: PMNode[]) => schema.nodes['card']!.createChecked(null, k);
const kinds = (c: PMNode, opts = OPTS): CiteIssueKind[] => checkCardLocal(c, opts).issues.map((i) => i.kind);
const run = (c: PMNode, opts: CiteFixOptions = FIX) => {
  const doc = schema.nodes['doc']!.createChecked(null, [c]);
  const r = buildFixTransaction(EditorState.create({ doc }), [0], opts);
  return r ? r.tr.doc.firstChild! : c;
};

const fields = (over: Partial<CiteFields> = {}): CiteFields => ({
  authors: [{ name: 'Mara Quill', qual: '' }],
  date: { year: 2025, month: 4, day: 28 },
  title: 'Grid Operators Brace',
  publication: 'The Lantern',
  url: 'https://lantern.example/grid',
  ...over,
});
const mutable = (f: CiteFields) => ({ authors: f.authors.map((a) => ({ ...a })), date: f.date, title: f.title, publication: f.publication, url: f.url });

/** The placeholder is an option now (the default leaves missing quals out). */
const PLACEHOLDER = { ...defaultCiteFormat(), missingQual: 'placeholder' as const };

describe('qualifications placeholder', () => {
  it('an author with no quals gets the placeholder, each co-author too; nothing invented', () => {
    const c = buildStandardCite(fields({ authors: [{ name: 'Mara Quill', qual: '' }, { name: 'Teo Vance', qual: 'Analyst at Grid Lab' }, { name: 'Ines Okafor', qual: '' }] }), NOW, PLACEHOLDER);
    expect(c.text).toBe(`Mara Quill ’25. ${QUAL_PLACEHOLDER}. Teo Vance. Analyst at Grid Lab. Ines Okafor. ${QUAL_PLACEHOLDER}. “Grid Operators Brace.” The Lantern. April 28, 2025. https://lantern.example/grid.`);
  });

  it('the default leaves them out; no author means no placeholder', () => {
    expect(defaultCiteFormat().missingQual).toBe('omit');
    expect(buildStandardCite(fields(), NOW).text).toBe('Mara Quill ’25. “Grid Operators Brace.” The Lantern. April 28, 2025. https://lantern.example/grid.');
    expect(buildStandardCite(fields({ authors: [] }), NOW, PLACEHOLDER).text).not.toContain(QUAL_PLACEHOLDER);
    expect(sanitizeCiteFormat({ missingQual: 'bogus' }).missingQual).toBe('omit');
    expect(sanitizeCiteFormat({ missingQual: 'placeholder' }).missingQual).toBe('placeholder');
    expect(sanitizeCiteFormat({ missingQual: 'omit' }).missingQual).toBe('omit');
  });

  it('Check Cites flags the placeholder until it is filled; the card still reads as a cite', () => {
    const cite = buildCite(mutable(fields()), { shortFormat: 'yy', dateFormat: 'mdy-dash', now: NOW, style: 'standard', format: PLACEHOLDER });
    const c = buildCard('Tag', cite, cite.url, ['Body text of the card.']);
    expect(kinds(c)).toEqual(['missing-qual']);
    const filled = buildCite(mutable(fields({ authors: [{ name: 'Mara Quill', qual: 'Analyst at Grid Lab' }] })), { shortFormat: 'yy', dateFormat: 'mdy-dash', now: NOW, style: 'standard', format: PLACEHOLDER });
    expect(kinds(buildCard('Tag', filled, filled.url, ['Body.']))).toEqual([]);
  });
});

describe('quals stay succinct', () => {
  it('a list of publications is dropped when a role is left', () => {
    expect(trimQual('Senior fellow at Grid Lab, author of Wires and Watts and The Long Grid')).toBe('Senior fellow at Grid Lab');
    expect(trimQual('Professor of Law and the author of three books on treaties')).toBe('Professor of Law');
    expect(trimQual('Analyst at Grid Lab. Her latest book is Wires')).toBe('Analyst at Grid Lab');
    // An editor of a journal is a role, kept.
    expect(trimQual('Editor of the Ashby Review')).toBe('Editor of the Ashby Review');
  });
});

describe('the cite stays unformatted but for the oral cite', () => {
  const plainCite = (titleMarks: Mark[]) =>
    card(
      tag('T'),
      citeOf(
        ['Mara ', []],
        ['Quill ’25', [m('cite_mark')]],
        ['. Analyst at Grid Lab. ', []],
        ['“Grid Operators Brace.”', titleMarks],
        [' The Lantern. April 28, 2025. https://lantern.example/grid.', []],
      ),
      body('x'),
    );

  it('underline, highlight, emphasis or bold on the title is flagged; Fix Cite takes it off', () => {
    for (const marks of [[m('underline_mark')], [m('highlight')], [m('emphasis_mark')], [m('bold')]]) {
      const c = plainCite(marks);
      expect(kinds(c, STD)).toContain('cite-formatted');
      const fixed = run(c);
      expect(kinds(fixed, STD)).not.toContain('cite-formatted');
      // The oral cite keeps its style.
      let oral = '';
      fixed.child(1).forEach((n) => {
        if (n.marks.some((x) => x.type.name === 'cite_mark')) oral += n.text;
      });
      expect(oral).toBe('Quill ’25');
    }
  });

  it('a clean cite is not flagged; bold under the Cite style is fine', () => {
    expect(kinds(plainCite([]), STD)).toEqual([]);
    const c = card(tag('T'), citeOf(['Mara ', []], ['Quill ’25', [m('cite_mark'), m('bold')]], ['. Analyst at Grid Lab. “Grid.” The Lantern. April 28, 2025. https://lantern.example/grid.', []]), body('x'));
    expect(kinds(c, STD)).not.toContain('cite-formatted');
  });
});

describe('URLs are sanitized', () => {
  const dirty = 'https://lantern.example/grid?utm_source=news&utm_medium=email#:~:text=grid';
  const withUrl = (u: string, linked: boolean) =>
    card(
      tag('T'),
      citeOf(['Mara ', []], ['Quill ’25', [m('cite_mark')]], ['. Analyst at Grid Lab. “Grid.” The Lantern. April 28, 2025. ', []], [u, linked ? [m('link', { href: u })] : []], ['.', []]),
      body('x'),
    );

  it('a URL with tracking codes is flagged and Fix Cite cleans it, link and all', () => {
    const c = withUrl(dirty, true);
    expect(kinds(c)).toContain('url-tracking');
    const fixed = run(c);
    expect(fixed.child(1).textContent).toContain('2025. https://lantern.example/grid.');
    expect(kinds(fixed)).not.toContain('url-tracking');
    let href = '';
    fixed.child(1).forEach((n) => {
      const l = n.marks.find((x) => x.type.name === 'link');
      if (l) href = l.attrs['href'] as string;
    });
    expect(href).toBe('https://lantern.example/grid');
  });

  it('a clean URL is not flagged; turning sanitizing off leaves tracking codes alone', () => {
    expect(kinds(withUrl('https://lantern.example/grid', false))).not.toContain('url-tracking');
    const off = { ...defaultCiteFormat(), sanitizeUrls: false };
    const c = withUrl(dirty, false);
    expect(kinds(c, { ...OPTS, format: off })).not.toContain('url-tracking');
    expect(run(c, { ...FIX, format: off }).child(1).textContent).toContain('utm_source');
  });

  it('archive links are never flagged or rewritten; the archived address inside stays exact', () => {
    const wayback = 'https://web.archive.org/web/20250428000000/https://lantern.example/grid?utm_source=news&id=7';
    const today = 'https://archive.ph/2025.04.28/https://lantern.example/grid?utm_medium=email';
    for (const u of [wayback, today]) {
      const c = withUrl(u, true);
      expect(kinds(c)).not.toContain('url-tracking');
      expect(run(c).child(1).textContent).toContain(u);
      expect(sanitizeCiteUrl(u)).toBe(u);
    }
  });
});

describe('the plain-cite rule is the Default style\'s only', () => {
  it('a classic-style user is not flagged and Fix Cite leaves their formatting', () => {
    const c = card(
      tag('T'),
      citeOf(['Quill 25', [m('cite_mark')]], [' [Mara Quill, Analyst, ', []], ['"Grid,"', [m('underline_mark')]], [' The Lantern, 4-28-2025, https://lantern.example/grid, accessed 12-8-2026]', []]),
      body('x'),
    );
    expect(kinds(c)).not.toContain('cite-formatted');
    const fixed = run(c, { ...FIX, style: 'classic' });
    let underlined = false;
    fixed.child(1).forEach((n) => {
      if (n.marks.some((x) => x.type.name === 'underline_mark')) underlined = true;
    });
    expect(underlined).toBe(true);
  });
});
