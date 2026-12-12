/**
 * Card library (apps/desktop/src/card-library/): zip safety, card
 * extraction, dedupe and best-variant choice, quality filters, resumable
 * indexing, remove and rebuild, the resumable openCaselist bulk download
 * (mocked; nothing goes online), and the card read back for Insert with
 * its marks. Every docx and zip here is invented in the test.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { zipSync, type Zippable } from 'fflate';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { toDocx } from '../../src/export/index.js';
import {
  acceptableEntryName,
  readZipDirectory,
  ZipError,
  ZipFile,
  DEFAULT_ZIP_LIMITS,
} from '../../apps/desktop/src/card-library/zip-reader.js';
import {
  extractLibraryCards,
  cardJsonAt,
  isFullCite,
  normalizeBody,
  bodyHash,
  markedPreview,
} from '../../apps/desktop/src/card-library/extract.js';
import { createCardLibraryCore, labelForZip, seasonOf, type CardLibraryCore } from '../../apps/desktop/src/card-library/core.js';
import { bulkHostAllowed, checkBulkUrl, downloadResumable, DownloadError, type FetchLike } from '../../apps/desktop/src/card-library/download.js';
import { latestAllZip } from '../../src/editor/card-library-protocol.js';

// ── fixtures ────────────────────────────────────────────────────────────

const u = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create()]);
const hl = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create(), schema.marks['highlight']!.create({ color: 'cyan' })]);
const plain = (t: string) => schema.text(t);

interface CardSpec {
  tag: string;
  /** Short cite (cite_mark) then the rest of the cite line. */
  short?: string;
  rest?: string;
  body: string;
  /** Underline the body; highlight its first word too. */
  marked?: 'none' | 'underline' | 'highlight';
}

function cardNode(c: CardSpec): PMNode {
  const citeKids: PMNode[] = [];
  if (c.short) citeKids.push(schema.text(c.short, [schema.marks['cite_mark']!.create()]));
  if (c.rest) citeKids.push(plain(c.rest));
  const words = c.body.split(' ');
  const bodyKids =
    c.marked === 'highlight'
      ? [hl(words[0]!), u(' ' + words.slice(1).join(' '))]
      : c.marked === 'underline'
        ? [u(c.body)]
        : [plain(c.body)];
  return schema.nodes['card']!.createChecked(null, [
    schema.nodes['tag']!.create({ id: newHeadingId() }, plain(c.tag)),
    schema.nodes['cite_paragraph']!.create(null, citeKids),
    schema.nodes['card_body']!.create(null, bodyKids),
  ]);
}

async function docxOf(cards: CardSpec[]): Promise<Uint8Array> {
  const doc = schema.node('doc', null, cards.map(cardNode));
  return toDocx(doc);
}

const FULL = { short: 'Smith 24', rest: ', Jane Smith, professor of economics at Example University, "Tariffs and Trade", Example Review, 3-4-2024, https://example.org/t' };

const TARIFF_BODY = 'Tariffs raise consumer prices and slow growth across every sector of the economy for years';
const SHIP_BODY = 'Shipping lanes in the strait carry a fifth of world oil and any closure spikes prices';

let tmp: string;
let cores: CardLibraryCore[];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cardlib-'));
  cores = [];
});

