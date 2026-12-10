/**
 * Check Cites and Fix Cite with standard cites (team formatting guide), next to
 * classic cites. Invented names and sites throughout.
 */
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { checkCardLocal, readCardCite, type CiteCheckOptions, type CiteIssueKind } from '../../src/editor/cite-check.js';
import { buildCiteFromMeta, buildFixTransaction, extractUrlMeta, type CiteFixOptions } from '../../src/editor/cite-fix.js';
import { isStandardCite, parseCite } from '../../src/editor/cite-parse.js';
import { buildCite, buildCard } from '../../src/editor/card-from-url.js';

const NOW = new Date(2026, 11, 8);
const OPTS: CiteCheckOptions = { shortFormat: 'yy', requireUrl: true, now: NOW };
const FIX: CiteFixOptions = { ...OPTS, dateFormat: 'mdy-dash', style: 'standard' };

const citeMark = schema.marks['cite_mark']!.create();
const tag = (t: string) => schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(t));
const body = (t: string) => schema.nodes['card_body']!.create(null, schema.text(t));
/** A cite paragraph; `[[...]]` marks the Cite-styled part. */
function citeP(src: string): PMNode {
  const parts: PMNode[] = [];
  const re = /\[\[(.+?)\]\]/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (m.index > last) parts.push(schema.text(src.slice(last, m.index)));
    parts.push(schema.text(m[1]!, [citeMark]));
    last = m.index + m[0].length;
  }
  if (last < src.length) parts.push(schema.text(src.slice(last)));
  return schema.nodes['cite_paragraph']!.create(null, parts);
}
const card = (...k: PMNode[]) => schema.nodes['card']!.createChecked(null, k);
const kinds = (c: PMNode, opts = OPTS): CiteIssueKind[] => checkCardLocal(c, opts).issues.map((i) => i.kind);

const ONE = 'Mara [[Quill ’25]]. Undergraduate student at Fenwick University. “Debate Team Wins Big, Led by Coach Ortiz.” The Lantern. April 28, 2025. https://lantern.example/debate-wins/.';
const TWO =
  'Ruth [[Kessler ’25]]. Senior counsel at the Example Justice Center, JD from Calder Law. Omar Haddad. Counsel at the Example Justice Center. “What Courts Can Do If Orders Are Ignored.” Example Justice Center. February 14, 2025. https://justice.example/what-courts-can-do.';
const FOUR =
  'Gil [[Marsh ’25]]. Senior adviser for grid technology. Ana Pike. Retired officer. Teo Vance. Analyst. et. al. “Protecting the Grid From an EMP.” Readiness Weekly. March 12, 2025. https://readiness.example/emp-grid.';
const TIME = 'Mara [[Quill ’11-9]]. Student at Fenwick University. “Stimulus Set to Pass.” The Lantern. November 9, 2026. https://lantern.example/stimulus/.';
const JOURNAL =
  'Hal [[Verity ’23]]. Professor of Ecology at Westbrook University. Ina Moss. Lecturer at Calder College. “Reef Recovery After Bleaching.” Journal of Marine Systems, vol. 41, no. 2, p. 112–130. 2023. https://doi.org/10.5555/jms.2023.0412.';
const JOURNAL_NO_URL = 'Lia [[Van Horn ’24]]. Professor of Psychology at Westbrook University. “Fair Procedures and Group Trust.” Review of Social Studies, vol. 35, no. 2. 2024.';
const BOOK = 'Priya [[Natarajan ’21]]. Professor of Law at Eastvale Law School. “The Treaty Clause in Practice.” Eastvale University Press. 2021. Ch. 4.';
const COURT = 'Rosa [[Lindqvist ’19]]. Judge of the Court of Appeals. Avery v. Morrow. 912 F.3d 220, Court of Appeals for the Ninth Circuit. 2019.';
const NO_AUTHOR = '[[The Lantern ’25]]. “Debate Team Wins Big.” April 28, 2025. https://lantern.example/debate-wins/.';
const CLASSIC = '[[Smith 20]] [John Smith, Professor of Law, "The Long Peace," Example Law Review, 3-4-2020, https://example.edu/peace, accessed 5-6-2021]';

