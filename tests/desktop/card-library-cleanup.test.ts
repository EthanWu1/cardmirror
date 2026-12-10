/**
 * Card library cleanup: dashes, cite leftovers, cite text pasted into the
 * body, near copies that contain one another, highlighted cards first.
 * All names, titles and texts here are invented.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { zipSync, type Zippable } from 'fflate';
import type { Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { toDocx } from '../../src/export/index.js';
import { cleanTag, dashText } from '../../src/editor/card-library-tag.js';
import { citeLikeParagraph, previewHidesParagraph, stripPreviewCite } from '../../src/editor/card-library-body.js';
import { libraryHitCite, stripLeakedCite, withLibraryHead } from '../../src/editor/card-library-cite.js';
import { DEFAULT_CITE_FORMAT } from '../../src/editor/cite-format.js';
import { balanceBrackets, cleanUrl, normalizeLibraryCite, parseLibraryCite, pickCiteFields, tidyCiteFields } from '../../apps/desktop/src/card-library/cite-normalize.js';
import { nearCopyByMatches, SIG_K } from '../../apps/desktop/src/card-library/near-dup.js';
import { rankByBandAndQuality } from '../../apps/desktop/src/card-library/rank.js';
import { createCardLibraryCore, type CardLibraryCore } from '../../apps/desktop/src/card-library/core.js';
import { cardJsonAt, extractLibraryCards, markedPreview } from '../../apps/desktop/src/card-library/extract.js';

const NOW = new Date('2026-06-01T00:00:00Z');
const cite = (raw: string): string => normalizeLibraryCite(raw, parseLibraryCite(raw, NOW), '', NOW, DEFAULT_CITE_FORMAT).text;

describe('dashes', () => {
  it('a hyphen used as a dash becomes ---; hyphens inside words stay', () => {
    expect(cleanTag('extinction- even small exchanges kill billions')).toBe('Extinction---even small exchanges kill billions.');
    expect(cleanTag('war - and it goes nuclear')).toBe('War---and it goes nuclear.');
    expect(cleanTag('Collapse -it spreads fast')).toBe('Collapse---it spreads fast.');
    expect(cleanTag('US-China war is well-known to be likely')).toBe('US-China war is well-known to be likely.');
    // A hanging hyphen before "and" is not a dash.
    expect(cleanTag('pre- and post-war planning fails')).toBe('Pre- and post-war planning fails.');
    expect(dashText('Risk -- high — very')).toBe('Risk---high---very');
  });

  it('leaves URLs alone', () => {
    expect(dashText('A — https://example.org/a--b-c x - y')).toBe('A---https://example.org/a--b-c x---y');
  });

  it('cites write spaced hyphens as --- too, keeping the Cite mark on the name', () => {
    const f = parseLibraryCite('Doe 24 [Jane Doe, professor at Example University - Example City; "War - a History," Example Review, 2024]', NOW)!;
    const c = normalizeLibraryCite('', f, 'Doe 24', NOW, DEFAULT_CITE_FORMAT);
    expect(c.text).toContain('Example University---Example City');
    expect(c.text).toContain('War---a History');
    expect(c.text.slice(c.markFrom, c.markTo)).toBe('Doe ’24');
    // The renderer's own rebuild (the user's cite style) dashes too.
    const hit = libraryHitCite({ cite: c.text, citeMark: [c.markFrom, c.markTo], citeFields: f }, DEFAULT_CITE_FORMAT, NOW);
    expect(hit.text).toContain('War---a History');
    expect(hit.text.slice(hit.markFrom, hit.markTo)).toBe('Doe ’24');
  });
});

describe('cite leftovers', () => {
  it('balances brackets and cleans URL tails', () => {
    expect(balanceBrackets('Research. 61(2) x (')).toBe('Research. 61(2) x ');
    expect(balanceBrackets('a ] b [c] (')).toBe('a  b [c] ');
    expect(cleanUrl('https://example.org/page~~/.')).toBe('https://example.org/page');
    expect(cleanUrl('https://example.org/a_(b)')).toBe('https://example.org/a_(b)');
    expect(cleanUrl('https://example.org/a).')).toBe('https://example.org/a');
  });

  it('drops a dangling "(" and the first name of the long cite from the quals', () => {
    const c = cite('Starr 17, senior scientist at Example University, (Steven, 2017, "Turning Away From Risk," Example Bulletin, https://example.org/s~~/.)');
    expect(c).toBe('Steven Starr ’17. senior scientist at Example University. “Turning Away From Risk.” Example Bulletin. 2017. https://example.org/s.');
  });

  it('does not repeat the surname at the start of the quals', () => {
    const c = cite('von Hallen 18 [Ernst von Hallen; von Hallen is a German scientist and politician; "Come On," Example Press, 2018]');
    expect(c).toContain('Ernst von Hallen ’18. German scientist and politician.');
  });

  it('removes stray stars and turns "et al." into the more-authors flag', () => {
    const f = parseLibraryCite('Bonar 23, PhD, professor of ecology at Example University; *Ana Medel, Will Rip. et. al. "Wild Animals," Example Science, 2023', NOW)!;
    expect(f.a[0]!.q).not.toMatch(/\*|et\.? al/);
    expect(f.m).toBe(1);
  });

  it('prefers the full name the cite gives over the short cite surname', () => {
    const c = cite('Bakher 22, Ph.D. in Public Policy (Zia Rozen-Bakher, March 17 2022, "Trade and War," Example Journal)');
    expect(c.startsWith('Zia Rozen-Bakher ’22. Ph.D. in Public Policy.')).toBe(true);
  });

  it('replaces a "name" that is a qualification with the short cite author', () => {
    const c = cite('Larsen 20, Senior Advisor, Example Institute for Futures Studies. et al. (Nils, 6-25-2020, "Future Risks", Example Blog, https://example.org/f)');
    expect(c.startsWith('Nils Larsen ’20. Senior Advisor, Example Institute for Futures Studies.')).toBe(true);
    expect(c).not.toContain('(');
  });

  it('a lone first name before the long cite and a title before the name', () => {
    expect(cite('Pyo ‘18. Salva, Department of Biology, Example University. 10/01/2018. “Growth and Risk.” Example Journal')).toMatch(/^Salva Pyo ’18\. Department of Biology/);
    expect(cite('Thorn 23, PhD, Assistant Professor at Example University. (David, 7-8-2023, "Risks," Example Blog)')).toMatch(/^David Thorn ’23\./);
  });

  it('a publication that is only a date, or a day read as a year, is not kept', () => {
    const f = parseLibraryCite('Brown 18. Writer for Example Daily. “Thaw.” March 1, 2018. https://example.org/t', NOW)!;
    expect(cite('Brown 18. Writer for Example Daily. “Thaw.” March 1, 2018. https://example.org/t')).not.toMatch(/March 1\. March 1/);
    expect(f.y).toBe(2018);
  });

  it('tidies fields stored by an older version (query time) and is idempotent', () => {
    const old = { a: [{ n: 'PhD Lane', q: 'Lane is a *senior fellow at Example Center, (' }], y: 2020, t: 'A [Title', u: 'https://example.org/x~~/.' };
    const t = tidyCiteFields(old, NOW);
    expect(t.a[0]).toEqual({ n: 'Lane', q: 'senior fellow at Example Center' });
    expect(t.t).toBe('A Title');
    expect(t.u).toBe('https://example.org/x');
    expect(tidyCiteFields(t, NOW)).toEqual(t);
  });

  it('a short cite run into its bracket keeps the year and the quals', () => {
    const f = parseLibraryCite('Smyth 24’[Karl Smyth; a project researcher at Example Institute, Example University; 08-24 ; Example Briefings; https://example.org/b.pdf;] JC', NOW)!;
    expect(f.a[0]!.n).toBe('Karl Smyth');
    expect(f.y).toBe(2024);
    expect(f.a[0]!.q).toMatch(/^project researcher at Example Institute/);
    expect(f.a[0]!.q).not.toMatch(/08-24/);
  });

  it('a hyphenated given name is kept', () => {
    expect(cite('Chung-in Park 23. Professor at Example University. “Peace.” 2023.')).toMatch(/^Chung-in Park ’23\./);
  });

  it('keeps the stored fields when reading the cite again gives less', () => {
    const stored = { a: [{ n: 'Ann Roe', q: 'Professor at Example University' }, { n: 'Bo Li', q: '' }], y: 2021, t: 'Title' };
    // Unreadable now: the stored fields, tidied.
    expect(pickCiteFields('whereas the text starts like a sentence', stored, NOW)).toEqual(tidyCiteFields(stored, NOW));
    // No year: the stored fields.
    expect(pickCiteFields('Ann Roe and Bo Li. Example University.', stored, NOW)!.y).toBe(2021);
    // Fewer authors is not a reason: old extra "authors" were often not names.
    const fake = { a: [{ n: 'John Smith', q: 'Professor' }, { n: 'Yale University', q: '' }], y: 2020 };
    expect(pickCiteFields('Smith 20, Professor at Yale, 2020', fake, NOW)!.a.map((a) => a.n)).not.toContain('Yale University');
    expect(pickCiteFields('Roe 21. Professor at Example University. “Title.”', stored, NOW)!.a.length).toBe(1);
    // As good or better: the new reading.
    expect(pickCiteFields('Roe and Li 21. Professors at Example University. “Title.” Example Journal.', stored, NOW)!.p).toBe('Example Journal');
    expect(pickCiteFields('Roe 21. Professor at Example University.', null, NOW)!.y).toBe(2021);
  });

  it('a body paragraph is not read as a cite', () => {
    expect(parseLibraryCite('whereas there was little awareness of the issue until the 1511 transformation', NOW)).toBeNull();
  });
});

describe('cite text in the body', () => {
  const ROCK = 'Rock and Tune 25 [Alan Rock, Distinguished Professor of Climate Science, Example University; Owen B. Tune, Professor of Atmospheric Science, Example College; “Winter Again,” Example Journal, 2025, https://example.org/winter]';
  const ZIA = 'Rozen-Bakher 22 [*English not native language. Zia Rozen-Bakher, March 17 2022, Example Journal, https://example.org/z]';
  const BIO = 'Alan Rock, Distinguished Professor of Climate Science, Example University; Owen B. Tune, Professor of Atmospheric Science, Example College';

  it('Insert leaves out only a bare URL or a copy of the cite with its own URL', () => {
    // (a) A bare URL, with or without the cutter's initials, whatever the cite.
    expect(citeLikeParagraph('https://example.org/2022/11/drought // asw', 'Lee 21')).toBe(true);
    expect(citeLikeParagraph('https://example.org/other')).toBe(true);
    // (b) The cite's words and its URL: an author bio pasted with the link.
    expect(citeLikeParagraph(`${BIO}, https://example.org/winter`, ROCK)).toBe(true);
    expect(citeLikeParagraph('*English not native language. Zia Rozen-Bakher, March 17 2022, Example Journal, https://example.org/z', ZIA)).toBe(true);
    // The same bio without the URL, or against another card's cite: kept.
    expect(citeLikeParagraph(BIO, ROCK)).toBe(false);
    expect(citeLikeParagraph(`${BIO}, https://example.org/winter`, 'Lee 21 [Kim Lee, Reporter, Example Daily, https://example.org/lee]')).toBe(false);
    // The cite's URL in a sentence of other words: kept.
    expect(citeLikeParagraph('Data at https://example.org/winter show a long famine after any war.', ROCK)).toBe(false);
    // No cite URL: only (a).
    expect(citeLikeParagraph(BIO, 'Rock 25 [Alan Rock, Distinguished Professor of Climate Science, Example University; Owen B. Tune, Professor of Atmospheric Science, Example College]')).toBe(false);
  });

  it('the preview also hides a copy of the cite naming its author and year', () => {
    expect(previewHidesParagraph(`${BIO}, 2025`, ROCK)).toBe(true);
    expect(previewHidesParagraph(BIO, ROCK)).toBe(false); // no year
    expect(previewHidesParagraph('Alan Rock, Example University, 2024', ROCK)).toBe(false); // not the cite's year
    const p = `${BIO}, 2025\n\n<u>Nuclear war</u> ==causes== a winter.\n\n${BIO}, 2025`;
    expect(stripPreviewCite(p, ROCK)).toBe(`<u>Nuclear war</u> ==causes== a winter.\n\n${BIO}, 2025`);
    // No marked text and no sign of any: nothing is hidden.
    expect(stripPreviewCite(`${BIO}, 2025\n\nPlain text.`, ROCK)).toBe(`${BIO}, 2025\n\nPlain text.`);
    // Headings stay, even after a hidden copy.
    expect(stripPreviewCite(`${BIO}, 2025\n\n1.6.2 Nuclear Weapons: The Forgotten Threat\n\n==war==`, ROCK)).toBe('1.6.2 Nuclear Weapons: The Forgotten Threat\n\n==war==');
  });

  // Ordinary openings of evidence: never left out on either path.
  const MUST_KEEP = [
    'In 2020, the Pentagon released a report warning that the risk of war was rising.',
    'COVID-19 killed over a million Americans by 2022, and the toll is still growing.',
    'China 2030 goals will require a vast build-out of coal and nuclear plants.',
    'Since 2008 (the financial crisis) markets have been slow to recover.',
    '2.5 billion people lack safe water, according to UNICEF12 The crisis is worsening every year.',
    '2019 was the hottest year on record for the oceans, and 2020 was hotter.',
    '40% of species face extinction by 2100, according to a report by Example University.',
    'Over 60 percent of Americans support a no-first-use policy, a 2021 poll by Example Institute found.',
    'Smith 2020 found that warming will cut crop yields by a fifth.',
    'Putin 2.0 is more dangerous than the leader of 2008, analysts say.',
    'The war killed millions.12 Scientists at Example University say a second one would be worse.',
    'Russia 2024: the year the arms control regime collapsed, said one senior fellow.',
    '1. The United States must lead, because no other state will act.',
    '1.6.2 Nuclear Weapons: The Forgotten Threat68 A nearly forgotten risk grows.',
    '1. Nuclear Proliferation',
    'A. United States Hegemony',
    'Title 42 (a public health order) let border agents expel migrants.',
    'Title 42, the public health policy, let border agents expel migrants at the southern border.',
    'Article 51 (self-defense) of the UN Charter permits force only after an armed attack.',
    'Apollo 11 (the first landing) proved American technological dominance.',
    "Vision 2030, Saudi Arabia's plan, depends on university graduates entering the workforce.",
    'Iraq 2003 - the invasion that policy experts still debate - cost trillions.',
    'Chinese President Xi Jinping, speaking at the Communist Party Congress in Beijing, warned Taiwan.',
    'Professor John Smith, a senior fellow at Harvard University, argues that Russia will invade Ukraine in 2025.',
    'Researchers at the university posted the data at https://data.gov/x showing warming accelerated.',
    'The Department of Energy says on its site (https://energy.gov) that grid failures doubled.',
    '[T]he Department of Defense must invest in resilience or lose the next war [emphasis added]',
    'Mearsheimer 2014 found that NATO expansion provoked Russia.',
    'Smith (2020) shows that deterrence fails.',
    'Smith, a professor at Yale, said "the danger is real."',
    'Rock (2025) shows that a winter would follow a war.',
  ];
  const CITES = ['Smith 20', 'Smith 25 [John Smith, Professor at Harvard University, 2025, https://example.org/smith]', ROCK];

  // Each probe sentence with the cite it was tried against (third review).
  const KAPLAN =
    'Kaplan 24 [Fred Kaplan, national security columnist at Slate, "Russia\'s Nuclear Threats Against Ukraine Are a Bluff, and Putin Knows the West Knows It," Slate, 3-4-2024, https://slate.com/news/2024/03/putin-nuclear-bluff.html]';
  const PAIRS: Array<[string, string]> = [
    ['Harvard 20 [Harvard Gazette, "Why Harvard Students Struggle With Mental Health," 2020, https://news.harvard.edu/x]', 'Harvard students struggle with mental health.'],
    ['Harvard 20 [Harvard Gazette, 2020]', 'Harvard sent over 20 students home.'],
    ['Harvard 20 [Harvard Gazette, 2020]', 'Harvard cut 2020 admissions in half.'],
    ['China Daily 25 [China Daily, 3-1-25, "Economy Grows"]', 'China grew 5% in 2025.'],
    ['Robock 19 [Alan Robock, Professor of Climate Science at Rutgers University, "Nuclear Winter Would Cause Global Famine," 2019]', 'Nuclear winter would cause global famine.'],
    ['Robock 19 [Alan Robock, Professor of Climate Science at Rutgers University, "Nuclear Winter Would Cause Global Famine," 2019]', 'Rutgers climate science professor Alan Robock warns of global famine.'],
    ['Robock 19 [Alan Robock, Professor of Climate Science at Rutgers University, 2019]', '• Robock 2019: nuclear winter kills billions'],
    ['Mearsheimer 14 [John Mearsheimer, "Why the Ukraine Crisis Is the West\'s Fault," Foreign Affairs, 2014]', 'Mearsheimer (2014): NATO expansion caused the crisis'],
    ['Mearsheimer 14 [John Mearsheimer, "Why the Ukraine Crisis Is the West\'s Fault," Foreign Affairs, 2014]', "The Ukraine crisis is the West's fault."],
    ['Mearsheimer 14 [John Mearsheimer, "Why the Ukraine Crisis Is the West\'s Fault," Foreign Affairs, 2014]', "Ukraine crisis: West's fault"],
    ['Yale 21 [Yale University Office of Public Affairs, "Yale Expands Financial Aid," 2021]', 'Yale University expands financial aid for students.'],
    ['Smith 22 [John Smith, Stanford, 2022]', 'Smith 2022, Table 1 — deaths per year'],
    ['Smith 22 [John Smith, Stanford, 2022]', 'Stanford researchers led by Smith projected 22 million deaths'],
    ['Brookings 23 [Brookings Institution, "Artificial Intelligence Threatens Democracy," 2023]', 'Artificial intelligence threatens democracy.'],
    ['Brookings 23 [Brookings Institution, "AI and Democracy," 2023]', 'AI threatens democracy, Brookings found in 2023'],
    [KAPLAN, "Russia's nuclear threats against Ukraine are a bluff, and Putin knows the West knows it."],
    [KAPLAN, "Putin's nuclear threats are a bluff. The West knows it."],
    [KAPLAN, 'Ukraine, Russia, and the nuclear threats Putin knows are a bluff'],
    [KAPLAN, 'For more, see slate.com/news/2024/03/putin-nuclear-bluff.html and the Pentagon review'],
  ];
  const ALL: Array<[string, string]> = [...CITES.flatMap((c) => MUST_KEEP.map((s): [string, string] => [c, s])), ...PAIRS];

  const card = (cite: string, lead: string[]) => {
    const u = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create()]);
    return schema.nodes['card']!.createChecked(null, [
      schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text('Tag')),
      schema.nodes['cite_paragraph']!.create(null, schema.text(cite)),
      ...lead.map((s) => schema.nodes['card_body']!.create(null, schema.text(s))),
      schema.nodes['card_body']!.create(null, [schema.text('A war '), u('would cause'), schema.text(' a winter.')]),
    ]);
  };

  it('keeps ordinary evidence openings and every probe sentence on the preview and Insert paths', () => {
    for (const [cite, s] of ALL) {
      const why = `${s} | ${cite}`;
      expect(citeLikeParagraph(s, cite), why).toBe(false);
      expect(previewHidesParagraph(s, cite), why).toBe(false);
      const p = `${s}\n\n==war== follows.`;
      expect(stripPreviewCite(p, cite, true), why).toBe(p);
      const one = card(cite, [s]);
      expect(stripLeakedCite(one), why).toBe(one);
      expect(stripLeakedCite(one, true), why).toBe(one);
      const ins = withLibraryHead(one, null);
      expect(ins.childCount, why).toBe(one.childCount);
      expect(ins.child(2).textContent, why).toBe(s);
      expect(markedPreview(one).startsWith(s.replace(/\s+/g, ' ').slice(0, 20)), why).toBe(true);
    }
    for (const cite of CITES) {
      const all = card(cite, MUST_KEEP);
      expect(stripLeakedCite(all)).toBe(all);
    }
  });

  it('Insert and the stored preview leave the leaked cite out; evidence and marks stay', () => {
    const node = card(ROCK, [`${BIO}, https://example.org/winter`, 'https://example.org/winter', 'Kim Lee. Professor at Example University.']);
    // The third lead paragraph is not a cite copy: it and all after it stay.
    const out = stripLeakedCite(node);
    expect(out.childCount).toBe(4);
    expect(out.child(2).textContent).toBe('Kim Lee. Professor at Example University.');
    expect(out.child(3).textContent).toBe('A war would cause a winter.');
    // Insert matches against the card's own cite even when the library cite replaces it.
    expect(withLibraryHead(node, { text: 'Alan Rock ’25.', markFrom: 0, markTo: 13 }).childCount).toBe(4);
    expect(markedPreview(card(ROCK, [`${BIO}, 2025`]))).toBe('A war <u>would cause</u> a winter.');
    // Insert keeps that one: it has no URL.
    expect(stripLeakedCite(card(ROCK, [`${BIO}, 2025`])).childCount).toBe(4);
  });
});

describe('near copies that contain one another', () => {
  it('a long cut and a short cut of one article group', () => {
    // 150 of 400 shingles shared: Jaccard ~0.375 (9/24), containment ~1.
    expect(nearCopyByMatches(9, 400, 150)).toBe(true);
    // Same Jaccard, similar sizes: half of each is different text.
    expect(nearCopyByMatches(9, 300, 280)).toBe(false);
    expect(nearCopyByMatches(5, 900, 100)).toBe(false);
    expect(nearCopyByMatches(SIG_K, 0, 0)).toBe(true);
  });
});

describe('ranking', () => {
  it('highlighted cards before unhighlighted ones in the same band', () => {
    const items = [
      { id: 'plain-great', tier: 0, quality: 95, highlighted: false },
      { id: 'cut-ok', tier: 6, quality: 60, highlighted: true },
      { id: 'cut-good', tier: 0, quality: 70, highlighted: true },
      { id: 'unscored', tier: 0, quality: -1 },
    ];
    expect(rankByBandAndQuality(items).map((x) => x.id)).toEqual(['cut-good', 'unscored', 'plain-great', 'cut-ok']);
  });
});

// ── through the core ────────────────────────────────────────────────────

const ul = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create()]);
const hl = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create(), schema.marks['highlight']!.create({ color: 'cyan' })]);

function card(tag: string, short: string, rest: string, bodies: PMNode[][]): PMNode {
  return schema.nodes['card']!.createChecked(null, [
    schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(tag)),
    schema.nodes['cite_paragraph']!.create(null, [schema.text(short, [schema.marks['cite_mark']!.create()]), schema.text(rest)]),
    ...bodies.map((b) => schema.nodes['card_body']!.create(null, b)),
  ]);
}

const docx = (cards: PMNode[]) => toDocx(schema.node('doc', null, cards));
const words = (seed: string, n: number) => Array.from({ length: n }, (_, i) => `${seed}${(i * 31) % 97}x${i % 13}`).join(' ');

let tmp: string;
let cores: CardLibraryCore[];
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cardclean-'));
  cores = [];
});
afterEach(async () => {
  for (const c of cores) await c.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
});

function makeCore(): CardLibraryCore {
  const core = createCardLibraryCore({
    dataDir: path.join(tmp, 'data'),
    extract: extractLibraryCards,
    cardJson: cardJsonAt,
    concurrency: 1,
    flushRows: 3,
    flushDelayMs: 10,
    retireDelayMs: 0,
    sleep: async () => {},
  });
  cores.push(core);
  return core;
}

function zip(name: string, files: Zippable): string {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, zipSync(files, { level: 1 }));
  return p;
}

let q = 1;

describe('card library core', () => {
  it('groups a short highlighted cut with a longer unhighlighted copy that has cite lines in its body; shows the highlighted one first', async () => {
    const article = words('ruff', 420).split(' ');
    // About half the long copy: too little for the Jaccard test alone.
    const short = article.slice(100, 320).join(' ');
    const long = article.join(' ');
    const z = zip('openev-2025.zip', {
      'Camp/A/aff.docx': await docx([card('Nuclear war causes extinction', 'Ruff 25', ', 2025', [[hl(short)]])]),
      'Camp/B/aff.docx': await docx([
        card('Nuclear war causes extinction', 'Ruff 25', ' [Tim A. Ruff, physician, professor at Example University; "Nuclear Famine," Example Bulletin, 2025, https://example.org/r]', [
          [schema.text('Tim A. Ruff. Physician. Professor at Example University. Example Bulletin, May 2025.')],
          [schema.text(long)],
        ]),
      ]),
      'Camp/C/aff.docx': await docx([
        card('Nuclear war causes extinction', 'Ruff 25', ' [Tim A. Ruff, physician, professor at Example University; "Nuclear Famine," Example Bulletin, 2025, https://example.org/r]', [
          [schema.text('Tim A. Ruff. Physician. Professor at Example University. Example Bulletin, May 2025.')],
          [schema.text(long)],
        ]),
      ]),
      // A different card: unhighlighted but with a full cite, same band.
      'Camp/D/aff.docx': await docx([
        card('Nuclear war causes extinction', 'Lee 24', ' [Kim Lee, professor of physics at Example University; "Winter," Example Review, 2024, https://example.org/l]', [[ul(words('lee', 200))]]),
      ]),
    });
    const core = makeCore();
    await core.addPaths([z]);
    await core.idle();
    const res = await core.query('s', { qid: q++, query: 'nuclear war causes extinction', limit: 50, all: true });
    const ruff = res.hits.filter((h) => h.citeFields?.y === 2025);
    expect(ruff).toHaveLength(1);
    expect(ruff[0]!.highlighted).toBe(true);
    expect(ruff[0]!.teams).toBe(3);
    expect(res.hits[0]!.id).toBe(ruff[0]!.id);
    expect(res.hits.map((h) => h.highlighted)).toEqual([true, false]);
  });
});