afterEach(async () => {
  for (const c of cores) await c.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeZip(name: string, files: Zippable): string {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, zipSync(files, { level: 1 }));
  return p;
}

function makeCore(dataDir = path.join(tmp, 'data'), extra: Partial<Parameters<typeof createCardLibraryCore>[0]> = {}): CardLibraryCore {
  const core = createCardLibraryCore({
    dataDir,
    extract: extractLibraryCards,
    cardJson: cardJsonAt,
    concurrency: 2,
    flushRows: 3,
    flushDelayMs: 10,
    retireDelayMs: 0,
    sleep: async () => {},
    ...extra,
  });
  cores.push(core);
  return core;
}

let qid = 1;
const ask = (core: CardLibraryCore, query: string, all = false) => core.query('s', { qid: qid++, query, limit: 50, all });

function marksIn(json: unknown): Set<string> {
  const node = schema.nodeFromJSON(json);
  const out = new Set<string>();
  node.descendants((n) => {
    n.marks.forEach((m: Mark) => out.add(m.type.name));
  });
  return out;
}

// ── zip safety ──────────────────────────────────────────────────────────

describe('zip reader: shared data', () => {
  it('refuses a zip whose directory entries point at the same data', async () => {
    const bytes = Buffer.from(zipSync({ 'a.docx': new Uint8Array(4000).fill(65), 'b.docx': new Uint8Array(4000).fill(66) }, { level: 0 }));
    // Point the second central-directory entry at the first entry's data.
    const cens: number[] = [];
    for (let i = 0; i + 4 <= bytes.length; i++) if (bytes.readUInt32LE(i) === 0x02014b50) cens.push(i);
    expect(cens).toHaveLength(2);
    bytes.writeUInt32LE(bytes.readUInt32LE(cens[0]! + 42), cens[1]! + 42);
    const p = path.join(tmp, 'shared.zip');
    fs.writeFileSync(p, bytes);
    await expect(readZipDirectory(p, DEFAULT_ZIP_LIMITS)).rejects.toThrow(/overlap/);
  });
});

describe('zip reader', () => {
  it('accepts only plain .docx entry names', () => {
    expect(acceptableEntryName('hspolicy25/School/Team/aff.docx')).toBe(true);
    expect(acceptableEntryName('../evil.docx')).toBe(false);
    expect(acceptableEntryName('a/../../evil.docx')).toBe(false);
    expect(acceptableEntryName('/abs/evil.docx')).toBe(false);
    expect(acceptableEntryName('C:/evil.docx')).toBe(false);
    expect(acceptableEntryName('notes.txt')).toBe(false);
    expect(acceptableEntryName('run.exe')).toBe(false);
    expect(acceptableEntryName('__MACOSX/x/._a.docx')).toBe(false);
    expect(acceptableEntryName('team/~$lock.docx')).toBe(false);
    expect(acceptableEntryName('team/bad\u0001name.docx')).toBe(false);
  });

  it('lists the safe .docx entries and skips the rest', async () => {
    const d = await docxOf([{ tag: 'Tariffs hurt growth', ...FULL, body: TARIFF_BODY, marked: 'underline' }]);
    const p = writeZip('mixed.zip', {
      'ok/aff.docx': d,
      '../escape.docx': d,
      'readme.txt': new TextEncoder().encode('hello'),
      'tool.exe': new Uint8Array([1, 2, 3]),
    });
    const dir = await readZipDirectory(p, DEFAULT_ZIP_LIMITS);
    expect(dir.entries.map((e) => e.name)).toEqual(['ok/aff.docx']);
    const z = await ZipFile.open(p, DEFAULT_ZIP_LIMITS);
    try {
      const bytes = await z.read(z.entries[0]!);
      expect(bytes.byteLength).toBe(d.byteLength);
    } finally {
      await z.close();
    }
  });

  it('refuses too many entries, too many bytes and compression bombs', async () => {
    const files: Zippable = {};
    for (let i = 0; i < 12; i++) files[`f${i}.docx`] = new Uint8Array(10);
    const many = writeZip('many.zip', files);
    await expect(readZipDirectory(many, { ...DEFAULT_ZIP_LIMITS, maxEntries: 5 })).rejects.toBeInstanceOf(ZipError);
    await expect(readZipDirectory(many, { ...DEFAULT_ZIP_LIMITS, maxTotalBytes: 50 })).rejects.toBeInstanceOf(ZipError);

    // 20 MB of zeros compresses about 1000:1: the entry is never unpacked.
    const bomb = writeZip('bomb.zip', { 'bomb.docx': new Uint8Array(20 * 1024 * 1024) });
    const z = await ZipFile.open(bomb, DEFAULT_ZIP_LIMITS);
    expect(z.entries).toHaveLength(0);
    await z.close();
  });

  it('refuses a damaged zip', async () => {
    const p = path.join(tmp, 'corrupt.zip');
    fs.writeFileSync(p, new Uint8Array(4096).fill(7));
    await expect(readZipDirectory(p, DEFAULT_ZIP_LIMITS)).rejects.toBeInstanceOf(ZipError);
  });
});

// ── extraction ──────────────────────────────────────────────────────────

describe('card extraction', () => {
  it('reads tag, full cite, short cite and marks', async () => {
    const d = await docxOf([
      { tag: 'Tariffs hurt growth', ...FULL, body: TARIFF_BODY, marked: 'highlight' },
      { tag: 'No cite card', body: SHIP_BODY, marked: 'none' },
    ]);
    const cards = await extractLibraryCards(d);
    expect(cards).toHaveLength(2);
    const [a, b] = cards;
    expect(a!.tag).toBe('Tariffs hurt growth');
    expect(a!.shortCite).toBe('Smith 24');
    expect(a!.cite.startsWith('Smith 24, Jane Smith')).toBe(true);
    expect(a!.fullCite).toBe(true);
    expect(a!.marked).toBeGreaterThan(0);
    expect(b!.cite).toBe('');
    expect(b!.fullCite).toBe(false);
    expect(isFullCite('Smith 24', 'Smith 24')).toBe(false);
  });

  it('hashes bodies the same across spacing and case', () => {
    const a = bodyHash(normalizeBody('Tariffs  raise\nPrices.'));
    const b = bodyHash(normalizeBody('tariffs raise prices'));
    expect(a).toEqual(b);
  });

  it('gives back the card with its marks for Insert', async () => {
    const d = await docxOf([
      { tag: 'First', ...FULL, body: SHIP_BODY, marked: 'underline' },
      { tag: 'Tariffs hurt growth', ...FULL, body: TARIFF_BODY, marked: 'highlight' },
    ]);
    const json = await cardJsonAt(d, 1, 'Tariffs hurt growth');
    const node = schema.nodeFromJSON(json);
    expect(node.type.name).toBe('card');
    expect(node.child(0).textContent).toBe('Tariffs hurt growth');
    expect(node.textContent).toContain(TARIFF_BODY.split(' ').slice(1).join(' '));
    const marks = marksIn(json);
    expect(marks.has('underline_mark')).toBe(true);
    expect(marks.has('highlight')).toBe(true);
    expect(marks.has('cite_mark')).toBe(true);
  });
});

// ── the library ─────────────────────────────────────────────────────────

describe('card library core', () => {
  it('names and seasons zips', () => {
    expect(labelForZip('C:/x/openev-2025.zip')).toBe('OpenEv 2025');
    expect(seasonOf('openev-2013.zip')).toBe(2013);
    expect(seasonOf('hspolicy24')).toBe(2024);
  });

  it('keeps one copy per card body, the best one, and counts the teams', async () => {
    // 2024: short cite only, plain text. 2025 team A: full cite, underlined.
    // 2025 team B: full cite, highlighted (best).
    const z24 = writeZip('openev-2024.zip', {
      'Camp/TeamOld/neg.docx': await docxOf([{ tag: 'Tariffs bad', short: 'Smith 24', body: TARIFF_BODY, marked: 'none' }]),
    });
    const z25 = writeZip('openev-2025.zip', {
      'Camp/TeamA/aff.docx': await docxOf([{ tag: 'Tariffs hurt growth', ...FULL, body: TARIFF_BODY, marked: 'underline' }]),
      'Camp/TeamB/aff.docx': await docxOf([
        { tag: 'Tariffs crush the economy', ...FULL, body: TARIFF_BODY, marked: 'highlight' },
        { tag: 'Strait closure spikes oil', ...FULL, body: SHIP_BODY, marked: 'underline' },
      ]),
    });
    const core = makeCore();
    const r = await core.addPaths([z24, z25]);
    expect(r).toEqual({ added: 2, errors: [] });
    await core.idle();

    const st = core.status();
    expect(st.cards).toBe(4);
    expect(st.unique).toBe(2);
    expect(st.sources.map((s) => s.status)).toEqual(['done', 'done']);
    expect(st.sources.map((s) => s.label).sort()).toEqual(['OpenEv 2024', 'OpenEv 2025']);

    // "tariffs" is in three tags (one card) and in the strait card's cite.
    const res = await ask(core, 'tariffs');
    expect(res.total).toBe(2);
    expect(res.hits[1]!.tagRaw).toBe('Strait closure spikes oil');
    // Shown cleaned: one end mark.
    expect(res.hits[1]!.tag).toBe('Strait closure spikes oil.');
    expect(res.hits[1]!.tier).toBe(6);
    const hit = res.hits[0]!;
    expect(hit.tagRaw).toBe('Tariffs crush the economy');
    expect(hit.teams).toBe(3);
    expect(hit.season).toBe(2025);
    expect(hit.shortCite).toBe('Smith 24');

    // Insert reads the real card back with its marks.
    const card = await core.card(hit.id, hit.tag);
    expect(card.error).toBeUndefined();
    expect(marksIn(card.json).has('highlight')).toBe(true);
  });

  it('ranks a tag match above a cite-only match, and hides filtered cards unless Show all', async () => {
    const longTag = Array.from({ length: 45 }, (_, i) => `word${i}`).join(' ');
    const longBody = Array.from({ length: 1600 }, (_, i) => `w${i}`).join(' ');
    const z = writeZip('openev-2025.zip', {
      'Camp/T/a.docx': await docxOf([
        { tag: 'Economics of tariffs', short: 'Lee 25', rest: ', Kim Lee, analyst, "Ships", Example Post, 2025, https://example.org/s', body: SHIP_BODY, marked: 'underline' },
        { tag: 'Oil shock', short: 'Smith 24', rest: ', Jane Smith, professor of economics at Example University, Economics Today, 2024', body: TARIFF_BODY, marked: 'underline' },
        { tag: 'Uncited economics claim', body: 'Economics is the study of scarce things and choices people make every day', marked: 'underline' },
        { tag: `economics ${longTag}`, ...FULL, body: 'A different body about economics so it does not dedupe with the others here', marked: 'underline' },
        { tag: 'Economics long card', ...FULL, body: longBody, marked: 'underline' },
      ]),
    });
    const core = makeCore();
    await core.addPaths([z]);
    await core.idle();

    const filtered = await ask(core, 'economics');
    expect(filtered.hits.map((h) => h.tagRaw)).toEqual(['Economics of tariffs', 'Oil shock']);
    expect(filtered.hits[0]!.tier).toBeLessThan(filtered.hits[1]!.tier);
    expect(filtered.hits[1]!.tier).toBe(6);

    const all = await ask(core, 'economics', true);
    expect(all.total).toBe(5);
    expect(all.hits.map((h) => h.tagRaw)).toContain('Uncited economics claim');
    expect(all.hits.map((h) => h.tagRaw)).toContain('Economics long card');
  });

  it('picks up where it stopped after a restart, without double counting', async () => {
    const files: Zippable = {};
    // Twelve different articles (near copies of one article would group).
    const body = (seed: string) => Array.from({ length: 24 }, (_, k) => `${seed}w${k}`).join(' ');
    for (let i = 0; i < 6; i++) {
      files[`Camp/Team${i}/f.docx`] = await docxOf([
        { tag: `Topic ${i} first`, ...FULL, body: body(`a${i}`), marked: 'underline' },
        { tag: `Topic ${i} second`, ...FULL, body: body(`b${i}`), marked: 'underline' },
      ]);
    }
    const z = writeZip('openev-2023.zip', files);
    const dataDir = path.join(tmp, 'resume');
    const first = makeCore(dataDir, { concurrency: 1 });
    await first.addPaths([z]);
    // Stop as soon as some cards are in.
    for (let i = 0; i < 400 && first.status().cards < 2; i++) await new Promise((r) => setTimeout(r, 10));
    await first.close();

    const second = makeCore(dataDir);
    await second.idle();
    const st = second.status();
    expect(st.cards).toBe(12);
    expect(st.unique).toBe(12);
    expect(st.sources[0]!.status).toBe('done');
    expect(st.sources[0]!.filesDone).toBe(6);
    const res = await ask(second, 'topic');
    expect(res.total).toBe(12);
    expect(new Set(res.hits.map((h) => h.tag)).size).toBe(12);

    // And a third start changes nothing.
    await second.close();
    const third = makeCore(dataDir);
    await third.idle();
    expect(third.status().cards).toBe(12);
    expect((await ask(third, 'topic')).total).toBe(12);
  });

  it('removes a source (its copy only) and lets the other copy take over; rebuild reads everything again', async () => {
    const z24 = writeZip('openev-2024.zip', {
      'Camp/Old/a.docx': await docxOf([{ tag: 'Old tariffs card', ...FULL, body: TARIFF_BODY, marked: 'underline' }]),
    });
    const z25 = writeZip('openev-2025.zip', {
      'Camp/New/a.docx': await docxOf([{ tag: 'New tariffs card', ...FULL, body: TARIFF_BODY, marked: 'highlight' }]),
    });
    const core = makeCore();
    await core.addPaths([z24, z25]);
    await core.idle();
    expect((await ask(core, 'tariffs')).hits[0]!.tagRaw).toBe('New tariffs card');

    const s25 = core.status().sources.find((s) => s.label === 'OpenEv 2025')!;
    await core.remove(s25.id);
    await core.idle();
    const after = await ask(core, 'tariffs');
    expect(after.total).toBe(1);
    expect(after.hits[0]!.tagRaw).toBe('Old tariffs card');
    expect(after.hits[0]!.teams).toBe(1);
    // The user's own zip is untouched; CardMirror's copy is gone.
    expect(fs.existsSync(z25)).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'data', 'card-library', 'sources', String(s25.id)))).toBe(false);

    await core.rebuild();
    await core.idle();
    expect(core.status().cards).toBe(1);
    expect((await ask(core, 'tariffs')).hits[0]!.tagRaw).toBe('Old tariffs card');
  });

  it('a disk error stops the source with a message; Remove and Pause still answer', async () => {
    const z = writeZip('openev-2022.zip', {
      'Camp/T/a.docx': await docxOf([{ tag: 'Disk error card', ...FULL, body: TARIFF_BODY, marked: 'underline' }]),
    });
    const dataDir = path.join(tmp, 'diskerr');
    const core = makeCore(dataDir);
    await core.ready;
    // cards.bin cannot be written: it is a folder.
    fs.mkdirSync(path.join(dataDir, 'card-library', 'cards.bin'), { recursive: true });
    await core.addPaths([z]);
    await core.idle();
    const src = core.status().sources[0]!;
    expect(src.status).toBe('error');
    expect(src.error).toMatch(/Indexing stopped/);
    await core.setPaused(true);
    await core.setPaused(false);
    await core.remove(src.id);
    expect(core.status().sources).toHaveLength(0);
  });

  it('reads a folder in place', async () => {
    const folder = path.join(tmp, 'mine');
    fs.mkdirSync(path.join(folder, 'Aff'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'Aff', 'one.docx'), await docxOf([{ tag: 'Folder tariffs card', ...FULL, body: TARIFF_BODY, marked: 'underline' }]));
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'not a card');
    const core = makeCore();
    expect((await core.addPaths([folder])).added).toBe(1);
    await core.idle();
    const res = await ask(core, 'folder');
    expect(res.total).toBe(1);
    expect(core.status().sources[0]!.kind).toBe('folder');
    await core.remove(core.status().sources[0]!.id);
    expect(fs.existsSync(path.join(folder, 'Aff', 'one.docx'))).toBe(true);
  });
});