describe('Check Cites accepts correct standard cites', () => {
  for (const [name, src] of Object.entries({ ONE, TWO, FOUR, TIME, JOURNAL, JOURNAL_NO_URL, BOOK, COURT, NO_AUTHOR })) {
    it(`${name} is clean`, () => {
      expect(kinds(card(tag('T'), citeP(src), body('Evidence.')))).toEqual([]);
    });
  }

  it('reads the standard parts', () => {
    const p = parseCite(TWO.replace(/\[\[|\]\]/g, ''), { now: NOW });
    expect(isStandardCite(p)).toBe(true);
    expect(p.short?.text).toBe('Ruth Kessler ’25');
    expect(p.title?.text).toBe('What Courts Can Do If Orders Are Ignored');
    expect(p.source).toBe('Example Justice Center');
    const court = parseCite(COURT.replace(/\[\[|\]\]/g, ''), { now: NOW });
    expect(court.title?.text).toBe('Avery v. Morrow');
    expect(court.source).toBe('912 F.3d 220, Court of Appeals for the Ninth Circuit');
    const time = parseCite(TIME.replace(/\[\[|\]\]/g, ''), { now: NOW });
    expect(time.short?.date.text).toBe('’11-9');
  });

  it('the classic short-cite setting does not change what a standard cite should read', () => {
    expect(kinds(card(tag('T'), citeP(ONE), body('x')), { ...OPTS, shortFormat: 'yyyy' })).toEqual([]);
    expect(kinds(card(tag('T'), citeP(ONE), body('x')), { ...OPTS, shortFormat: 'apos' })).toEqual([]);
  });

  it('old-style cites in existing documents stay valid', () => {
    expect(kinds(card(tag('T'), citeP(CLASSIC), body('x')))).toEqual([]);
  });
});

describe('Check Cites still flags broken standard cites', () => {
  it('Cite style on the whole name or the whole cite', () => {
    expect(kinds(card(tag('T'), citeP(ONE.replace('Mara [[Quill ’25]]', '[[Mara Quill ’25]]')), body('x')))).toContain('short-unstyled');
    expect(kinds(card(tag('T'), citeP(`[[${ONE.replace(/\[\[|\]\]/g, '')}]]`), body('x')))).toContain('short-unstyled');
  });

  it('a straight apostrophe is a small fix, and a year that disagrees with the date is flagged', () => {
    expect(kinds(card(tag('T'), citeP(ONE.replace('’25', "'25")), body('x')))).toContain('short-format');
    expect(kinds(card(tag('T'), citeP(ONE.replace('’25', '’24')), body('x')))).toContain('year-mismatch');
  });

  it('missing date, missing URL, no title or source', () => {
    expect(kinds(card(tag('T'), citeP('Mara [[Quill]]. Student at Fenwick. “A Title.” The Lantern. https://lantern.example/a.'), body('x')))).toEqual(
      expect.arrayContaining(['missing-date']),
    );
    expect(kinds(card(tag('T'), citeP('Mara [[Quill ’25]]. Student at Fenwick. “A Title.” The Lantern. April 28, 2025.'), body('x')))).toContain('missing-url');
    expect(kinds(card(tag('T'), citeP('Mara [[Quill ’25]]. Student at Fenwick. 2025.'), body('x')))).toContain('missing-source');
  });
});

