/**
 * Card library (apps/desktop/src/card-library/): card extraction, adding
 * files / folders / zips, dedupe and the best copy, tag-first ranking,
 * paging, resume after a restart, remove, rebuild, pause, zip safety, and
 * the card read back for Insert with its marks. Every .docx and zip here
 * is invented in the test; nothing goes online.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { zipSync, type Zippable } from 'fflate';
import type { Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { toDocx } from '../../src/export/index.js';
import { acceptableEntryName, readZipDirectory, ZipFile } from '../../apps/desktop/src/card-library/zip-reader.js';
import { bodyHash, cardJsonAt, extractLibraryCards, isFullCite, normalizeBody, previewRuns, shortCiteOf } from '../../apps/desktop/src/card-library/extract.js';
import { createCardLibraryCore, tagTier, tokenize, type CardLibraryCore } from '../../apps/desktop/src/card-library/core.js';
import { PREVIEW_HIGHLIGHT, PREVIEW_PARAGRAPH, PREVIEW_UNDERLINE } from '../../src/editor/card-library-protocol.js';
import { isNoiseLine, placeableCard } from '../../src/editor/doc-cards.js';

// ── fixtures ────────────────────────────────────────────────────────────

const u = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create()]);
const hl = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create(), schema.marks['highlight']!.create({ color: 'cyan' })]);
const plain = (t: string) => schema.text(t);

interface CardSpec {
  tag: string;
  /** Short cite (Cite mark), then the rest of the cite line. */
  short?: string;
  rest?: string;
  body: string;
  marked?: 'none' | 'underline' | 'highlight';
  /** A second body paragraph. */
  more?: string;
}

function cardNode(c: CardSpec): PMNode {
  const citeKids: PMNode[] = [];
  if (c.short) citeKids.push(schema.text(c.short, [schema.marks['cite_mark']!.create()]));
  if (c.rest) citeKids.push(plain(c.rest));
  const words = c.body.split(' ');
  const bodyKids =
    c.marked === 'highlight' ? [hl(words[0]!), u(' ' + words.slice(1).join(' '))] : c.marked === 'underline' ? [u(c.body)] : [plain(c.body)];
  const kids = [
    schema.nodes['tag']!.create({ id: newHeadingId() }, plain(c.tag)),
    schema.nodes['cite_paragraph']!.create(null, citeKids),
    schema.nodes['card_body']!.create(null, bodyKids),
  ];
  if (c.more) kids.push(schema.nodes['card_body']!.create(null, plain(c.more)));
  return schema.nodes['card']!.createChecked(null, kids);
}

async function docxOf(cards: CardSpec[]): Promise<Uint8Array> {
  return toDocx(schema.node('doc', null, cards.map(cardNode)));
}

const FULL = { short: 'Smith 24', rest: ', Jane Smith, professor of economics at Example University, "Tariffs and Trade", Example Review, 3-4-2024' };
const TARIFF = 'Tariffs raise consumer prices and slow growth across every sector of the economy for years';
const SHIP = 'Shipping lanes in the strait carry a fifth of world oil and any closure spikes prices';
const WARM = 'Warming past two degrees collapses crop yields across the tropics within decades';

let tmp: string;
let core: CardLibraryCore | null = null;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-card-library-'));
});

