/**
 * The Verba card library search (apps/desktop/src/verba-library-core.ts),
 * against tiny fixture databases built here with node:sqlite: the same
 * `cards` table and FTS5 external-content `cards_fts` Verba uses, filled
 * with invented cards. The real library is never opened here (see
 * verba-library-live.test.ts, opt-in).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import {
  MAX_BODY_WORDS,
  MAX_TAG_WORDS,
  VerbaHost,
  VerbaLibrary,
  bestVariant,
  buildFtsQuery,
  checkLibrary,
  defaultVerbaPath,
  divisionYear,
  isFullCite,
  passesQuality,
} from '../../apps/desktop/src/verba-library-core.js';

// A prefix-only builtin Vite cannot resolve as an import.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

interface Row {
  id: string;
  tag: string;
  cite?: string;
  shortCite?: string;
  md: string;
  school?: string | null;
  division?: string;
  group?: string | null;
  fp?: string;
  hw?: number;
}

const FULL = (who: string, year: number): string =>
  `${who} ’${String(year).slice(2)} [${who} Example, Professor of Invented Studies at Nowhere University, “A Made-Up Article Title,” Imaginary Journal, ${year}]`;

let dir = '';
const opened: VerbaLibrary[] = [];

function makeDb(name: string, rows: Row[]): string {
  const file = path.join(dir, name);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE cards (
      id TEXT PRIMARY KEY, zipPath TEXT NOT NULL DEFAULT '', sourceEntry TEXT NOT NULL DEFAULT '', sourceFileName TEXT NOT NULL DEFAULT '',
      division TEXT, school TEXT, squad TEXT, tag TEXT, cite TEXT, shortCite TEXT, body_markdown TEXT, body_plain TEXT,
      contentFingerprint TEXT NOT NULL, foundAt TEXT, isCanonical INTEGER NOT NULL DEFAULT 0, canonicalGroupKey TEXT,
      variantCount INTEGER NOT NULL DEFAULT 1, hasHighlight INTEGER NOT NULL DEFAULT 0, highlightWordCount INTEGER NOT NULL DEFAULT 0,
      typeLabel TEXT, topicLabel TEXT
    );
    CREATE INDEX idx_cards_canonicalGroupKey ON cards(canonicalGroupKey);
    CREATE INDEX idx_cards_fingerprint ON cards(contentFingerprint);
    CREATE VIRTUAL TABLE cards_fts USING fts5(tag, shortCite, cite, body_plain, content='cards', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
  `);
  const ins = db.prepare(
    `INSERT INTO cards (id, tag, cite, shortCite, body_markdown, body_plain, school, division, contentFingerprint, canonicalGroupKey, hasHighlight, highlightWordCount)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    const plain = r.md.replace(/==|\*\*|<\/?u>/g, '');
    ins.run(
      r.id,
      r.tag,
      r.cite ?? r.shortCite ?? '',
      r.shortCite ?? '',
      r.md,
      plain,
      r.school === undefined ? 'Invented High' : r.school,
      r.division ?? 'samplepolicy24',
      r.fp ?? r.id,
      r.group === undefined ? null : r.group,
      r.md.includes('==') ? 1 : 0,
      r.hw ?? (r.md.match(/==([^=]*)==/g) ?? []).join(' ').split(/\s+/).filter(Boolean).length,
    );
  }
  db.exec("INSERT INTO cards_fts(cards_fts) VALUES('rebuild')");
  db.close();
  return file;
}

const open = (file: string): VerbaLibrary => {
  const lib = new VerbaLibrary(file);
  opened.push(lib);
  return lib;
};

/** Filler so fixture bodies pass the 40-word minimum a real card has. */
const FILLER = ' The invented study measured outcomes across many sample regions over several sample years and found a steady pattern that held under every check the invented authors ran, including the robustness tests described in the appendix.';
const cut = (s: string): string => `A body about ${s} with ==<u>highlighted words</u>== and <u>underlined words</u>.${FILLER}`;

