/**
 * Card library result quality: tag cleanup, cite normalization (junk out,
 * no qualifications placeholder), the quality score, near-copy groups,
 * ranking, the "for my argument" stance order (a mocked model), and an
 * older library scored in place. All cards here are invented.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { zipSync, type Zippable } from 'fflate';
import type { Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { toDocx } from '../../src/export/index.js';
import { cleanTag, tagQuality } from '../../apps/desktop/src/card-library/tag-clean.js';
import { normalizeLibraryCite, parseLibraryCite, stripCiteJunk } from '../../apps/desktop/src/card-library/cite-normalize.js';
import { brokenSpacingRatio, fallbackQuality, mojibakeCount, qualityScore, type QualityInput } from '../../apps/desktop/src/card-library/quality.js';
import { authorYearKey, authorYearText, isNearCopy, minhashOf, shingleJaccard } from '../../apps/desktop/src/card-library/near-dup.js';
import { bandOf, rankByBandAndQuality, relaxedQueries } from '../../apps/desktop/src/card-library/rank.js';
import { orderByStance, stanceOf, tagOnClaim, type StanceScorer } from '../../apps/desktop/src/card-library/stance/stance.js';
import { scoreFromLogits, type NliScore } from '../../apps/desktop/src/card-library/stance/nli.js';
import { createCardLibraryCore, type CardLibraryCore } from '../../apps/desktop/src/card-library/core.js';
import { cardJsonAt, extractLibraryCards } from '../../apps/desktop/src/card-library/extract.js';
import { DEFAULT_CITE_FORMAT, QUAL_PLACEHOLDER } from '../../src/editor/cite-format.js';

const NOW = new Date('2026-12-09T12:00:00Z');

// ── tags ────────────────────────────────────────────────────────────────

describe('tag cleanup', () => {
  it.each([
    ['nuclear war causes extinction', 'Nuclear war causes extinction.'],
    ['Nuclear war causes extinction..', 'Nuclear war causes extinction.'],
    ['Does deterrence fail?', 'Does deterrence fail?'],
    ['It collapses !!', 'It collapses!'],
    ['  too    many   spaces ', 'Too many spaces.'],
    ['Warming -- not war -- is the risk', 'Warming---not war---is the risk.'],
    ['Warming---not war', 'Warming---not war.'],
    ['Warming — not war – is the risk', 'Warming---not war---is the risk.'],
    ['US-China war—extinction —', 'US-China war---extinction.'],
    ['Growth w/ tariffs fails b/c of retaliation', 'Growth with tariffs fails because of retaliation.'],
    ['Peace w/o deterrence collapses b4 2030', 'Peace without deterrence collapses before 2030.'],
    ['Trade &amp; growth go together', 'Trade and growth go together.'],
    ['1AC — Warming causes extinction', 'Warming causes extinction.'],
    ['Contention 1: Trade wars escalate', 'Trade wars escalate.'],
    ['AT: Deterrence solves', 'Deterrence solves.'],
    ['A2: Nuclear winter is a myth', 'Nuclear winter is a myth.'],
    ['[Tag] Space war is likely', 'Space war is likely.'],
    ['so i think the risk is low', 'So I think the risk is low.'],
    ['"Escalation is likely"', 'Escalation is likely.'],
    ['“Escalation is likely”', 'Escalation is likely.'],
  ])('%s', (raw, want) => {
    expect(cleanTag(raw)).toBe(want);
  });

  it('never changes the words themselves', () => {
    const raw = 'Ukraine aid deters China — even w/ cuts';
    expect(cleanTag(raw).replace(/\./g, '').replace(/---/g, ' ').split(/\s+/)).toEqual(raw.replace('w/', 'with').replace('—', '').split(/\s+/).filter(Boolean));
    expect(cleanTag('')).toBe('');
    // A tag that is only a marker is kept, not emptied.
    expect(cleanTag('AT:')).not.toBe('');
  });

  it('scores tag form', () => {
    expect(tagQuality('Nuclear war causes extinction')).toBe(1);
    expect(tagQuality('Extinction')).toBeLessThan(1);
    expect(tagQuality('NUCLEAR WAR CAUSES EXTINCTION NOW')).toBeLessThan(1);
    expect(tagQuality('')).toBe(0);
  });
});

// ── cites ───────────────────────────────────────────────────────────────

describe('cite normalization', () => {
  it('strips debater junk, accessed dates, cutter notes and repeated URLs', () => {
    const raw =
      'Smith 24 [Jane Smith, professor of economics at Example University] "Tariffs and Trade," Example Review, 3-4-2024, https://example.org/t, accessed 12-1-2026 // zayd 🥬 https://example.org/t [ ]';
    const out = stripCiteJunk(raw);
    expect(out).toContain('Jane Smith');
    expect(out).toContain('https://example.org/t');
    expect(out.match(/example\.org\/t/g)).toHaveLength(1);
    expect(out).not.toMatch(/accessed/i);
    expect(out).not.toContain('🥬');
    expect(out).not.toContain('zayd');
    expect(out).not.toContain('//  ');
    expect(out).not.toContain('[ ]');
  });

  it('reads authors, quals, date, title, publication and URL into fields', () => {
    const f = parseLibraryCite('Smith 24 [Jane Smith, professor of economics at Example University; "Tariffs and Trade," Example Review, March 4, 2024, https://example.org/t] //EtDu', NOW)!;
    expect(f).toBeTruthy();
    expect(f.a[0]!.n).toBe('Jane Smith');
    expect(f.a[0]!.q).toMatch(/professor of economics/);
    expect(f.y).toBe(2024);
    expect(f.t).toMatch(/Tariffs and Trade/);
    expect(f.u).toBe('https://example.org/t');
    const c = normalizeLibraryCite('irrelevant', f, 'Smith 24', NOW, DEFAULT_CITE_FORMAT);
    // Short cite first, with the Cite mark over it.
    expect(c.text.slice(c.markFrom, c.markTo)).toContain('Smith');
    expect(c.text.slice(c.markFrom, c.markTo)).toContain('24');
    expect(c.text).toContain('professor of economics');
    expect(c.text).toContain('https://example.org/t');
    expect(c.text).not.toContain('EtDu');
  });

  it('writes every dash in the cite as ---, keeping the Cite mark on the name', () => {
    const f = parseLibraryCite('Smith 24 [Jane Smith, professor — and former dean – at Example University; "Trade -- a History," Example Review, March 4, 2024]', NOW)!;
    const c = normalizeLibraryCite('irrelevant', f, 'Smith 24', NOW, DEFAULT_CITE_FORMAT);
    expect(c.text).not.toMatch(/[—–]|(?<!-)--(?!-)/);
    expect(c.text).toContain('professor---and former dean---at');
    expect(c.text.slice(c.markFrom, c.markTo)).toContain('Smith');
    const raw = normalizeLibraryCite('Smith 24 — unreadable cite text', null, 'Smith 24', NOW, DEFAULT_CITE_FORMAT);
    expect(raw.text).toContain('Smith 24---unreadable cite text');
    expect(raw.text.slice(raw.markFrom, raw.markTo)).toBe('Smith 24');
  });

  it('keeps several authors', () => {
    const f = parseLibraryCite('Robock & Xia 25 [Alan Robock, Distinguished Professor of climate science, and Lili Xia, research professor; May 8, 2025. "Nuclear Winter Again," Example Bulletin]', NOW)!;
    expect(f.a.map((a) => a.n)).toEqual(['Alan Robock', 'Lili Xia']);
    expect(f.a[0]!.q).toBe('Distinguished Professor of climate science');
    expect(f.a[1]!.q).toBe('research professor');
    const c = normalizeLibraryCite('', f, 'Robock & Xia 25', NOW, DEFAULT_CITE_FORMAT);
    expect(c.text).toContain('Robock');
    expect(c.text).toContain('Xia');
  });

  it('joins a lone first name to the short-cite surname; author pieces are not a publication', () => {
    const a = parseLibraryCite('Doe ’21 [Matthew; 2021. Vice president of the Example Council. “Will Tech Cause War?” Example Journal]', NOW)!;
    expect(a.a[0]!.n).toBe('Matthew Doe');
    expect(a.a[0]!.q).toBe('Vice president of the Example Council');
    const b = parseLibraryCite('Roe & Poe ’18 [Ann Roe, research director at Example Group; and Bo Poe, board member at Example Group. 2018 “What Lies Beneath.”]', NOW)!;
    expect(b.a.map((x) => x.n)).toEqual(['Ann Roe', 'Bo Poe']);
    expect(b.p ?? '').not.toContain('Poe');
    const c = normalizeLibraryCite('', b, 'Roe & Poe ’18', NOW, DEFAULT_CITE_FORMAT);
    expect(c.text).not.toMatch(/\band Bo Poe\b.*\band Bo Poe\b/);
  });

  it('never writes the qualifications placeholder, even when the user style asks for it', () => {
    const f = parseLibraryCite('Doe 23, "A Title," Example Post, 2023', NOW);
    const withPlaceholder = { ...DEFAULT_CITE_FORMAT, elements: DEFAULT_CITE_FORMAT.elements.map((e) => ({ ...e })), missingQual: 'placeholder' as const };
    const c = normalizeLibraryCite('Doe 23, "A Title," Example Post, 2023', f, 'Doe 23', NOW, withPlaceholder);
    expect(c.text).not.toContain(QUAL_PLACEHOLDER);
    expect(c.text).toContain('Doe');
    // The global default now leaves it out too.
    expect(DEFAULT_CITE_FORMAT.missingQual).toBe('omit');
  });

  it('falls back to the cleaned original when the cite cannot be read', () => {
    const c = normalizeLibraryCite('no names here at all 🥬', null, '', NOW);
    expect(c.text).toBe('no names here at all');
    expect(c.markTo).toBe(0);
  });
});

// ── quality ─────────────────────────────────────────────────────────────

const GOOD_BODY = Array.from({ length: 160 }, (_, i) => ['nuclear', 'war', 'would', 'end', 'the', 'harvest', 'across', 'every', 'continent'][i % 9]).join(' ');

function qi(over: Partial<QualityInput> = {}): QualityInput {
  const f = parseLibraryCite('Smith 24 [Jane Smith, professor of physics at Example University; "Nuclear Winter," Example Review, 2024, https://example.org/w]', NOW);
  return { tag: 'Nuclear war causes extinction', cite: 'Smith 24', fields: f, body: GOOD_BODY, underlined: 500, highlighted: 200, nowYear: 2026, ...over };
}

describe('quality score', () => {
  it('rewards a full cite, quals and a real cut', () => {
    const good = qualityScore(qi());
    expect(good).toBeGreaterThanOrEqual(75);
    expect(good).toBeLessThanOrEqual(100);
    expect(qualityScore(qi({ fields: null, cite: '' }))).toBeLessThan(good - 25);
    expect(qualityScore(qi({ underlined: 0, highlighted: 0 }))).toBeLessThan(good - 15);
    expect(qualityScore(qi({ body: 'too short' }))).toBeLessThan(good);
  });

  it('marks down broken spacing and mojibake', () => {
    const broken = GOOD_BODY.replace(/nuclear/g, 'nu cle ar').replace(/harvest/g, 'har v est');
    expect(brokenSpacingRatio(broken)).toBeGreaterThan(brokenSpacingRatio(GOOD_BODY));
    expect(qualityScore(qi({ body: broken }))).toBeLessThan(qualityScore(qi()));
    expect(mojibakeCount('itâ€™s a test Ã©')).toBeGreaterThan(0);
    expect(qualityScore(qi({ body: `${GOOD_BODY} â€™ â€œ â€ Ã©` }))).toBeLessThan(qualityScore(qi()));
  });

  it('scores a card it can no longer read from its record alone, capped', () => {
    expect(fallbackQuality({ hasCite: true, fullCite: true, marked: 400, words: 200 })).toBeLessThanOrEqual(60);
    expect(fallbackQuality({ hasCite: false, fullCite: false, marked: 0, words: 20 })).toBeLessThan(40);
  });
});

// ── near copies ─────────────────────────────────────────────────────────

const ARTICLE = Array.from({ length: 220 }, (_, i) => `w${(i * 7919) % 1000}`).join(' ');

describe('near-copy groups', () => {
  it('two cuts of one article match; different articles do not', () => {
    const words = ARTICLE.split(' ');
    const cutA = words.slice(0, 200).join(' ');
    const cutB = words.slice(10, 215).join(' ');
    expect(shingleJaccard(cutA, cutB)).toBeGreaterThan(0.8);
    expect(isNearCopy(minhashOf(cutA), minhashOf(cutB))).toBe(true);
    const other = Array.from({ length: 200 }, (_, i) => `z${(i * 104729) % 997}`).join(' ');
    expect(isNearCopy(minhashOf(cutA), minhashOf(other))).toBe(false);
  });

  it('keys on author and year', () => {
    const f = parseLibraryCite('Starr 14 [Steven Starr, director at Example University; "Nuclear War," Example Bulletin, 2014]', NOW);
    expect(authorYearText(f, 'Starr 14', 2026)).toBe('starr|2014');
    expect(authorYearKey('starr|2014')).toBe(authorYearKey('starr|2014'));
    expect(authorYearKey('starr|2014')).not.toBe(authorYearKey('starr|2017'));
  });
});

// ── ranking ─────────────────────────────────────────────────────────────

describe('ranking', () => {
  it('tag match first, then quality', () => {
    const items = [
      { id: 'cite-only-great', tier: 6, quality: 99 },
      { id: 'tag-ok', tier: 1, quality: 40 },
      { id: 'tag-great', tier: 2, quality: 90 },
      { id: 'stemmed', tier: 4, quality: 95 },
      { id: 'unscored', tier: 0, quality: -1 },
    ];
    expect(rankByBandAndQuality(items).map((x) => x.id)).toEqual(['tag-great', 'unscored', 'tag-ok', 'stemmed', 'cite-only-great']);
    expect(bandOf(0)).toBeLessThan(bandOf(4));
    expect(bandOf(4)).toBeLessThan(bandOf(6));
  });

  it('relaxes a long query when it finds little', () => {
    const v = relaxedQueries('nuclear war causes extinction');
    expect(v.length).toBeGreaterThan(1);
    expect(v.some((x) => x.minTier >= 7)).toBe(true);
    expect(relaxedQueries('war').every((x) => x.query.split(' ').length === 1)).toBe(true);
  });
});

// ── stance (mocked model) ───────────────────────────────────────────────

const S = (entail: number, contradict: number): NliScore => ({ entail, contradict, neutral: Math.max(0, 1 - entail - contradict) });

describe('stance order', () => {
  it('for first, neutral kept, against hidden unless asked', () => {
    const items = ['neutral', 'against', 'for-weak', 'for-strong'];
    const scores = [S(0.2, 0.1), S(0.05, 0.9), S(0.6, 0.1), S(0.95, 0.01)];
    expect(orderByStance(items, scores, false).map((x) => x.item)).toEqual(['for-strong', 'for-weak', 'neutral']);
    const all = orderByStance(items, scores, true);
    expect(all.map((x) => x.item)).toEqual(['for-strong', 'for-weak', 'neutral', 'against']);
    expect(all[3]!.stance).toBe('against');
    expect(stanceOf(scoreFromLogits([0, 5, 0]))).toBe('for');
    expect(stanceOf(scoreFromLogits([5, 0, 0]))).toBe('against');
    expect(stanceOf(scoreFromLogits([0, 0, 5]))).toBe('neutral');
  });

  it('a contradiction from a tag about something else is not "against"', () => {
    const claim = 'nuclear war causes extinction';
    expect(tagOnClaim('Nuclear war will not cause extinction.', claim)).toBe(true);
    expect(tagOnClaim('Arctic war causes extinction.', claim)).toBe(false);
    expect(tagOnClaim('Pandemics cause extinction.', claim)).toBe(false);
    const items = ['other-cause', 'denial'];
    const scores = [S(0.0, 0.99), S(0.0, 0.95)];
    const order = orderByStance(items, scores, false, [false, true]);
    expect(order.map((x) => [x.item, x.stance])).toEqual([['other-cause', 'neutral']]);
  });
});

// ── through the core ────────────────────────────────────────────────────

const u = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create()]);
const hl = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create(), schema.marks['highlight']!.create({ color: 'cyan' })]);

function card(tag: string, short: string, rest: string, body: PMNode[]): PMNode {
  return schema.nodes['card']!.createChecked(null, [
    schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(tag)),
    schema.nodes['cite_paragraph']!.create(null, [schema.text(short, [schema.marks['cite_mark']!.create()]), schema.text(rest)]),
    schema.nodes['card_body']!.create(null, body),
  ]);
}

const docx = (cards: PMNode[]) => toDocx(schema.node('doc', null, cards));
const words = (seed: string, n: number) => Array.from({ length: n }, (_, i) => `${seed}${(i * 31) % 97}x${i % 13}`).join(' ');

let tmp: string;
let cores: CardLibraryCore[];
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cardq-'));
  cores = [];
});
afterEach(async () => {
  for (const c of cores) await c.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
});

function makeCore(extra: Partial<Parameters<typeof createCardLibraryCore>[0]> = {}, dataDir = path.join(tmp, 'data')): CardLibraryCore {
  const core = createCardLibraryCore({ dataDir, extract: extractLibraryCards, cardJson: cardJsonAt, concurrency: 1, flushRows: 3, flushDelayMs: 10, retireDelayMs: 0, sleep: async () => {}, ...extra });
  cores.push(core);
  return core;
}

function zip(name: string, files: Zippable): string {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, zipSync(files, { level: 1 }));
  return p;
}

const STARR = ' [Steven Starr, director of the clinical laboratory science program at Example University; "Nuclear War Is Existential," Example Bulletin, 2014, https://example.org/starr]';
const STARR17 = ' [Steven Starr, director at Example University; "Another Article," Example Journal, 2017, https://example.org/starr17]';

let q = 1;

describe('card library core: groups, quality and stance', () => {
  it('groups two cuts of one Starr article (teams summed), keeps another Starr article apart', async () => {
    const article = words('starr', 240).split(' ');
    const cutA = article.slice(0, 200).join(' ');
    const cutB = article.slice(8, 220).join(' ');
    const z = zip('openev-2025.zip', {
      'Camp/A/aff.docx': await docx([card('Nuclear war is existential', 'Starr 14', STARR, [hl(cutA)])]),
      'Camp/B/aff.docx': await docx([card('nuclear war is existential', 'Starr 14', STARR, [u(cutB)])]),
      'Camp/C/aff.docx': await docx([card('Nuclear war is existential', 'Starr 17', STARR17, [hl(words('other', 200))])]),
    });
    const core = makeCore();
    await core.addPaths([z]);
    await core.idle();
    expect(core.status().unique).toBe(3);
    expect(core.status().groups).toBe(2);
    const res = await core.query('s', { qid: q++, query: 'nuclear war existential', limit: 50, all: true });
    expect(res.total).toBe(2);
    const g14 = res.hits.find((h) => h.citeFields?.y === 2014)!;
    expect(g14.teams).toBe(2);
    // The highlighted cut is the better one.
    expect(g14.highlighted).toBe(true);
    expect(g14.tag).toBe('Nuclear war is existential.');
    expect(g14.cite).not.toContain(QUAL_PLACEHOLDER);
    expect(res.hits.find((h) => h.citeFields?.y === 2017)!.teams).toBe(1);
  });

  it('strict mode hides low-quality cards, Show all keeps them; ranks by quality within a band', async () => {
    const z = zip('openev-2025.zip', {
      'Camp/A/aff.docx': await docx([
        card('Tariffs hurt growth', 'Lee 25', ' [Kim Lee, professor of economics at Example University; "Tariffs," Example Review, 2025, https://example.org/a]', [hl(words('good', 180))]),
        // A cite with a name but nothing else, a short unmarked body.
        card('Tariffs hurt growth badly', 'Bo 25', ', Bo', [schema.text(words('bad', 25))]),
      ]),
    });
    const core = makeCore();
    await core.addPaths([z]);
    await core.idle();
    const all = await core.query('s', { qid: q++, query: 'tariffs', limit: 50, all: true });
    expect(all.total).toBe(2);
    expect(all.hits[0]!.quality).toBeGreaterThan(all.hits[1]!.quality);
    expect(all.hits[1]!.highlighted).toBe(false);
    const strict = await core.query('s', { qid: q++, query: 'tariffs', limit: 50, all: false });
    expect(strict.total).toBe(1);
    expect(strict.hits[0]!.tagRaw).toBe('Tariffs hurt growth');
  });

  it('stance: entailing tags first, contradicting ones hidden unless asked; no model means "missing"', async () => {
    const z = zip('openev-2025.zip', {
      'Camp/A/aff.docx': await docx([
        card('Nuclear war leads to extinction', 'Ann 25', ' [Ann Example, professor at Example University; "One," Example Review, 2025]', [hl(words('one', 150))]),
        card('Nuclear war will not cause extinction', 'Ben 25', ' [Ben Example, professor at Example University; "Two," Example Review, 2025]', [hl(words('two', 150))]),
        card('Nuclear war risk in Asia', 'Cal 25', ' [Cal Example, professor at Example University; "Three," Example Review, 2025]', [hl(words('three', 150))]),
      ]),
    });
    let installed = false;
    const seen: Array<{ premise: string; hypothesis: string }> = [];
    const stance: StanceScorer = {
      status: async () => ({ installed, downloading: false, got: 0, total: 0, bytes: 96_000_000 }),
      download: async () => {
        installed = true;
      },
      score: async (pairs) => {
        if (!installed) return null;
        seen.push(...pairs);
        return pairs.map((p) => (/will not/.test(p.premise) ? S(0.02, 0.95) : /leads to/.test(p.premise) ? S(0.9, 0.02) : S(0.1, 0.1)));
      },
      close: async () => {},
    };
    const core = makeCore({ stance });
    await core.addPaths([z]);
    await core.idle();
    const r = await core.query('s', { qid: q, query: 'nuclear war', limit: 50, all: true });
    expect(r.total).toBe(3);
    expect((await core.stance('s', { qid: q, limit: 50 })).state).toBe('missing');
    await core.stanceDownload();
    await new Promise((res) => setTimeout(res, 5));
    const s = await core.stance('s', { qid: q, limit: 50 });
    expect(s.state).toBe('ok');
    expect(s.scored).toBe(3);
    expect(s.hidden).toBe(1);
    expect(s.total).toBe(2);
    expect(s.hits.map((h) => h.tagRaw)).toEqual(['Nuclear war leads to extinction', 'Nuclear war risk in Asia']);
    expect(s.hits[0]!.stance).toBe('for');
    // Premise = the cleaned tag, hypothesis = the query.
    expect(seen[0]!.hypothesis).toBe('nuclear war');
    expect(seen.some((p) => p.premise === 'Nuclear war leads to extinction.')).toBe(true);
    const withAgainst = await core.stance('s', { qid: q, limit: 50, against: true });
    expect(withAgainst.total).toBe(3);
    expect(withAgainst.hits.map((h) => h.stance)).toEqual(['for', 'neutral', 'against']);
    // Scored once per result.
    expect(seen).toHaveLength(3);
    // The next page continues after the reordered head.
    const page = await core.page('s', { qid: q, offset: 0, limit: 50 });
    expect(page.hits[0]!.tagRaw).toBe('Nuclear war leads to extinction');
    q++;

    // Two calls overlapping (the toggle clicked while the model runs): the
    // totals stay right whichever finishes last.
    await core.query('s', { qid: q, query: 'nuclear war', limit: 50, all: true });
    const [x, y] = await Promise.all([core.stance('s', { qid: q, limit: 50 }), core.stance('s', { qid: q, limit: 50, against: true })]);
    expect([x.total, y.total].sort()).toEqual([2, 3]);
    expect((await core.stance('s', { qid: q, limit: 50 })).total).toBe(2);
    expect((await core.stance('s', { qid: q, limit: 50, against: true })).total).toBe(3);
    expect((await core.stance('s', { qid: q, limit: 50 })).total).toBe(2);
    q++;
  });
});

describe('an older library', () => {
  it('is scored in place from the zips on disk: no re-download, new fields on every hit', async () => {
    const LEGACY = path.resolve(__dirname, '../fixtures/card-library-legacy/userData');
    const dataDir = path.join(tmp, 'legacy');
    fs.cpSync(LEGACY, dataDir, { recursive: true });
    expect(fs.existsSync(path.join(dataDir, 'card-library', 'sigs.bin'))).toBe(false);
    const fetched: string[] = [];
    const core = makeCore(
      {
        fetch: async (url) => {
          fetched.push(url);
          throw new Error('offline');
        },
      },
      dataDir,
    );
    await core.idle();
    expect(fetched).toEqual([]);
    const st = core.status();
    expect(st.upgrading).toBe(0);
    expect(st.unique).toBe(3);
    expect(typeof st.groups).toBe('number');
    const res = await core.query('s', { qid: q++, query: 'deterrence', limit: 10, all: true });
    const hit = res.hits[0]!;
    expect(hit.quality).toBeGreaterThanOrEqual(0);
    expect(hit.tag).toBeTruthy();
    expect(hit.tagRaw).toBeTruthy();
    expect(typeof hit.highlighted).toBe('boolean');
    expect(hit.cite).not.toContain(QUAL_PLACEHOLDER);
    // A second start reads the scores back; nothing is scored again.
    await core.close();
    const again = makeCore({}, dataDir);
    await again.ready;
    expect(again.status().upgrading).toBe(0);
    const h2 = (await again.query('s', { qid: q++, query: 'deterrence', limit: 10, all: true })).hits[0]!;
    expect(h2.quality).toBe(hit.quality);
  });
});
