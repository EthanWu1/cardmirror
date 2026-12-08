// @vitest-environment jsdom
/** Card from URL: the cite line (Settings → Cites formats), the card node,
 *  insertion at the cursor, and reading pasted sources. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import { schema } from '../../src/schema/index.js';
import {
  buildCard,
  buildCite,
  insertCardTransaction,
  isSingleUrl,
  readSource,
  type CiteFields,
} from '../../src/editor/card-from-url.js';
import { parseCite } from '../../src/editor/cite-parse.js';
import { checkCardLocal } from '../../src/editor/cite-check.js';
import { CARD_FROM_URL_LABELS } from '../../src/editor/card-from-url-commands.js';
import { RIBBON_COMMAND_IDS, RIBBON_COMMAND_ALIASES, DEFAULT_RIBBON_KEYS } from '../../src/editor/ribbon-commands.js';

const now = new Date(2026, 11, 8);
const opts = { shortFormat: 'yy' as const, dateFormat: 'mdy-dash' as const, now };
const fields = (over: Partial<CiteFields> = {}): CiteFields => ({
  authors: [{ name: 'John Smith', qual: 'Professor of Law at Yale' }],
  date: { year: 2024, month: 3, day: 5 },
  title: 'Why Courts Matter',
  publication: 'The Atlantic',
  url: 'https://www.theatlantic.com/x',
  ...over,
});

describe('cite line', () => {
  it('lays out short cite, author, qual, title, publication, date, URL and access date', () => {
    const c = buildCite(fields(), opts);
    expect(c.text).toBe(
      'Smith 24 [John Smith, Professor of Law at Yale, "Why Courts Matter," The Atlantic, 3-5-2024, https://www.theatlantic.com/x, accessed 12-8-2026]',
    );
    expect(c.text.slice(0, c.shortLength)).toBe('Smith 24');
    expect(c.text.slice(c.urlAt, c.urlAt + 29)).toBe('https://www.theatlantic.com/x');
  });

  it('follows the short-year and date-format settings', () => {
    expect(buildCite(fields(), { ...opts, shortFormat: 'yyyy' }).text).toMatch(/^Smith 2024 \[/);
    expect(buildCite(fields(), { ...opts, shortFormat: 'apos' }).text).toMatch(/^Smith '24 \[/);
    expect(buildCite(fields(), { ...opts, dateFormat: 'long' }).text).toContain('March 5, 2024, https');
    expect(buildCite(fields(), { ...opts, dateFormat: 'iso' }).text).toContain('accessed 2026-12-08]');
  });

  it('joins two authors with & and three or more as et al.', () => {
    const two = buildCite(fields({ authors: [{ name: 'Ann Smith', qual: '' }, { name: 'Bo Jones', qual: '' }] }), opts);
    expect(two.text).toMatch(/^Smith & Jones 24 \[Ann Smith and Bo Jones, "Why/);
    const three = buildCite(fields({ authors: [{ name: 'Ann Smith', qual: 'Fellow at X' }, { name: 'Bo Jones', qual: '' }, { name: 'Cy Lee', qual: 'Dean at Y' }] }), opts);
    expect(three.text).toMatch(/^Smith et al\. 24 \[Ann Smith, Fellow at X, Bo Jones, and Cy Lee, Dean at Y, "Why/);
  });

  it('uses the publication when there is no author, n.d. when there is no date', () => {
    const c = buildCite(fields({ authors: [], date: null }), opts);
    expect(c.text).toBe('The Atlantic n.d. ["Why Courts Matter," The Atlantic, https://www.theatlantic.com/x, accessed 12-8-2026]');
  });

  it('reads back through the cite parser and passes Check Cites', () => {
    const c = buildCite(fields({ authors: [{ name: 'Ann Smith', qual: '' }, { name: 'Bo Jones', qual: 'Senior Fellow' }] }), opts);
    const p = parseCite(c.text, { now });
    expect(p.short?.text).toBe('Smith & Jones 24');
    expect(p.lastNames).toEqual(['Smith', 'Jones']);
    expect(p.urls[0]?.text).toBe('https://www.theatlantic.com/x');
    expect(p.accessDate).not.toBeNull();
    const card = buildCard('Courts matter', c, 'https://www.theatlantic.com/x', ['Body text here.']);
    const report = checkCardLocal(card, { shortFormat: 'yy', requireUrl: true, now });
    expect(report.issues.map((i) => i.kind)).toEqual([]);
  });
});

describe('a particle surname cite (the screenshot card)', () => {
  it('passes Check Cites', () => {
    const c = buildCite(fields({ authors: [{ name: 'Maria Gonzalez', qual: 'Energy Correspondent' }, { name: 'Peter van der Berg', qual: '' }], date: { year: 2024, month: 6, day: 12 } }), opts);
    expect(c.text.slice(0, c.shortLength)).toBe('Gonzalez & van der Berg 24');
    const card = buildCard('Tag', c, 'https://www.theatlantic.com/x', ['Body.']);
    expect(checkCardLocal(card, { shortFormat: 'yy', requireUrl: true, now }).issues.map((i) => i.kind)).toEqual([]);
  });
});

describe('card node', () => {
  const cite = buildCite(fields(), opts);
  const card = buildCard('  Courts check power  ', cite, 'https://www.theatlantic.com/x', ['First para.', '  ', 'Second para.']);

  it('is tag, cite paragraph, then plain body paragraphs', () => {
    expect(card.type.name).toBe('card');
    expect(card.childCount).toBe(4);
    expect(card.child(0).type.name).toBe('tag');
    expect(card.child(0).textContent).toBe('Courts check power');
    expect(card.child(0).attrs['id']).toBeTruthy();
    expect(card.child(1).type.name).toBe('cite_paragraph');
    expect(card.child(2).type.name).toBe('card_body');
    expect(card.child(3).textContent).toBe('Second para.');
  });

  it('puts the cite mark on "Lastname YY" only and a link on the URL', () => {
    const runs: Array<{ text: string; marks: string[] }> = [];
    card.child(1).forEach((n) => runs.push({ text: n.text ?? '', marks: n.marks.map((m) => m.type.name) }));
    expect(runs[0]).toEqual({ text: 'Smith 24', marks: ['cite_mark'] });
    const link = runs.find((r) => r.marks.includes('link'));
    expect(link?.text).toBe('https://www.theatlantic.com/x');
    expect(runs.filter((r) => r.marks.includes('cite_mark'))).toHaveLength(1);
  });

  it('body text carries no marks (nothing is cut for the user)', () => {
    for (let i = 2; i < card.childCount; i++) {
      card.child(i).forEach((n) => expect(n.marks).toEqual([]));
    }
  });

  it('an empty tag is allowed', () => {
    const c = buildCard('', cite, '', ['x']);
    expect(c.child(0).textContent).toBe('');
  });
});

describe('insert at cursor', () => {
  it('inserts the card between cards, never inside one, and puts the caret in the tag', () => {
    const existing = schema.nodes['card']!.create(null, [
      schema.nodes['tag']!.create({ id: 'h1' }, schema.text('Old tag')),
      schema.nodes['card_body']!.create(null, schema.text('Old body text')),
    ]);
    const doc = schema.nodes['doc']!.create(null, [existing]);
    let state = EditorState.create({ schema, doc });
    // Caret in the middle of the old card's body.
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, existing.child(0).nodeSize + 5)));
    const card = buildCard('New', buildCite(fields(), opts), 'https://www.theatlantic.com/x', ['New body.']);
    const next = state.apply(insertCardTransaction(state, card));
    const names: string[] = [];
    next.doc.forEach((n) => names.push(`${n.type.name}:${n.child(0).textContent}`));
    expect(names).toEqual(['card:Old tag', 'card:New']);
    expect(next.selection.$head.parent.type.name).toBe('tag');
    expect(next.selection.$head.parent.textContent).toBe('New');
  });
});

describe('reading a pasted source', () => {
  it('detects a lone URL', () => {
    expect(isSingleUrl(' https://a.example/x?y=1 ')).toBe(true);
    expect(isSingleUrl('https://a.example/x and more')).toBe(false);
    expect(isSingleUrl('ftp://a.example')).toBe(false);
  });

  it('plain text with a header: fills author/date/title and leaves those lines unticked', () => {
    const text = [
      'https://www.reuters.com/world/story',
      'Ports Brace for Strike',
      'By ANN SMITH and Bo Jones',
      'March 3, 2024',
      '',
      'Dockworkers on the East Coast voted to authorize a strike that could halt shipping at dozens of ports within weeks.',
      '',
      'Shippers have begun rerouting cargo to the West Coast in anticipation.',
    ].join('\n');
    const r = readSource({ text, html: null, url: '' }, now);
    expect(r.meta.url).toBe('https://www.reuters.com/world/story');
    expect(r.meta.publication).toBe('Reuters');
    expect(r.meta.authors.map((a) => a.name)).toEqual(['Ann Smith', 'Bo Jones']);
    expect(r.meta.date).toEqual({ year: 2024, month: 3, day: 3 });
    expect(r.meta.title).toBe('Ports Brace for Strike');
    expect(r.paragraphs).toHaveLength(5);
    expect(r.unchecked.sort()).toEqual([0, 1, 2]);
  });

  it('HTML clipboard flavour: paragraphs from the markup, metadata empty but editable', () => {
    const html = '<meta charset="utf-8"><p>First copied paragraph, long enough to count as article text.</p><p>Second copied paragraph with a footnote.<sup>3</sup> And more.</p>';
    const r = readSource({ text: 'ignored plain flavour', html, url: 'https://blog.example.org/post' }, now);
    expect(r.paragraphs).toEqual([
      'First copied paragraph, long enough to count as article text.',
      'Second copied paragraph with a footnote. And more.',
    ]);
    expect(r.meta.url).toBe('https://blog.example.org/post');
    expect(r.meta.authors).toEqual([]);
  });

  it('PDF paste fixture becomes clean paragraphs', () => {
    const text = readFileSync(resolve(__dirname, 'fixtures/articles/pdf-paste.txt'), 'utf8');
    const r = readSource({ text, html: null, url: '' }, now);
    expect(r.paragraphs).toHaveLength(5);
    expect(r.paragraphs[0]).toContain('their commitments.');
    expect(r.meta.publication).toBe('');
  });
});

describe('command registration', () => {
  it('is a ribbon command with palette aliases and a default key', () => {
    expect(RIBBON_COMMAND_IDS).toContain('cardFromUrl');
    expect(CARD_FROM_URL_LABELS.cardFromUrl).toBe('Card from URL / Text');
    for (const a of ['cut card', 'url', 'article', 'cite', 'new card']) expect(RIBBON_COMMAND_ALIASES.cardFromUrl).toContain(a);
    expect(DEFAULT_RIBBON_KEYS.cardFromUrl).toBe('Mod-Alt-w');
  });
});