let lib = '';

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-verba-'));
  lib = makeDb('library.db', [
    // Three copies of one card from three schools; the best has a full cite.
    { id: 'g1-a', tag: 'Zorbium tax cuts emissions', shortCite: "Vale '24", md: cut('zorbium tax'), school: 'Alpha School', division: 'samplepolicy23', group: 'vale24::x', hw: 9 },
    { id: 'g1-b', tag: 'Zorbium tax cuts emissions', shortCite: "Vale '24", cite: FULL('Vale', 2024), md: cut('zorbium tax'), school: 'Beta School', division: 'samplepolicy24', group: 'vale24::x', hw: 2 },
    { id: 'g1-c', tag: 'Zorbium tax cuts emissions', shortCite: "Vale '24", md: cut('zorbium tax'), school: 'Gamma School', division: 'samplepolicy25', group: 'vale24::x', hw: 4 },
    // Body mentions the words only; tag elsewhere. Short cite only.
    { id: 'body', tag: 'Growth stays strong', shortCite: "Quill '21", md: cut('a zorbium tax in passing'), school: 'Delta School' },
    // Uncut (no underline, no highlight): hidden by default.
    { id: 'uncut', tag: 'Zorbium tax raw article', shortCite: "Raw '20", cite: FULL('Raw', 2020), md: 'Plain zorbium tax text with nothing marked.' },
    // Oversized body and oversized tag: hidden by default.
    { id: 'long', tag: 'Zorbium tax long', shortCite: "Long '19", md: `==<u>zorbium tax</u>== ${'word '.repeat(MAX_BODY_WORDS + 10)}` },
    { id: 'longtag', tag: `Zorbium tax ${'very '.repeat(MAX_TAG_WORDS)}`, shortCite: "Tagg '18", md: cut('zorbium tax') },
    // Duplicates by fingerprint only (no group key).
    { id: 'fp-1', tag: 'Quexal levy fails', shortCite: "Orr '22", md: cut('quexal levy'), school: 'Epsilon', fp: 'same-fp', group: null },
    { id: 'fp-2', tag: 'Quexal levy fails', shortCite: "Orr '22", md: cut('quexal levy'), school: 'Zeta', fp: 'same-fp', group: null },
    // A group whose best-ranked copy is uncut: strict mode shows the cut copy, never the uncut one.
    { id: 'g2-raw', tag: 'Plinkett tariff plinkett tariff plinkett', shortCite: "Ash '21", md: 'plinkett tariff plinkett tariff, nothing marked', group: 'ash21::y' },
    { id: 'g2-cut', tag: 'Plinkett tariff', shortCite: "Ash '21", md: cut('plinkett tariff'), group: 'ash21::y', school: 'Theta' },
    // Hostile text, to show it comes back as data.
    { id: 'hostile', tag: 'Hostile <script>alert(1)</script> blorptax', shortCite: "Evil '23", md: `<img src=x onerror=alert(1)> ==<u>blorptax</u>== <u onclick="x()">clicky</u>${FILLER}` },
  ]);
});