// ── openCaselist bulk download (mocked) ─────────────────────────────────

const BULK_URL = 'https://files.opencaselist.com/weekly/hspolicy25/hspolicy25-all-2026-12-01.zip';
const BULK_NAME = 'hspolicy25-all-2026-12-01.zip';

function bodyResponse(bytes: Uint8Array, status: number, headers: Record<string, string>, breakAfter?: number): Response {
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (!sent) {
        sent = true;
        ctl.enqueue(breakAfter !== undefined ? bytes.slice(0, breakAfter) : bytes);
        return;
      }
      // The connection drops after the first chunk.
      if (breakAfter !== undefined) ctl.error(new Error('connection reset'));
      else ctl.close();
    },
  });
  return new Response(stream, { status, headers });
}

describe('bulk download: hosts, signed-in route, disk', () => {
  const API_URL = `https://api.opencaselist.com/v1/download?path=${encodeURIComponent(`weekly/hspolicy25/${BULK_NAME}`)}`;

  it('refuses public links off openCaselist hosts, naming the host', () => {
    expect(() => checkBulkUrl(`https://evil.example.com/weekly/hspolicy25/${BULK_NAME}`, 'hspolicy25', BULK_NAME)).toThrow(/evil\.example\.com/);
    expect(() => checkBulkUrl(`https://opencaselist.com.evil.example/weekly/hspolicy25/${BULK_NAME}`, 'hspolicy25', BULK_NAME)).toThrow(DownloadError);
    expect(() => checkBulkUrl(`https://files.opencaselist.com/other/${BULK_NAME}`, 'hspolicy25', BULK_NAME)).not.toThrow();
    // openCaselist's real bucket (seen live), in any region; no other bucket.
    expect(() => checkBulkUrl(`https://caselist-files.s3.us-east-005.backblazeb2.com/weekly/hspolicy25/${BULK_NAME}`, 'hspolicy25', BULK_NAME)).not.toThrow();
    expect(() => checkBulkUrl(`https://caselist-files.s3.eu-central-003.backblazeb2.com/weekly/hspolicy25/${BULK_NAME}`, 'hspolicy25', BULK_NAME)).not.toThrow();
    for (const bad of [
      `https://evil-bucket.s3.us-east-005.backblazeb2.com/weekly/hspolicy25/${BULK_NAME}`,
      `https://caselist-files.s3.us-east-005.backblazeb2.com.evil.example/weekly/hspolicy25/${BULK_NAME}`,
      `https://xcaselist-files.s3.us-east-005.backblazeb2.com/weekly/hspolicy25/${BULK_NAME}`,
    ]) {
      expect(() => checkBulkUrl(bad, 'hspolicy25', BULK_NAME), bad).toThrow(DownloadError);
    }
  });

  it('turns a bare bulk path into the signed-in route and checks it strictly', () => {
    expect(latestAllZip([{ name: BULK_NAME, url: `weekly/hspolicy25/${BULK_NAME}` }], 'hspolicy25')!.url).toBe(API_URL);
    expect(() => checkBulkUrl(API_URL, 'hspolicy25', BULK_NAME)).not.toThrow();
    for (const bad of [
      `${API_URL}&x=1`,
      `https://api.opencaselist.com/v1/download?path=${encodeURIComponent('../secrets/hspolicy25-all-2026-12-01.zip')}`,
      `https://api.opencaselist.com/v1/download?path=${encodeURIComponent('weekly/hspolicy25/other.zip')}`,
      API_URL.replace('https:', 'http:'),
      API_URL.replace('api.opencaselist.com', 'api.opencaselist.com:8443'),
    ]) {
      expect(() => checkBulkUrl(bad, 'hspolicy25', BULK_NAME), bad).toThrow(DownloadError);
    }
  });

  it('sends the token only to openCaselist and follows its redirect without it', async () => {
    const data = new Uint8Array(300).fill(7);
    const seen: Array<{ url: string; auth?: string; redirect?: string }> = [];
    const fetch: FetchLike = async (url, init) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url, auth: h['Authorization'], redirect: (init as RequestInit).redirect });
      if (url.startsWith('https://api.opencaselist.com/')) return new Response(null, { status: 302, headers: { Location: 'https://storage.example.net/b/x.zip?sig=1' } });
      // Storage hops once more (a region redirect) before serving the file.
      if (url.startsWith('https://storage.example.net/')) return new Response(null, { status: 307, headers: { Location: 'https://eu.storage.example.net/b/x.zip?sig=1' } });
      return bodyResponse(data, 200, { 'Content-Length': '300' });
    };
    const total = await downloadResumable({ url: API_URL, partPath: path.join(tmp, 'api.part'), fetch, bearer: 'tok-123', freeBytes: async () => 1e12 });
    expect(total).toBe(300);
    expect(seen[0]).toMatchObject({ auth: 'Bearer tok-123', redirect: 'manual' });
    expect(seen[1]).toMatchObject({ url: 'https://storage.example.net/b/x.zip?sig=1' });
    expect(seen[2]).toMatchObject({ url: 'https://eu.storage.example.net/b/x.zip?sig=1' });
    expect(seen[1]!.auth).toBeUndefined();
    expect(seen[2]!.auth).toBeUndefined();
  });

  it('a 401 from storage is an expired link, not an expired sign-in', async () => {
    const fetch: FetchLike = async (url) =>
      url.startsWith('https://api.opencaselist.com/')
        ? new Response(null, { status: 302, headers: { Location: 'https://storage.example.net/x.zip' } })
        : new Response(null, { status: 401 });
    await expect(downloadResumable({ url: API_URL, partPath: path.join(tmp, 's401.part'), fetch, bearer: 't' })).rejects.toMatchObject({ kind: 'gone' });
  });

  it('never sends the token to a public link, and refuses a redirect to a local address', async () => {
    let auth: string | undefined = 'unset';
    const data = new Uint8Array(10).fill(1);
    await downloadResumable({
      url: BULK_URL,
      partPath: path.join(tmp, 'pub.part'),
      bearer: 'tok-123',
      freeBytes: async () => 1e12,
      fetch: async (_u, init) => {
        auth = ((init?.headers ?? {}) as Record<string, string>)['Authorization'];
        return bodyResponse(data, 200, { 'Content-Length': '10' });
      },
    });
    expect(auth).toBeUndefined();
    await expect(
      downloadResumable({
        url: API_URL,
        partPath: path.join(tmp, 'loc.part'),
        bearer: 't',
        fetch: async () => new Response(null, { status: 302, headers: { Location: 'https://127.0.0.1/x.zip' } }),
      }),
    ).rejects.toMatchObject({ kind: 'refused' });
  });

  it('never sends the token on a redirected hop, even one back to openCaselist', async () => {
    const data = new Uint8Array(5).fill(2);
    const seen: Array<{ url: string; auth?: string }> = [];
    let first = true;
    const fetch: FetchLike = async (url, init) => {
      seen.push({ url, auth: ((init?.headers ?? {}) as Record<string, string>)['Authorization'] });
      if (first) {
        first = false;
        return new Response(null, { status: 302, headers: { Location: API_URL } });
      }
      return bodyResponse(data, 200, { 'Content-Length': '5' });
    };
    await downloadResumable({ url: API_URL, partPath: path.join(tmp, 'loop.part'), fetch, bearer: 'tok-9', freeBytes: async () => 1e12 });
    expect(seen[0]!.auth).toBe('Bearer tok-9');
    expect(seen[1]!.auth).toBeUndefined();
  });

  it('refuses a redirect with an explicit port, and one the caller does not allow', async () => {
    await expect(
      downloadResumable({
        url: API_URL,
        partPath: path.join(tmp, 'port.part'),
        bearer: 't',
        fetch: async () => new Response(null, { status: 302, headers: { Location: 'https://storage.example.net:8443/x.zip' } }),
      }),
    ).rejects.toMatchObject({ kind: 'refused' });
    await expect(
      downloadResumable({
        url: API_URL,
        partPath: path.join(tmp, 'allow.part'),
        bearer: 't',
        allowRedirect: (u) => bulkHostAllowed(u.hostname),
        fetch: async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example.net/x.zip' } }),
      }),
    ).rejects.toMatchObject({ kind: 'refused' });
    expect(bulkHostAllowed('caselist-files.s3.us-east-005.backblazeb2.com')).toBe(true);
    expect(bulkHostAllowed('other-bucket.s3.us-east-005.backblazeb2.com')).toBe(false);
  });

  it('asks to sign in again on 401', async () => {
    await expect(
      downloadResumable({ url: API_URL, partPath: path.join(tmp, 'auth.part'), bearer: 'old', fetch: async () => new Response(null, { status: 401 }) }),
    ).rejects.toMatchObject({ kind: 'auth' });
  });

  it('stops before writing when the disk is too full, and drops an oversized partial file', async () => {
    const part = path.join(tmp, 'disk.part');
    await expect(
      downloadResumable({
        url: BULK_URL,
        partPath: part,
        freeBytes: async () => 1024,
        fetch: async () => bodyResponse(new Uint8Array(10), 200, { 'Content-Length': String(5 * 1024 ** 3) }),
      }),
    ).rejects.toMatchObject({ kind: 'disk' });
    const big = path.join(tmp, 'big.part');
    await expect(
      downloadResumable({
        url: BULK_URL,
        partPath: big,
        freeBytes: async () => 1e12,
        fetch: async () => bodyResponse(new Uint8Array(50), 200, { 'Content-Length': '20' }),
      }),
    ).rejects.toMatchObject({ kind: 'too-large' });
    expect(fs.existsSync(big)).toBe(false);
  });
});