afterEach(async () => {
  await core?.close();
  core = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function newCore(extra: Partial<Parameters<typeof createCardLibraryCore>[0]> = {}): CardLibraryCore {
  core = createCardLibraryCore({ dataDir: path.join(tmp, 'userData'), checkpointFiles: 1, ...extra });
  return core;
}

async function writeDocx(rel: string, cards: CardSpec[]): Promise<string> {
  const p = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, await docxOf(cards));
  return p;
}

async function addAndWait(c: CardLibraryCore, paths: string[]): Promise<{ added: number; errors: string[] }> {
  const r = await c.addPaths(paths);
  await c.idle();
  return r;
}

// ── extraction ──────────────────────────────────────────────────────────

describe('card extraction', () => {
  it('reads tag, cite, short cite, preview runs, hash and marks from a .docx', async () => {
    const bytes = await docxOf([
      { tag: 'Tariffs raise prices', ...FULL, body: TARIFF, marked: 'highlight', more: 'Second paragraph here.' },
      { tag: 'No body', body: ' ' },
    ]);
    const cards = await extractLibraryCards(bytes);
    expect(cards).toHaveLength(1);
    const c = cards[0]!;
    expect(c.idx).toBe(0);
    expect(c.tag).toBe('Tariffs raise prices');
    expect(c.shortCite).toBe('Smith 24');
    expect(c.cite.startsWith('Smith 24, Jane Smith')).toBe(true);
    expect(c.fullCite).toBe(true);
    expect(c.highlighted).toBe(true);
    expect(c.marked).toBeGreaterThan(TARIFF.length);
    expect(c.hash).toBe(bodyHash(normalizeBody(`${TARIFF} Second paragraph here.`)));
    expect(c.preview[0]).toEqual(['Tariffs', PREVIEW_UNDERLINE | PREVIEW_HIGHLIGHT]);
    expect(c.preview.some(([, f]) => f === PREVIEW_PARAGRAPH)).toBe(true);
  });

  it('caps the preview and guesses a short cite with no Cite mark', async () => {
    const card = cardNode({ tag: 'T', body: 'word '.repeat(200).trim() });
    const runs = previewRuns(card, 50);
    expect(runs.map(([t]) => t).join('').length).toBeLessThanOrEqual(50);
    expect(shortCiteOf(null, 'Jones 19, some cite text that is long enough here')).toBe('Jones 19');
    expect(shortCiteOf(null, 'Kim and Park ’21 [quals]')).toBe('Kim and Park 21');
    expect(shortCiteOf(null, 'no cite here')).toBe('');
    expect(isFullCite('Jones 19', 'Jones 19')).toBe(false);
  });

  it('reads a card back as placeable JSON with marks, fresh ids and no note lines', async () => {
    const bytes = await docxOf([
      { tag: 'First', body: SHIP },
      { tag: 'Second', ...FULL, body: TARIFF, marked: 'highlight', more: 'Card ends here' },
    ]);
    const json = (await cardJsonAt(bytes, 1, 'Second')) as { type: string; content: Array<{ type: string }> };
    const node = schema.nodeFromJSON(json);
    expect(node.type.name).toBe('card');
    expect(node.firstChild!.textContent).toBe('Second');
    expect(node.childCount).toBe(3);
    let highlighted = false;
    node.descendants((n) => {
      if (n.isText && n.marks.some((m) => m.type.name === 'highlight')) highlighted = true;
      return true;
    });
    expect(highlighted).toBe(true);
    // Found by tag when the place changed; null when it is gone.
    expect(((await cardJsonAt(bytes, 0, 'Second')) as { content: unknown[] }).content).toBeTruthy();
    expect(await cardJsonAt(bytes, 5, 'Missing')).toBeNull();
  });

  it('knows a note line from text', () => {
    expect(isNoiseLine('Card ends here')).toBe(true);
    expect(isNoiseLine('2:30 left')).toBe(true);
    expect(isNoiseLine('Marked here')).toBe(true);
    expect(isNoiseLine('Marked increases in tariffs hurt growth')).toBe(false);
    const placed = placeableCard(cardNode({ tag: 'T', body: 'Real text', more: 'Marked' }));
    expect(placed.childCount).toBe(3);
  });
});

// ── zips ────────────────────────────────────────────────────────────────

describe('zip reader', () => {
  it('keeps only safe .docx entries and reads them back', async () => {
    const docx = await docxOf([{ tag: 'Zip card', body: SHIP }]);
    const files: Zippable = {
      'Camp/Neg/Oil DA.docx': docx,
      '__MACOSX/Camp/._Oil DA.docx': new Uint8Array([1, 2]),
      'Camp/~$Oil DA.docx': new Uint8Array([1]),
      'Camp/readme.txt': new TextEncoder().encode('hi'),
    };
    const p = path.join(tmp, 'camp.zip');
    fs.writeFileSync(p, zipSync(files));
    const dir = await readZipDirectory(p);
    expect(dir.entries.map((e) => e.name)).toEqual(['Camp/Neg/Oil DA.docx']);
    const zip = await ZipFile.open(p);
    const cards = await extractLibraryCards(await zip.read(zip.entries[0]!));
    await zip.close();
    expect(cards[0]!.tag).toBe('Zip card');
  });

  it('refuses unsafe entry names', () => {
    expect(acceptableEntryName('../evil.docx')).toBe(false);
    expect(acceptableEntryName('/abs/evil.docx')).toBe(false);
    expect(acceptableEntryName('C:/evil.docx')).toBe(false);
    expect(acceptableEntryName('ok/fine.docx')).toBe(true);
  });
});

// ── ranking helpers ─────────────────────────────────────────────────────

describe('tag tiers', () => {
  it('ranks the whole tag, a prefix, a phrase, then scattered words', () => {
    const t = (tag: string, q: string): number => tagTier(tag, tokenize(q), tokenize(q).join(' '));
    expect(t('tariffs raise prices', 'tariffs raise prices')).toBe(0);
    expect(t('tariffs raise prices now', 'tariffs raise')).toBe(1);
    expect(t('new tariffs raise prices', 'tariffs raise')).toBe(2);
    expect(t('prices rise when protariffs bite', 'tariffs prices')).toBe(5);
    expect(t('tariffs make prices rise', 'tariffs prices')).toBe(4);
  });
});

// ── the core ────────────────────────────────────────────────────────────

describe('card library core', () => {
  it('starts empty', async () => {
    const c = newCore();
    await c.ready;
    const st = c.status();
    expect(st.ready).toBe(true);
    expect(st.sources).toEqual([]);
    expect(st.unique).toBe(0);
    const r = await c.query('s', { qid: 1, query: 'tariffs', limit: 10 });
    expect(r.total).toBe(0);
  });

  it('adds a folder, searches tag first, then cite, and pages', async () => {
    const dir = path.join(tmp, 'Files');
    await writeDocx('Files/Econ/Tariffs.docx', [
      { tag: 'Tariffs raise prices', ...FULL, body: TARIFF, marked: 'highlight' },
      { tag: 'Growth slows', short: 'Tariff 22', rest: ', a cite about tariffs and other things in it', body: WARM },
    ]);
    await writeDocx('Files/Oil.docx', [{ tag: 'Strait closure spikes oil', body: SHIP, marked: 'underline' }]);
    fs.writeFileSync(path.join(dir, '~$Oil.docx'), 'lock file');
    const c = newCore();
    const r = await addAndWait(c, [dir]);
    expect(r).toEqual({ added: 1, errors: [] });
    const st = c.status();
    expect(st.sources).toHaveLength(1);
    expect(st.sources[0]).toMatchObject({ kind: 'folder', label: 'Files', status: 'done', files: 2, filesDone: 2, cards: 3 });
    expect(st.unique).toBe(3);

    const q = await c.query('s', { qid: 1, query: 'tariff', limit: 10 });
    expect(q.total).toBe(2);
    expect(q.hits[0]!.tag).toBe('Tariffs raise prices');
    expect(q.hits[0]!.source).toBe('Files · Tariffs');
    expect(q.hits[0]!.highlighted).toBe(true);
    expect(q.hits[1]!.tag).toBe('Growth slows');
    expect(q.hits[1]!.tier).toBe(6);

    const p1 = await c.query('s', { qid: 2, query: 'a', limit: 1 });
    expect(p1.hits).toHaveLength(1);
    const p2 = await c.page('s', { qid: 2, offset: 1, limit: 10 });
    expect(p2.cancelled).toBe(false);
    expect(p2.offset).toBe(1);
    expect(p2.hits.length).toBe(p1.total - 1);
    // An older query id is dropped.
    expect((await c.query('s', { qid: 1, query: 'oil', limit: 5 })).cancelled).toBe(true);
  });

  it('shows one row per card body: the best copy, counted across files', async () => {
    await writeDocx('A/one.docx', [{ tag: 'Short copy', body: TARIFF, marked: 'underline' }]);
    await writeDocx('A/two.docx', [{ tag: 'Full copy', ...FULL, body: TARIFF, marked: 'none' }]);
    await writeDocx('A/three.docx', [{ tag: 'Highlighted copy', short: 'Smith 24', body: `${TARIFF}.`, marked: 'highlight' }]);
    const c = newCore();
    await addAndWait(c, [path.join(tmp, 'A')]);
    expect(c.status().cards).toBe(3);
    expect(c.status().unique).toBe(1);
    const q = await c.query('s', { qid: 1, query: 'copy', limit: 10 });
    expect(q.total).toBe(1);
    expect(q.hits[0]!.tag).toBe('Full copy');
    expect(q.hits[0]!.copies).toBe(3);
  });

  it('adds picked Word files and a zip (copied in), and reads a card back', async () => {
    const one = await writeDocx('loose/One.docx', [{ tag: 'Loose card one', body: SHIP }]);
    const two = await writeDocx('loose/Two.docx', [{ tag: 'Loose card two', body: WARM, marked: 'highlight' }]);
    const zipPath = path.join(tmp, 'Camp files.zip');
    fs.writeFileSync(zipPath, zipSync({ 'Aff/Plan.docx': await docxOf([{ tag: 'Zip plan card', ...FULL, body: TARIFF, marked: 'highlight' }]) }));
    const c = newCore();
    const r = await addAndWait(c, [one, two, zipPath, path.join(tmp, 'nope.txt')]);
    expect(r.added).toBe(2);
    expect(r.errors).toEqual(['nope.txt: not found']);
    const st = c.status();
    expect(st.sources.map((s) => [s.kind, s.label, s.status])).toEqual([
      ['zip', 'Camp files', 'done'],
      ['files', 'One and 1 more', 'done'],
    ]);
    expect(st.sources[0]!.bytes).toBeGreaterThan(0);
    // The zip was copied: deleting the original changes nothing.
    fs.rmSync(zipPath);
    const q = await c.query('s', { qid: 1, query: 'zip plan', limit: 5 });
    expect(q.hits[0]!.source).toBe('Camp files · Plan');
    const res = await c.card(q.hits[0]!.id);
    expect(res.error).toBeUndefined();
    expect(schema.nodeFromJSON(res.json).firstChild!.textContent).toBe('Zip plan card');
    const loose = await c.query('s', { qid: 2, query: 'loose two', limit: 5 });
    expect(loose.hits[0]!.source).toBe('Two');
    // The same folder or zip twice is refused.
    const again = await c.addPaths([path.join(tmp, 'loose')]);
    expect(again.added).toBe(1);
    const dup = await c.addPaths([path.join(tmp, 'loose')]);
    expect(dup.errors).toEqual(['loose: already in the library']);
  });

  it('says so when a card’s file is gone', async () => {
    const one = await writeDocx('gone/One.docx', [{ tag: 'Vanishing card', body: SHIP }]);
    const c = newCore();
    await addAndWait(c, [one]);
    const q = await c.query('s', { qid: 1, query: 'vanishing', limit: 5 });
    fs.rmSync(one);
    const res = await c.card(q.hits[0]!.id);
    expect(res.json).toBeNull();
    expect(res.error).toMatch(/could not be read/);
    expect((await c.card(9999)).error).toMatch(/no longer in the library/);
  });

  it('keeps what it read across a restart and resumes an unfinished source', async () => {
    for (let i = 0; i < 4; i++) await writeDocx(`R/f${i}.docx`, [{ tag: `Resume card ${i}`, body: `${SHIP} ${i}` }]);
    let calls = 0;
    const c1 = newCore({
      extract: async (bytes) => {
        calls++;
        if (calls === 3) await c1.setPaused(true);
        return extractLibraryCards(bytes);
      },
    });
    await addAndWait(c1, [path.join(tmp, 'R')]);
    const mid = c1.status();
    expect(mid.paused).toBe(true);
    expect(mid.sources[0]!.filesDone).toBe(3);
    expect(mid.sources[0]!.status).toBe('indexing');
    await c1.close();
    core = null;

    const c2 = newCore();
    await c2.ready;
    // Still paused after the restart, with the cards read so far.
    expect(c2.status().paused).toBe(true);
    expect(c2.status().cards).toBe(3);
    await c2.setPaused(false);
    await c2.idle();
    const st = c2.status();
    expect(st.sources[0]).toMatchObject({ status: 'done', filesDone: 4, cards: 4 });
    expect((await c2.query('s', { qid: 1, query: 'resume card', limit: 10 })).total).toBe(4);
  });

  it('counts a file it cannot read and goes on', async () => {
    await writeDocx('Bad/good.docx', [{ tag: 'Good card', body: SHIP }]);
    fs.writeFileSync(path.join(tmp, 'Bad', 'broken.docx'), 'not a zip at all');
    const c = newCore();
    await addAndWait(c, [path.join(tmp, 'Bad')]);
    expect(c.status().sources[0]).toMatchObject({ status: 'done', files: 2, filesFailed: 1, cards: 1 });
  });

  it('removes a source and its cards; old results go stale', async () => {
    await writeDocx('X/a.docx', [{ tag: 'Removable card', body: SHIP }]);
    await writeDocx('Y/b.docx', [{ tag: 'Staying card', body: WARM }]);
    const c = newCore();
    await addAndWait(c, [path.join(tmp, 'X'), path.join(tmp, 'Y')]);
    const q = await c.query('s', { qid: 1, query: 'card', limit: 1 });
    expect(q.total).toBe(2);
    const id = c.status().sources.find((s) => s.label === 'X')!.id;
    await c.remove(id);
    expect(fs.existsSync(path.join(tmp, 'userData', 'card-library', 'sources', String(id)))).toBe(false);
    expect((await c.page('s', { qid: 1, offset: 1, limit: 5 })).cancelled).toBe(true);
    const after = await c.query('s', { qid: 2, query: 'card', limit: 5 });
    expect(after.hits.map((h) => h.tag)).toEqual(['Staying card']);
    // Original files are never touched.
    expect(fs.existsSync(path.join(tmp, 'X', 'a.docx'))).toBe(true);
  });

  it('rebuild reads folders again, picking up new files', async () => {
    await writeDocx('F/a.docx', [{ tag: 'Old card', body: SHIP }]);
    const c = newCore();
    await addAndWait(c, [path.join(tmp, 'F')]);
    await writeDocx('F/b.docx', [{ tag: 'New card', body: WARM }]);
    await c.rebuild();
    await c.idle();
    expect(c.status().sources[0]).toMatchObject({ files: 2, filesDone: 2, cards: 2 });
    expect((await c.query('s', { qid: 1, query: 'new card', limit: 5 })).total).toBe(1);
  });

  it('never indexes its own folder and refuses other file types', async () => {
    const c = newCore();
    await c.ready;
    const own = path.join(tmp, 'userData', 'card-library');
    const r = await c.addPaths([own, path.join(own, 'sources')]);
    expect(r.added).toBe(0);
    fs.writeFileSync(path.join(tmp, 'notes.txt'), 'x');
    expect((await c.addPaths([path.join(tmp, 'notes.txt')])).errors).toEqual(['notes.txt: not a Word file, folder, zip or library pack']);
    fs.mkdirSync(path.join(tmp, 'Empty'));
    expect((await c.addPaths([path.join(tmp, 'Empty')])).errors).toEqual(['Empty: no Word files']);
  });
});