afterAll(() => {
  for (const l of opened) l.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('query building', () => {
  it('quotes every word and drops FTS syntax', () => {
    expect(buildFtsQuery('carbon tax')).toBe('"carbon" "tax"');
    expect(buildFtsQuery('tag:"x" OR')).toBe('"tag" "x" "OR"');
    expect(buildFtsQuery('NEAR(a b, 2)')).toBe('"NEAR" "a" "b" "2"');
    expect(buildFtsQuery('^start* -minus +plus {col} (a) "b"')).toBe('"start" "minus" "plus" "col" "a" "b"');
    expect(buildFtsQuery('  \' " : * ( )  ')).toBeNull();
    expect(buildFtsQuery('nuclear deter', true)).toBe('"nuclear" "deter"*');
    expect(buildFtsQuery('nuclear de', true)).toBe('"nuclear" "de"');
    expect(buildFtsQuery(Array.from({ length: 40 }, (_, i) => `w${i}`).join(' '))!.split(' ')).toHaveLength(16);
  });

  it('hostile queries run as plain words and never throw or reach other columns', () => {
    const l = open(lib);
    for (const q of ['tag:"zorbium" OR', 'NEAR(zorbium tax', 'zorbium" OR "1"="1', "'); DROP TABLE cards; --", 'cite:Vale', '* OR *', '{tag cite}: x']) {
      expect(() => l.search(q)).not.toThrow();
    }
    // `tag:"zorbium" OR` means the words tag, zorbium, or: no card has "tag" and "or" both.
    expect(l.search('tag:"zorbium" OR')).toEqual([]);
    // The table is still there.
    expect(l.search('zorbium').length).toBeGreaterThan(0);
  });
});

describe('search', () => {
  it('ranks tag matches first and folds duplicates, best copy shown, with other schools counted', () => {
    const cards = open(lib).search('zorbium tax');
    const ids = cards.map((c) => c.id);
    expect(ids[0]).toBe('g1-b'); // full cite wins the group, and full cites rank first
    expect(ids.filter((id) => id.startsWith('g1-'))).toEqual(['g1-b']);
    const g = cards[0]!;
    expect(g.fullCite).toBe(true);
    expect(g.variants).toBe(3);
    expect(g.otherSchools).toBe(2);
    expect(g.bodyMarkdown).toContain('==<u>highlighted words</u>==');
    expect(g.preview).toContain('A body about zorbium tax');
    // The tag match ranks above the body-only match.
    expect(ids.indexOf('g1-b')).toBeLessThan(ids.indexOf('body'));
  });

  it('strict by default: hides uncut, oversized-body and oversized-tag cards; Show all brings them back', () => {
    const l = open(lib);
    const strict = l.search('zorbium tax').map((c) => c.id);
    expect(strict).not.toContain('uncut');
    expect(strict).not.toContain('long');
    expect(strict).not.toContain('longtag');
    const all = l.search('zorbium tax', { strict: false }).map((c) => c.id);
    expect(all).toEqual(expect.arrayContaining(['uncut', 'long', 'longtag']));
    // Folding still happens with the filters off.
    expect(all.filter((id) => id.startsWith('g1-'))).toHaveLength(1);
  });

  it('full cites rank above short-cite-only cards and short ones are flagged', () => {
    const cards = open(lib).search('zorbium tax', { strict: false });
    const firstShort = cards.findIndex((c) => !c.fullCite);
    const lastFull = cards.map((c) => c.fullCite).lastIndexOf(true);
    expect(lastFull).toBeLessThan(firstShort);
    expect(cards.find((c) => c.id === 'body')!.fullCite).toBe(false);
  });

  it('strict: a group let in by a later cut copy never shows its uncut top hit', () => {
    const l = open(lib);
    expect(l.search('plinkett tariff').map((c) => c.id)).toEqual(['g2-cut']);
    expect(l.search('plinkett tariff', { strict: false }).map((c) => c.id)).toHaveLength(1);
  });

  it('folds by content fingerprint when there is no group key', () => {
    const cards = open(lib).search('quexal levy');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.variants).toBe(2);
    expect(cards[0]!.otherSchools).toBe(1);
  });

  it('returns hostile text as plain data (the renderer sets it as text)', () => {
    const [c] = open(lib).search('blorptax');
    expect(c!.tag).toBe('Hostile <script>alert(1)</script> blorptax');
    expect(c!.bodyMarkdown).toContain('<img src=x onerror=alert(1)>');
  });

  it('search as you type: the last word matches longer words', () => {
    const l = open(lib);
    expect(l.search('zorbi', { prefix: true }).length).toBeGreaterThan(0);
    expect(l.search('zorbi')).toEqual([]);
  });
});

describe('variant choice and quality', () => {
  it('full cite, then most highlighted words, then newest division', () => {
    const full = FULL('Vale', 2024);
    const pick = (rows: Array<{ id: string; cite: string; highlightWords: number; division: string }>): string => bestVariant(rows)!.id;
    expect(pick([
      { id: 'short-many', cite: "Vale '24", highlightWords: 90, division: 'hspolicy25' },
      { id: 'full-few', cite: full, highlightWords: 1, division: 'hspolicy20' },
    ])).toBe('full-few');
    expect(pick([
      { id: 'few', cite: full, highlightWords: 3, division: 'hspolicy25' },
      { id: 'many', cite: full, highlightWords: 30, division: 'hspolicy20' },
    ])).toBe('many');
    expect(pick([
      { id: 'old', cite: full, highlightWords: 5, division: 'hsld21' },
      { id: 'new', cite: full, highlightWords: 5, division: 'hsld24' },
      { id: 'file', cite: full, highlightWords: 5, division: 'Aff - Camp 2019.docx' },
    ])).toBe('new');
  });

  it('a full cite is 60+ characters with a four-digit year', () => {
    expect(isFullCite(FULL('Vale', 2024))).toBe(true);
    expect(isFullCite("Vicens '24")).toBe(false);
    expect(isFullCite(`Vicens '24 [${'a long description without any year at all '.repeat(2)}]`)).toBe(false);
    expect(divisionYear('hspolicy25')).toBe(2025);
    expect(divisionYear('2023')).toBe(2023);
    expect(divisionYear('Green Aff - Michigan 2016.docx')).toBe(2016);
    expect(divisionYear('')).toBe(0);
  });

  it('quality: cut, body 40 to 1,500 words, tag at most 40 words, cite names someone', () => {
    const ok = { hasHighlight: false, hasUnderline: true, bodyWords: 200, tag: 'short tag', cite: "Quill '23" };
    expect(passesQuality(ok)).toBe(true);
    expect(passesQuality({ ...ok, hasUnderline: false })).toBe(false);
    expect(passesQuality({ ...ok, hasUnderline: false, hasHighlight: true })).toBe(true);
    expect(passesQuality({ ...ok, bodyWords: MAX_BODY_WORDS + 1 })).toBe(false);
    expect(passesQuality({ ...ok, tag: 'w '.repeat(MAX_TAG_WORDS + 1) })).toBe(false);
    // A heading line stored as the body ("Growth Adv. 1AC – Growth Advantage").
    expect(passesQuality({ ...ok, bodyWords: 6 })).toBe(false);
    // A byline misread as the author.
    expect(passesQuality({ ...ok, cite: "By '50" })).toBe(false);
    expect(passesQuality({ ...ok, cite: "The '22" })).toBe(false);
    expect(passesQuality({ ...ok, cite: "" })).toBe(false);
    expect(passesQuality({ ...ok, cite: "O'Neil '21" })).toBe(true);
    expect(passesQuality({ ...ok, cite: "Byrne '19" })).toBe(true);
  });
});

describe('opening and checking', () => {
  it('a missing, empty, folder, non-SQLite or non-Verba path is refused with a reason', () => {
    expect(checkLibrary('')).toMatchObject({ ok: false, reason: 'empty' });
    expect(checkLibrary(path.join(dir, 'nope.db'))).toMatchObject({ ok: false, reason: 'missing' });
    expect(checkLibrary(dir)).toMatchObject({ ok: false, reason: 'not-file' });
    const junk = path.join(dir, 'junk.db');
    fs.writeFileSync(junk, 'this is not a database, just text '.repeat(200));
    expect(checkLibrary(junk)).toMatchObject({ ok: false, reason: 'not-sqlite' });
    const other = path.join(dir, 'other.db');
    const db = new DatabaseSync(other);
    db.exec('CREATE TABLE notes (x TEXT)');
    db.close();
    expect(checkLibrary(other)).toMatchObject({ ok: false, reason: 'no-cards', message: expect.stringContaining('cards_fts') });
    expect(checkLibrary(lib)).toEqual({ ok: true, path: lib });
  });

  it('read-only: a write through the open connection fails and the file is unchanged', () => {
    const l = open(lib);
    const before = fs.readFileSync(lib);
    const db = l.__dbForTests();
    expect(() => db.exec("INSERT INTO cards (id, contentFingerprint) VALUES ('w', 'w')")).toThrow();
    expect(() => db.exec('CREATE TABLE evil (x)')).toThrow();
    expect(() => db.exec('PRAGMA query_only = OFF; DELETE FROM cards')).toThrow();
    expect(fs.readFileSync(lib).equals(before)).toBe(true);
    expect(l.search('zorbium tax').length).toBeGreaterThan(0);
  });

  it('the host keeps one library open, uses the default place when the setting is unset, and reports a bad path', () => {
    const home = path.join(dir, 'home');
    const place = path.join(home, 'Desktop', 'verba', 'server', 'data');
    fs.mkdirSync(place, { recursive: true });
    fs.copyFileSync(lib, path.join(place, 'library.db'));
    expect(defaultVerbaPath(home)).toBe(path.join(place, 'library.db'));
    expect(defaultVerbaPath(path.join(dir, 'nobody'))).toBe('');
    const host = new VerbaHost(home);
    try {
      const r = host.search(null, 'zorbium tax');
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.cards[0]!.id).toBe('g1-b');
      expect(host.search(path.join(dir, 'missing.db'), 'x')).toMatchObject({ ok: false, reason: 'missing' });
      expect(host.search('', 'x')).toMatchObject({ ok: false, reason: 'empty' });
      expect(host.check(lib)).toEqual({ ok: true, path: lib });
    } finally {
      host.close();
    }
  });
});