describe('bulk download', () => {
  it('picks the newest -all- zip and trusts only the bulk path', () => {
    const list = [
      { name: 'hspolicy25-weekly-2026-12-01.zip', url: 'x' },
      { name: 'hspolicy25-all-2026-11-24.zip', url: 'old' },
      { name: BULK_NAME, url: BULK_URL },
    ];
    expect(latestAllZip(list, 'hspolicy25')).toEqual({ name: BULK_NAME, url: BULK_URL });
    expect(latestAllZip({ error: 1 }, 'hspolicy25')).toBeNull();
    expect(() => checkBulkUrl(BULK_URL, 'hspolicy25', BULK_NAME)).not.toThrow();
    for (const bad of [
      BULK_URL.replace('https:', 'http:'),
      'https://127.0.0.1/weekly/hspolicy25/' + BULK_NAME,
      'https://localhost/weekly/hspolicy25/' + BULK_NAME,
      BULK_URL + '?x=1',
      'https://a.example.com/weekly/hsld25/' + BULK_NAME,
      'https://u:p@a.example.com/weekly/hspolicy25/' + BULK_NAME,
    ]) {
      expect(() => checkBulkUrl(bad, 'hspolicy25', BULK_NAME), bad).toThrow(DownloadError);
    }
  });

  it('waits out a 429, then resumes an interrupted stream with a Range request', async () => {
    const data = new Uint8Array(5000).map((_, i) => i % 251);
    const part = path.join(tmp, 'dl.part');
    const calls: Array<Record<string, string>> = [];
    const sleeps: number[] = [];
    let n = 0;
    const fetch: FetchLike = async (_url, init) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      calls.push(h);
      expect((init as RequestInit).credentials).toBe('omit');
      expect(h['Authorization']).toBeUndefined();
      n++;
      if (n === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '7' } });
      if (n === 2) return bodyResponse(data, 200, { 'Content-Length': '5000', ETag: '"v1"' }, 1800);
      const from = Number(/bytes=(\d+)-/.exec(h['Range'] ?? '')![1]);
      return bodyResponse(data.slice(from), 206, { 'Content-Range': `bytes ${from}-4999/5000`, ETag: '"v1"' });
    };
    const total = await downloadResumable({ url: BULK_URL, partPath: part, fetch, sleep: async (ms) => void sleeps.push(ms) });
    expect(total).toBe(5000);
    expect(sleeps[0]).toBe(7000);
    expect(calls[2]!['Range']).toBe('bytes=1800-');
    expect(calls[2]!['If-Range']).toBe('"v1"');
    expect(new Uint8Array(fs.readFileSync(part))).toEqual(data);
  });

  it('turns a failed write into a download error instead of a crash', async () => {
    // The partial file's place is taken by a folder, so writing fails.
    const part = path.join(tmp, 'blocked.part');
    fs.mkdirSync(part);
    const data = new Uint8Array(100).fill(1);
    await expect(
      downloadResumable({ url: BULK_URL, partPath: part, sleep: async () => {}, fetch: async () => bodyResponse(data, 200, { 'Content-Length': '100' }) }),
    ).rejects.toBeInstanceOf(DownloadError);
    expect(() => checkBulkUrl('https://localhost./weekly/hspolicy25/' + BULK_NAME, 'hspolicy25', BULK_NAME)).toThrow(DownloadError);
  });

  it('says the file is gone on 404 and gives up after repeated 429s', async () => {
    const part = path.join(tmp, 'gone.part');
    await expect(
      downloadResumable({ url: BULK_URL, partPath: part, fetch: async () => new Response(null, { status: 404 }), sleep: async () => {} }),
    ).rejects.toMatchObject({ kind: 'gone' });
    await expect(
      downloadResumable({ url: BULK_URL, partPath: part, maxAttempts: 3, fetch: async () => new Response(null, { status: 429 }), sleep: async () => {} }),
    ).rejects.toMatchObject({ kind: 'refused' });
  });

  it('downloads a bulk zip into the library and indexes it; a damaged zip is an error; an expired link asks for Update', async () => {
    const good = zipSync({
      'hspolicy25/Example High/Smith-Jones/aff.docx': await docxOf([{ tag: 'Caselist tariffs card', ...FULL, body: TARIFF_BODY, marked: 'underline' }]),
    });
    let serve: 'good' | 'corrupt' | 'gone' = 'good';
    const fetch: FetchLike = async () => {
      if (serve === 'gone') return new Response(null, { status: 403 });
      const bytes = serve === 'good' ? good : new Uint8Array(3000).fill(9);
      return bodyResponse(bytes, 200, { 'Content-Length': String(bytes.byteLength) });
    };
    const core = makeCore(path.join(tmp, 'dl'), { fetch });
    expect((await core.download({ caselist: 'hspolicy25', name: BULK_NAME, url: BULK_URL })).started).toBe(true);
    await core.idle();
    let src = core.status().sources[0]!;
    expect(src.status).toBe('done');
    expect(src.kind).toBe('caselist');
    const res = await ask(core, 'caselist tariffs');
    expect(res.total).toBe(1);
    expect(res.hits[0]!.source).toContain('hspolicy25');
    // Same file again: nothing to do.
    expect((await core.download({ caselist: 'hspolicy25', name: BULK_NAME, url: BULK_URL })).started).toBe(false);

    // A newer file that arrives damaged.
    serve = 'corrupt';
    const next = 'hspolicy25-all-2026-12-08.zip';
    await core.download({ caselist: 'hspolicy25', name: next, url: BULK_URL.replace(BULK_NAME, next) });
    await core.idle();
    src = core.status().sources.find((s) => s.fileName === next)!;
    expect(src.status).toBe('error');
    expect(src.error).toMatch(/damaged/);
    // The good copy is still searchable.
    expect((await ask(core, 'caselist tariffs')).total).toBe(1);

    // The link expired before the retry.
    serve = 'gone';
    await core.download({ caselist: 'hspolicy25', name: next, url: BULK_URL.replace(BULK_NAME, next) });
    await core.idle();
    expect(core.status().sources.find((s) => s.fileName === next)!.status).toBe('needs-update');

    // A link outside the bulk path is refused before any request.
    await expect(core.download({ caselist: 'hspolicy25', name: next, url: 'https://evil.example.com/x.zip' })).rejects.toBeInstanceOf(DownloadError);
  });
});

describe('markedPreview', () => {
  it('keeps highlight and underline as markers the Cards tab reads', () => {
    const p = markedPreview(cardNode({ tag: 'T', short: "Quill '23", body: 'Zorbium cuts emissions fast', marked: 'highlight' }));
    expect(p).toBe('==<u>Zorbium</u>== <u>cuts emissions fast</u>');
  });

  it("splits marker-like characters in the card's own text", () => {
    const p = markedPreview(cardNode({ tag: 'T', body: 'a == b ** c <u>d</u>' }));
    expect(p).not.toContain('==');
    expect(p).not.toContain('**');
    expect(p).not.toMatch(/<\/?u>/);
  });

  it('caps the text length', () => {
    const p = markedPreview(cardNode({ tag: 'T', body: 'word '.repeat(400).trim() }), 50);
    expect(p.length).toBeLessThanOrEqual(50);
    expect(p.endsWith('…')).toBe(true);
  });
});