describe('Fix Cite in the standard style', () => {
  const run = (c: PMNode, opts: CiteFixOptions = FIX) => {
    const doc = schema.nodes['doc']!.createChecked(null, [c]);
    const state = EditorState.create({ doc });
    const r = buildFixTransaction(state, [0], opts);
    return r ? r.tr.doc.firstChild! : c;
  };

  it('leaves a correct standard cite alone (no access date added)', () => {
    const c = card(tag('T'), citeP(ONE), body('x'));
    expect(run(c)).toBe(c);
  });

  it('curls a straight apostrophe', () => {
    const fixed = run(card(tag('T'), citeP(ONE.replace('’25', "'25")), body('x')));
    expect(readCardCite(fixed, NOW)!.text).toContain('Mara Quill ’25.');
    expect(kinds(fixed)).toEqual([]);
  });

  it('adds the oral cite after the first author when it is missing', () => {
    const fixed = run(card(tag('T'), citeP('Mara Quill. Student at Fenwick University. “A Title.” The Lantern. April 28, 2025. https://lantern.example/a.'), body('x')));
    const text = readCardCite(fixed, NOW)!.text;
    expect(text.startsWith('Mara Quill ’25. Student at Fenwick University.')).toBe(true);
    expect(kinds(fixed)).toEqual([]);
  });

  it('builds a URL-only cite in the standard style, sanitized, the oral cite marked', () => {
    const meta = extractUrlMeta(['By Ann Smith and Bo Jones | Updated June 2, 2021', 'Body text.'], 'https://www.reuters.com/x?utm_source=tw', NOW)!;
    const built = buildCiteFromMeta(meta, 'https://www.reuters.com/x?utm_source=tw', FIX, null);
    // Missing quals are left out by default (the placeholder is an option).
    expect(built.text).toBe('Ann Smith ’21. Bo Jones. Reuters. June 2, 2021. https://www.reuters.com/x.');
    expect(built.text.slice(built.markFrom, built.markTo)).toBe('Smith ’21');
  });

  it('a classic cite is not converted in standard mode', () => {
    const c = card(tag('T'), citeP(CLASSIC), body('x'));
    expect(run(c)).toBe(c);
  });

  it('a bracketed classic cite with no short cite gets a classic short cite, not a hybrid', () => {
    const src = '[John Smith, Professor of Law, “The Long Peace,” Example Law Review, 3-4-2020, https://example.edu/peace, accessed 5-6-2021]';
    const text = readCardCite(run(card(tag('T'), citeP(src), body('x'))), NOW)!.text;
    expect(text.startsWith('Smith 20 [John Smith, Professor of Law')).toBe(true);
    expect(text).not.toContain('’20.');
  });
});

describe('review regressions', () => {
  it('a standard cite of an old source (four-digit year) is standard: no access date asked, Fix Cite adds none', () => {
    const old = 'John [[Smith 1920]]. Professor at Example College. “An Old Essay.” The Example Times. March 1920. https://times.example/old.';
    const p = parseCite(old.replace(/\[\[|\]\]/g, ''), { now: NOW });
    expect(isStandardCite(p)).toBe(true);
    expect(kinds(card(tag('T'), citeP(old), body('x')))).toEqual([]);
    const book = 'John [[Smith 1920]]. Professor. “An Old Essay.” Example Press. 1920. Ch. 2.';
    expect(kinds(card(tag('T'), citeP(book), body('x')))).toEqual([]);
  });

  it('a classic apostrophe cite with a year range is not newly flagged', () => {
    const c = "[[Smith '19]]-20 [John Smith, Professor of Law, \"The Long Peace,\" Example Law Review, 2019-2020, https://example.edu/peace, accessed 5-6-2021]";
    const before = kinds(card(tag('T'), citeP(c), body('x')), { ...OPTS, shortFormat: 'apos' });
    expect(before).not.toContain('short-format');
  });

  it('"Updated 12 Jan. 2025" is not a court reporter, so a missing URL is still flagged', () => {
    const c = 'Mara [[Quill ’25]]. Student. “A Title.” The Lantern. Updated 12 Jan. 2025.';
    expect(kinds(card(tag('T'), citeP(c), body('x')))).toContain('missing-url');
  });
});

describe('a card built by Card from URL in the standard style passes Check Cites', () => {
  it('cite mark on the oral cite only, link on the URL, clean report', () => {
    const cite = buildCite(
      {
        authors: [{ name: 'Mara Quill', qual: 'Student at Fenwick' }, { name: 'Ivo Brandt', qual: 'Student at Calder' }],
        date: { year: 2025, month: 4, day: 28 },
        title: 'A Title',
        publication: 'The Lantern',
        url: 'https://lantern.example/a?utm_source=x&mod=y',
      },
      { shortFormat: 'yy', dateFormat: 'mdy-dash', now: NOW, style: 'standard' },
    );
    const c = buildCard('Tag', cite, '', ['Body.']);
    const para = c.child(1);
    const runs: string[] = [];
    para.forEach((n) => runs.push(`${n.marks.map((m) => m.type.name).join('+') || '-'}:${n.text}`));
    expect(runs).toEqual([
      '-:Mara ',
      'cite_mark:Quill ’25',
      '-:. Student at Fenwick. Ivo Brandt. Student at Calder. “A Title.” The Lantern. April 28, 2025. ',
      'link:https://lantern.example/a',
      '-:.',
    ]);
    expect(kinds(c)).toEqual([]);
  });
});
