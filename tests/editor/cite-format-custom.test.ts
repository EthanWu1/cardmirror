// @vitest-environment jsdom
/**
 * The customizable cite format (Settings → Cites → Cite format): each
 * option changes what the builder writes, stored values stay bounded,
 * presets and "Reset to default", the preview, the AI prompt, and Check
 * Cites with a custom format. Invented names and sites throughout.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { schema, newHeadingId } from '../../src/schema/index.js';
import {
  DEFAULT_CITE_FORMAT,
  buildStandardCite,
  defaultCiteFormat,
  sanitizeCiteFormat,
  type CiteFields,
  type CiteFormat,
} from '../../src/editor/cite-format.js';
import { buildCard, buildCite } from '../../src/editor/card-from-url.js';
import { checkCardLocal, type CiteCheckOptions, type CiteIssueKind } from '../../src/editor/cite-check.js';
import { settings } from '../../src/editor/settings.js';
import { applyCitePreset, buildCiteFormatEditor, currentPreset, previewCite } from '../../src/editor/cite-format-ui.js';
import { builtInCitePrompt, customCitePrompt, STANDARD_AI_CITE_PROMPT } from '../../src/editor/ai/cite-creator.js';

const NOW = new Date(2026, 11, 8);
const F: CiteFields = {
  authors: [
    { name: 'Mara Quill', qual: 'Professor of Energy Policy at Fenwick University' },
    { name: 'Teo Vance', qual: 'Analyst at the Grid Lab' },
  ],
  date: { year: 2025, month: 4, day: 28 },
  title: 'Grid Operators Brace',
  publication: 'The Lantern',
  url: 'https://lantern.example/grid?utm_source=x',
};
const DEFAULT_TEXT =
  'Mara Quill ’25. Professor of Energy Policy at Fenwick University. Teo Vance. Analyst at the Grid Lab. “Grid Operators Brace.” The Lantern. April 28, 2025. https://lantern.example/grid.';

const fmt = (over: Partial<CiteFormat>): CiteFormat => ({ ...defaultCiteFormat(), ...over });
const build = (over: Partial<CiteFormat>, f: CiteFields = F) => buildStandardCite(f, NOW, fmt(over));
const marked = (c: { text: string; markFrom: number; markTo: number }) => c.text.slice(c.markFrom, c.markTo);

describe('each option changes the cite', () => {
  it('the default writes the guide format', () => {
    const c = build({});
    expect(c.text).toBe(DEFAULT_TEXT);
    expect(marked(c)).toBe('Quill ’25');
  });

  it('parts can be hidden and reordered; the oral cite stays first', () => {
    const elements = defaultCiteFormat().elements.filter((e) => e.key !== 'quals');
    const date = elements.findIndex((e) => e.key === 'date');
    elements.unshift(elements.splice(date, 1)[0]!);
    expect(build({ elements: [...elements, { key: 'quals', on: false }] }).text).toBe(
      'Mara Quill ’25. April 28, 2025. “Grid Operators Brace.” The Lantern. https://lantern.example/grid.',
    );
    const noUrl = build({ elements: defaultCiteFormat().elements.map((e) => ({ ...e, on: e.key !== 'place' })) });
    expect(noUrl.text.endsWith('The Lantern. April 28, 2025.')).toBe(true);
    expect(noUrl.urlAt).toBe(-1);
  });

  it('first name, year form, date form', () => {
    expect(build({ firstName: false }).text.startsWith('Quill ’25. Professor')).toBe(true);
    expect(marked(build({ firstName: false }))).toBe('Quill ’25');
    expect(build({ yearForm: 'yy' }).text.startsWith('Mara Quill 25. ')).toBe(true);
    expect(build({ yearForm: 'yyyy' }).text.startsWith('Mara Quill 2025. ')).toBe(true);
    expect(build({ dateForm: 'mdy-dash' }).text).toContain(' 4-28-2025. ');
    expect(build({ dateForm: 'iso' }).text).toContain(' 2025-04-28. ');
    expect(build({ dateForm: 'year' }).text).toContain('The Lantern. 2025. ');
  });

  it('month-day: on within the window, off when turned off, window adjustable', () => {
    const recent = { ...F, date: { year: 2026, month: 11, day: 9 } };
    expect(build({}, recent).text.startsWith('Mara Quill ’11-9. ')).toBe(true);
    expect(build({ monthDay: false }, recent).text.startsWith('Mara Quill ’26. ')).toBe(true);
    const older = { ...F, date: { year: 2026, month: 8, day: 20 } };
    expect(build({}, older).text.startsWith('Mara Quill ’26. ')).toBe(true);
    expect(build({ monthDayWindow: 4 }, older).text.startsWith('Mara Quill ’8-20. ')).toBe(true);
  });

  it('comma separator puts commas between parts, inside the title quotes, and a period at the end', () => {
    expect(build({ separator: 'comma' }).text).toBe(
      'Mara Quill ’25, Professor of Energy Policy at Fenwick University, Teo Vance, Analyst at the Grid Lab, “Grid Operators Brace,” The Lantern, April 28, 2025, https://lantern.example/grid.',
    );
  });

  it('title quotes', () => {
    expect(build({ titleQuotes: 'straight' }).text).toContain(' "Grid Operators Brace." ');
    expect(build({ titleQuotes: 'none' }).text).toContain(' Grid Operators Brace. The Lantern.');
  });

  it('authors before "et. al." and its text', () => {
    const many = { ...F, authors: [...F.authors, { name: 'Ana Pike', qual: 'Officer' }] };
    expect(build({ maxAuthors: 1 }, many).text).toContain('Fenwick University. et. al. “Grid');
    expect(build({ maxAuthors: 1, etAl: 'et al.' }, many).text).toContain('Fenwick University. et al. “Grid');
    expect(build({ maxAuthors: 3 }, many).text).toContain('Ana Pike. Officer. “Grid');
  });

  it('co-authors in the oral cite', () => {
    const c = build({ coauthors: 'short' });
    expect(c.text.startsWith('Mara Quill & Vance ’25. Professor of Energy Policy at Fenwick University. “Grid')).toBe(true);
    expect(marked(c)).toBe('Quill & Vance ’25');
    const three = build({ coauthors: 'short' }, { ...F, authors: [...F.authors, { name: 'Ana Pike', qual: '' }] });
    expect(three.text.startsWith('Mara Quill et. al. ’25. ')).toBe(true);
  });

  it('what the Cite mark covers', () => {
    expect(marked(build({ markScope: 'last' }))).toBe('Quill');
    expect(marked(build({ markScope: 'name' }))).toBe('Mara Quill ’25');
    const full = build({ markScope: 'last-fullyear' });
    expect(full.text.startsWith('Mara Quill 2025. ')).toBe(true);
    expect(marked(full)).toBe('Quill 2025');
  });

  it('URL sanitizing can be turned off; the qualifications limit cuts at a comma', () => {
    expect(build({ sanitizeUrls: false }).text).toContain('https://lantern.example/grid?utm_source=x.');
    const long = { ...F, authors: [{ name: 'Mara Quill', qual: 'Professor of Energy Policy, Director of the Grid Lab, Editor of the Review' }] };
    expect(build({ qualMax: 40 }, long).text).toContain('Mara Quill ’25. Professor of Energy Policy. “Grid');
    expect(build({ qualMax: 0 }, long).text).toContain('Editor of the Review.');
  });
});

describe('stored values stay bounded', () => {
  it('bad or missing fields fall back, numbers clamp, elements stay complete and unique', () => {
    const f = sanitizeCiteFormat({
      elements: [{ key: 'date', on: false }, { key: 'date', on: true }, { key: 'bogus', on: true }],
      yearForm: 'roman',
      monthDayWindow: 99,
      maxAuthors: -4,
      etAl: 'x'.repeat(500),
      qualMax: 99999,
      separator: ';',
      extra: 'dropped',
    });
    expect(f.elements.map((e) => e.key)).toEqual(['date', 'quals', 'title', 'publication', 'place']);
    expect(f.elements[0]!.on).toBe(false);
    expect(f.yearForm).toBe('apos');
    expect(f.monthDayWindow).toBe(12);
    expect(f.maxAuthors).toBe(1);
    expect(f.etAl.length).toBe(20);
    expect(f.qualMax).toBe(400);
    expect(f.separator).toBe('period');
    expect('extra' in f).toBe(false);
    expect(sanitizeCiteFormat(null)).toEqual(defaultCiteFormat());
    expect(sanitizeCiteFormat(DEFAULT_CITE_FORMAT)).toEqual(defaultCiteFormat());
  });
});

describe('presets, reset, preview and the AI prompt', () => {
  afterEach(() => applyCitePreset('default'));

  it('the default preset is the default; a change makes it custom; reset brings it back', () => {
    applyCitePreset('default');
    expect(currentPreset()).toBe('default');
    expect(builtInCitePrompt()).toBe(STANDARD_AI_CITE_PROMPT);
    settings.set('citeFormat', fmt({ separator: 'comma' }));
    expect(currentPreset()).toBe('custom');
    expect(previewCite(NOW).text).toContain('Mara Quill ’25, Professor');
    expect(builtInCitePrompt()).toContain('Dana Okafor ’24, Senior Fellow');
    applyCitePreset('default');
    expect(currentPreset()).toBe('default');
    expect(settings.get('citeFormat')).toEqual(defaultCiteFormat());
  });

  it('classic presets switch the style and the short-cite form', () => {
    applyCitePreset('classic-apos');
    expect(settings.get('citeStyle')).toBe('classic');
    expect(settings.get('citeShortFormat')).toBe('apos');
    expect(currentPreset()).toBe('classic-apos');
    expect(previewCite(NOW).text.startsWith("Quill & Vance '25 [")).toBe(true);
    expect(builtInCitePrompt()).not.toBe(STANDARD_AI_CITE_PROMPT);
  });

  it('the editor shows the preview with the marked part bold and updates it on change', () => {
    applyCitePreset('default');
    const ed = buildCiteFormatEditor();
    document.body.appendChild(ed);
    expect(ed.querySelector('.pmd-citefmt-preview strong')!.textContent).toMatch(/^Quill ’\d/);
    const year = [...ed.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === 'yyyy'))!;
    year.value = 'yyyy';
    year.dispatchEvent(new Event('change'));
    expect(ed.querySelector('.pmd-citefmt-preview strong')!.textContent).toBe('Quill 2025');
    expect(ed.textContent).toContain('Reset to default');
    expect(ed.textContent).not.toMatch(/\bCME\b/);
    ed.remove();
  });

  it('the custom prompt spells out the format and shows examples the builder wrote', () => {
    const p = customCitePrompt(fmt({ yearForm: 'yyyy', titleQuotes: 'none', sanitizeUrls: false }), NOW);
    expect(p).toContain('four-digit year');
    expect(p).toContain('with no quotes');
    expect(p).toContain('Keep URLs exactly as given.');
    expect(p).toContain('Dana Okafor 2024. Senior Fellow at the Halvorsen Institute. Grid Storage Is Outrunning Forecasts. Meridian Review.');
    expect(p).toContain('"Okafor 2024"');
  });
});

describe('Check Cites with a custom format', () => {
  const kinds = (c: ReturnType<typeof buildCard>, format?: CiteFormat): CiteIssueKind[] => {
    const opts: CiteCheckOptions = { shortFormat: 'yy', requireUrl: true, now: NOW, ...(format ? { format } : {}) };
    return checkCardLocal(c, opts).issues.map((i) => i.kind);
  };
  const cardFor = (format: CiteFormat) =>
    buildCard('Tag', buildCite({ ...F, authors: [...F.authors] }, { shortFormat: 'yy', dateFormat: 'mdy-dash', now: NOW, style: 'standard', format }), '', ['Body.']);

  const cases: Array<[string, Partial<CiteFormat>]> = [
    ['default', {}],
    ['two-digit year', { yearForm: 'yy' }],
    ['four-digit year', { yearForm: 'yyyy' }],
    ['comma separator', { separator: 'comma' }],
    ['no first name', { firstName: false }],
    ['mark on last name only', { markScope: 'last' }],
    ['mark on whole name', { markScope: 'name' }],
    ['last + full year', { markScope: 'last-fullyear' }],
    ['co-authors in the oral cite', { coauthors: 'short' }],
    ['no URL part', { elements: defaultCiteFormat().elements.map((e) => ({ ...e, on: e.key !== 'place' })) }],
    ['straight quotes, ISO dates', { titleQuotes: 'straight', dateForm: 'iso' }],
  ];
  for (const [name, over] of cases) {
    it(`a cite the app wrote in "${name}" is clean under that format`, () => {
      const format = fmt(over);
      expect(kinds(cardFor(format), format)).toEqual([]);
    });
  }

  const citeMark = schema.marks['cite_mark']!.create();
  const cardOf = (before: string, mark: string, after: string) =>
    schema.nodes['card']!.createChecked(null, [
      schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text('T')),
      schema.nodes['cite_paragraph']!.create(null, [
        ...(before ? [schema.text(before)] : []),
        schema.text(mark, [citeMark]),
        schema.text(after),
      ]),
      schema.nodes['card_body']!.create(null, schema.text('Body.')),
    ]);

  it('cites already in documents stay valid under a custom format: the default shape and classic', () => {
    const format = fmt({ yearForm: 'yyyy', separator: 'comma' });
    expect(kinds(cardOf('Mara ', 'Quill ’25', '. Professor. “A Title.” The Lantern. April 28, 2025. https://lantern.example/a.'), format)).toEqual([]);
    expect(kinds(cardOf('', 'Smith 20', ' [John Smith, Professor, "T," Review, 3-4-2020, https://x.example/a, accessed 5-6-2021]'), format)).toEqual([]);
  });

  it('a broken cite is still flagged under a custom format', () => {
    const format = fmt({ markScope: 'last' });
    // The whole cite marked.
    expect(kinds(cardOf('', 'Mara Quill ’25. Professor. “A Title.” The Lantern. April 28, 2025.', ' https://lantern.example/a.'), format)).toContain('short-unstyled');
    // No date at all.
    expect(kinds(cardOf('Mara ', 'Quill', '. Professor. “A Title.” The Lantern. https://lantern.example/a.'), format)).toContain('missing-date');
    // The mark the format does not use (whole name) is still flagged.
    expect(kinds(cardOf('', 'Mara Quill ’25', '. Professor. “A Title.” The Lantern. April 28, 2025. https://lantern.example/a.'), format)).toContain('short-unstyled');
  });

  it('a name-first cite in the format needs no access date; a bracketed classic cite still asks for one', () => {
    const format = fmt({ yearForm: 'yy', separator: 'comma' });
    const nameFirst = cardOf('Mara ', 'Quill 25', ', Professor, “A Title,” The Lantern, April 28, 2025, https://lantern.example/a.');
    expect(kinds(nameFirst)).toContain('access-date');
    expect(kinds(nameFirst, format)).toEqual([]);
    const classicNoAccess = cardOf('', 'Smith 20', ' [John Smith, Professor, "T," Review, 3-4-2020, https://x.example/a]');
    expect(kinds(classicNoAccess, format)).toContain('access-date');
  });
});
