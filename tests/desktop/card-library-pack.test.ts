/**
 * Card library packs (apps/desktop/src/card-library/pack.ts, drive.ts and
 * the pack parts of core.ts): export then import with no source zips
 * (marks, team counts, labels kept), manifest / checksum / layout checks,
 * bomb and traversal packs, a newer pack replacing an older one, Google
 * Drive link parsing, the Drive confirm page, host pinning on redirects
 * and the download checksum. Every docx, zip and pack is invented here;
 * nothing goes online (fetch is mocked).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { zipSync, type Zippable } from 'fflate';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { toDocx } from '../../src/export/index.js';
import { cardJsonAt, exportCardsAt, extractLibraryCards } from '../../apps/desktop/src/card-library/extract.js';
import { createCardLibraryCore, parseBuiltInPack, type CardLibraryCore } from '../../apps/desktop/src/card-library/core.js';
import { PackFile, PackError, PackWriter, fileSha256, type PackCardMeta } from '../../apps/desktop/src/card-library/pack.js';
import { DRIVE_FAILED, driveConfirmUrl, driveDownloadUrl, driveFileId, driveHostAllowed } from '../../apps/desktop/src/card-library/drive.js';
import type { FetchLike } from '../../apps/desktop/src/card-library/download.js';
import { DEFAULT_ZIP_LIMITS, ZIP_METHOD_ZSTD, ZipFile, readZipDirectory } from '../../apps/desktop/src/card-library/zip-reader.js';
import { SIG_K } from '../../apps/desktop/src/card-library/near-dup.js';

// ── fixtures ──────────────────────────────────────────────────────────────

const u = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create()]);
const hl = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create(), schema.marks['highlight']!.create({ color: 'cyan' })]);
const plain = (t: string) => schema.text(t);

interface CardSpec {
  tag: string;
  short?: string;
  rest?: string;
  body: string;
  marked?: 'none' | 'underline' | 'highlight';
}

function cardNode(c: CardSpec): PMNode {
  const citeKids: PMNode[] = [];
  if (c.short) citeKids.push(schema.text(c.short, [schema.marks['cite_mark']!.create()]));
  if (c.rest) citeKids.push(plain(c.rest));
  const words = c.body.split(' ');
  const bodyKids =
    c.marked === 'highlight' ? [hl(words[0]!), u(' ' + words.slice(1).join(' '))] : c.marked === 'underline' ? [u(c.body)] : [plain(c.body)];
  return schema.nodes['card']!.createChecked(null, [
    schema.nodes['tag']!.create({ id: newHeadingId() }, plain(c.tag)),
    schema.nodes['cite_paragraph']!.create(null, citeKids),
    schema.nodes['card_body']!.create(null, bodyKids),
  ]);
}

const docxOf = (cards: CardSpec[]): Promise<Uint8Array> => toDocx(schema.node('doc', null, cards.map(cardNode)));

const FULL = { short: 'Smith 24', rest: ', Jane Smith, professor of economics at Example University, "Tariffs and Trade", Example Review, 3-4-2024, https://example.org/t' };
const FULL2 = { short: 'Lee 25', rest: ', Kim Lee, senior fellow at the Example Institute, "Oil and Straits", Example Quarterly, 1-2-2025' };
const TARIFF_BODY = 'Tariffs raise consumer prices and slow growth across every sector of the economy for years';
const SHIP_BODY = 'Shipping lanes in the strait carry a fifth of world oil and any closure spikes prices';
const SOLAR_BODY = 'Solar panel costs fell ninety percent in a decade which makes new coal plants uneconomic everywhere';

let tmp: string;
let cores: CardLibraryCore[];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cardpack-'));
  cores = [];
});

afterEach(async () => {
  for (const c of cores) await c.close().catch(() => {});
  // Windows can briefly hold a just-closed file: retry instead of failing.
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function writeZip(name: string, files: Zippable): string {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, zipSync(files, { level: 1 }));
  return p;
}

function makeCore(dataDir: string, extra: Partial<Parameters<typeof createCardLibraryCore>[0]> = {}): CardLibraryCore {
  const core = createCardLibraryCore({
    dataDir,
    extract: extractLibraryCards,
    cardJson: cardJsonAt,
    exportCards: exportCardsAt,
    concurrency: 2,
    flushRows: 3,
    flushDelayMs: 10,
    retireDelayMs: 0,
    sleep: async () => {},
    freeBytes: async () => 1024 ** 4,
    ...extra,
  });
  cores.push(core);
  return core;
}

let qid = 1;
const ask = (core: CardLibraryCore, query: string) => core.query('s', { qid: qid++, query, limit: 50, all: true });

function marksIn(json: unknown): Set<string> {
  const out = new Set<string>();
  schema.nodeFromJSON(json).descendants((n) => {
    n.marks.forEach((m: Mark) => out.add(m.type.name));
  });
  return out;
}

function idsIn(json: unknown): string[] {
  const out: string[] = [];
  schema.nodeFromJSON(json).descendants((n) => {
    if (typeof n.attrs['id'] === 'string') out.push(n.attrs['id'] as string);
  });
  return out;
}

/** A library of 3 distinct cards; the tariff card is cut by 3 teams. */
async function buildLibrary(dataDir: string): Promise<CardLibraryCore> {
  const z24 = writeZip('openev-2024.zip', {
    'Camp/TeamOld/neg.docx': await docxOf([{ tag: 'Tariffs bad', short: 'Smith 24', body: TARIFF_BODY, marked: 'none' }]),
  });
  const z25 = writeZip('openev-2025.zip', {
    'Camp/TeamA/aff.docx': await docxOf([{ tag: 'Tariffs hurt growth', ...FULL, body: TARIFF_BODY, marked: 'underline' }]),
    'Camp/TeamB/aff.docx': await docxOf([
      { tag: 'Tariffs crush the economy', ...FULL, body: TARIFF_BODY, marked: 'highlight' },
      { tag: 'Strait closure spikes oil', ...FULL2, body: SHIP_BODY, marked: 'underline' },
    ]),
    'Camp/TeamC/neg.docx': await docxOf([{ tag: 'Solar beats coal', ...FULL2, body: SOLAR_BODY, marked: 'highlight' }]),
  });
  const core = makeCore(dataDir);
  expect(await core.addPaths([z24, z25])).toEqual({ added: 2, errors: [] });
  await core.idle();
  return core;
}

async function exportTo(core: CardLibraryCore, file: string) {
  const r = await core.exportPack(file);
  expect(r).toEqual({ started: true });
  await core.exportIdle();
  const e = core.status().export!;
  expect(e.error).toBeUndefined();
  expect(e.state).toBe('done');
  return e;
}

// A hand-made pack: stored entries (so the checksum is over the raw bytes).
interface Craft {
  cards?: PackCardMeta[];
  bodies?: unknown[];
  manifest?: Record<string, unknown>;
  extra?: Zippable;
  teams?: Uint8Array;
  sha?: string;
}

const META: PackCardMeta = { t: 'Crafted tag', c: 'Doe 23, a cite', s: 'Doe 23', p: 'preview', hi: 1, lo: 2, w: 10, tw: 2, m: 0, f: 0, y: 2023, o: 'Somewhere' };
const BODY = cardNode({ tag: 'Crafted tag', short: 'Doe 23', body: 'Crafted body text for a crafted card', marked: 'underline' }).toJSON();

function craftPack(name: string, c: Craft = {}): string {
  const cards = c.cards ?? [META];
  const meta = Buffer.from(JSON.stringify(cards));
  const body = Buffer.from(JSON.stringify(c.bodies ?? cards.map(() => BODY)));
  const teams = c.teams ?? new Uint8Array(cards.length * 2).map((_, i) => (i % 2 === 0 ? 1 : 0));
  const sha = c.sha ?? crypto.createHash('sha256').update(meta).update(body).update(teams).digest('hex');
  const manifest = { format: 'cardmirror-card-pack', version: 1, cards: cards.length, chunks: 1, chunkCards: 256, created: '2026-12-01T00:00:00.000Z', sha256: sha, ...c.manifest };
  const files: Zippable = {
    'meta/000000.json': new Uint8Array(meta),
    'body/000000.json': new Uint8Array(body),
    'teams.bin': teams,
    'manifest.json': new Uint8Array(Buffer.from(JSON.stringify(manifest))),
    ...c.extra,
  };
  const p = path.join(tmp, name);
  fs.writeFileSync(p, zipSync(files, { level: 0 }));
  return p;
}

async function importError(file: string): Promise<string> {
  const core = makeCore(path.join(tmp, `data-${path.basename(file)}`));
  expect((await core.addPaths([file])).added).toBe(1);
  await core.idle();
  const s = core.status().sources[0]!;
  expect(s.status).toBe('error');
  // A refused pack is not kept.
  expect(fs.readdirSync(path.join(tmp, `data-${path.basename(file)}`, 'card-library', 'sources', String(s.id)))).toEqual([]);
  return s.error ?? '';
}

// ── export / import ─────────────────────────────────────────────────────

describe('library pack: export then import', () => {
  it('a friend with no source zips gets every card, its marks, team counts and labels', async () => {
    const a = await buildLibrary(path.join(tmp, 'owner'));
    const stA = a.status();
    expect(stA.unique).toBe(3);
    const hitA = (await ask(a, 'tariffs')).hits.find((h) => h.tagRaw === 'Tariffs crush the economy')!;
    expect(hitA.teams).toBe(3);

    const file = path.join(tmp, 'out', 'CardMirror-library-2026-12-09.cmpack');
    fs.mkdirSync(path.dirname(file));
    const e = await exportTo(a, file);
    expect(e.cards).toBe(3);
    expect(e.skipped).toBe(0);
    expect(fs.existsSync(`${file}.part`)).toBe(false);
    // The sidecar has what card-pack.json needs, the link left blank.
    const side = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'CardMirror-library-2026-12-09.card-pack.json'), 'utf8'));
    expect(side).toEqual({ url: '', sizeBytes: fs.statSync(file).size, cards: 3, sha256: await fileSha256(file) });
    expect(e.sha256).toBe(side.sha256);

    // The manifest checks out.
    const pack = await PackFile.open(file, { verify: true });
    expect(pack.manifest).toMatchObject({ format: 'cardmirror-card-pack', version: 3, cards: 3, chunks: 1 });
    const metas = await pack.meta(0);
    const tariff = metas.find((m) => m.t === 'Tariffs crush the economy')!;
    expect(tariff.q).toBe(hitA.quality);
    expect(tariff.ct).toBe('Tariffs crush the economy.');
    expect(tariff.cc).toContain('Smith');
    expect(tariff.cc).not.toContain('[Qualifications]');
    expect(tariff.sg).toMatch(/^[0-9a-f]{96}$/);
    expect(tariff.cf?.a[0]?.n).toBe('Jane Smith');
    expect([...(await pack.teams())].sort()).toEqual([1, 1, 3]);
    await pack.close();

    // The source zips are gone before the friend imports.
    for (const z of ['openev-2024.zip', 'openev-2025.zip']) fs.rmSync(path.join(tmp, z));
    await a.close();
    fs.rmSync(path.join(tmp, 'owner'), { recursive: true, force: true });

    const b = makeCore(path.join(tmp, 'friend'));
    expect(await b.addPaths([file])).toEqual({ added: 1, errors: [] });
    await b.idle();
    const stB = b.status();
    expect(stB.sources).toHaveLength(1);
    expect(stB.sources[0]).toMatchObject({ kind: 'pack', label: 'Shared library pack', status: 'done', cards: 3 });
    expect(stB.sources[0]!.created).toBeTruthy();
    expect(stB.unique).toBe(3);

    const res = await ask(b, 'tariffs');
    const hit = res.hits.find((h) => h.tagRaw === 'Tariffs crush the economy')!;
    expect(hit).toBeTruthy();
    expect(hit.teams).toBe(3);
    // Version 2: the score, cleaned tag and cite come along.
    expect(hit.quality).toBe(hitA.quality);
    expect(hit.quality).toBeGreaterThan(0);
    expect(hit.tag).toBe(hitA.tag);
    expect(hit.citeFields).toEqual(hitA.citeFields);
    expect(hit.highlighted).toBe(true);
    expect(hit.season).toBe(2025);
    expect(hit.shortCite).toBe('Smith 24');
    expect(hit.cite).toBe(hitA.cite);
    expect(hit.preview).toBe(hitA.preview);
    expect(hit.source).toBe(hitA.source);

    // Insert reads the pack: tag, cite and body with every mark.
    const card = await b.card(hit.id, hit.tag);
    expect(card.error).toBeUndefined();
    const node = schema.nodeFromJSON(card.json);
    node.check();
    expect(node.textContent).toContain(TARIFF_BODY.split(' ').slice(1).join(' '));
    expect(marksIn(card.json)).toEqual(new Set(['highlight', 'underline_mark', 'cite_mark']));
    // Fresh heading ids each time.
    const again = await b.card(hit.id, hit.tag);
    const ids1 = idsIn(card.json);
    expect(ids1.length).toBeGreaterThan(0);
    expect(ids1.every((x) => x.length > 0)).toBe(true);
    expect(idsIn(again.json).some((x) => ids1.includes(x))).toBe(false);

    const solar = (await ask(b, 'solar')).hits[0]!;
    expect(solar.teams).toBe(1);
    expect(marksIn((await b.card(solar.id, solar.tag)).json).has('highlight')).toBe(true);

    // The friend can export again (from the pack itself), same cards.
    const file2 = path.join(tmp, 'out', 'again.cmpack');
    const e2 = await exportTo(b, file2);
    expect(e2.cards).toBe(3);
    const p2 = await PackFile.open(file2, { verify: true });
    expect([...(await p2.teams())].sort()).toEqual([1, 1, 3]);
    await p2.close();
  });

  it('export is cancellable and leaves no file', async () => {
    const a = await buildLibrary(path.join(tmp, 'owner'));
    const file = path.join(tmp, 'cancel.cmpack');
    expect(await a.exportPack(file)).toEqual({ started: true });
    a.cancelExport();
    await a.exportIdle();
    expect(a.status().export!.state).toBe('cancelled');
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(`${file}.part`)).toBe(false);
  });

  it('refuses a save path inside the library or not ending .cmpack', async () => {
    const dir = path.join(tmp, 'owner');
    const a = await buildLibrary(dir);
    expect((await a.exportPack(path.join(dir, 'card-library', 'x.cmpack'))).started).toBe(false);
    expect((await a.exportPack(path.join(tmp, 'x.zip'))).started).toBe(false);
    expect((await a.exportPack('relative.cmpack')).started).toBe(false);
  });

  it('a newer pack replaces the older one', async () => {
    const p1 = craftPack('one.cmpack', { cards: [{ ...META, t: 'Old pack card', hi: 11 }] });
    // Two different articles (the same body twice would group as near copies).
    const other = cardNode({ tag: 'Second new card', short: 'Doe 23', body: 'Entirely different words about another subject for this second card', marked: 'underline' }).toJSON();
    const p2 = craftPack('two.cmpack', { cards: [{ ...META, t: 'New pack card', hi: 22 }, { ...META, t: 'Second new card', hi: 33 }], bodies: [BODY, other] });
    const core = makeCore(path.join(tmp, 'data'));
    await core.addPaths([p1]);
    await core.idle();
    expect((await ask(core, 'old pack')).total).toBe(1);
    await core.addPaths([p2]);
    await core.idle();
    const st = core.status();
    expect(st.sources.filter((s) => s.kind === 'pack')).toHaveLength(1);
    expect(st.sources[0]!.cards).toBe(2);
    expect((await ask(core, 'old pack')).total).toBe(0);
    expect((await ask(core, 'new card')).total).toBe(2);
  });

  it('a version 2 pack from anyone but the built-in link is scored here, not as it claims', async () => {
    const forged = { ...META, t: 'Forged top card', hi: 44, q: 100, ay: 12345, sg: 'ab12'.repeat(24), hl: 999 };
    const p = craftPack('forged.cmpack', { cards: [forged], manifest: { version: 2 } });
    const core = makeCore(path.join(tmp, 'forged'));
    await core.addPaths([p]);
    await core.idle();
    expect(core.status().sources[0]!.status).toBe('done');
    const hit = (await ask(core, 'forged')).hits[0]!;
    expect(hit.quality).toBeGreaterThanOrEqual(0);
    expect(hit.quality).toBeLessThan(100);
    // BODY is underlined, not highlighted.
    expect(hit.highlighted).toBe(false);
  });

  it('many chunks compressing at once are written in order and pass the checksum', async () => {
    const file = path.join(tmp, 'ordered.cmpack');
    const w = await PackWriter.create(file, { chunkCards: 1 });
    for (let i = 0; i < 12; i++) await w.add({ ...META, t: `Card ${i}`, hi: i }, BODY, i + 1);
    const res = await w.finish();
    expect(res.manifest.chunks).toBe(12);
    const p = await PackFile.open(file, { verify: true });
    for (let i = 0; i < 12; i++) expect((await p.meta(i))[0]!.t).toBe(`Card ${i}`);
    expect([...(await p.teams())]).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    await p.close();
  });

  it('the writer goes past one chunk', async () => {
    const file = path.join(tmp, 'many.cmpack');
    const w = await PackWriter.create(file, { chunkCards: 4, level: 1 });
    for (let i = 0; i < 10; i++) await w.add({ ...META, t: `Card ${i}`, hi: i }, BODY, i + 1);
    const res = await w.finish();
    expect(res.manifest).toMatchObject({ cards: 10, chunks: 3, chunkCards: 4 });
    const p = await PackFile.open(file, { verify: true });
    expect(p.chunkSize(2)).toBe(2);
    expect((await p.meta(2)).map((m) => m.t)).toEqual(['Card 8', 'Card 9']);
    expect([...(await p.teams())]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await p.close();
  });

  it('chunks are Zstandard (zip method 93), the manifest stays deflate', async () => {
    const file = path.join(tmp, 'zstd.cmpack');
    const w = await PackWriter.create(file, { chunkCards: 4 });
    for (let i = 0; i < 9; i++) await w.add({ ...META, t: `Card ${i}`, hi: i }, BODY, 1);
    const res = await w.finish();
    expect(res.manifest.version).toBe(3);
    const dir = await readZipDirectory(file, { ...DEFAULT_ZIP_LIMITS, accept: () => true, zstd: true });
    const methods = new Map(dir.entries.map((e) => [e.name, e.method]));
    expect(methods.get('meta/000000.json')).toBe(ZIP_METHOD_ZSTD);
    expect(methods.get('body/000002.json')).toBe(ZIP_METHOD_ZSTD);
    expect(methods.get('teams.bin')).toBe(ZIP_METHOD_ZSTD);
    expect(methods.get('manifest.json')).toBe(8);
    const p = await PackFile.open(file, { verify: true });
    expect((await p.meta(2)).map((m) => m.t)).toEqual(['Card 8']);
    expect(await p.cardJson(1, 0)).toMatchObject({ type: 'card' });
    await p.close();
  });

  it('a card with oversized fields is trimmed on export, so its chunk still imports', async () => {
    const file = path.join(tmp, 'long.cmpack');
    const w = await PackWriter.create(file, { chunkCards: 4 });
    const huge: PackCardMeta = {
      ...META,
      c: 'x'.repeat(42_000),
      p: 'p'.repeat(9_000),
      q: 70,
      sg: '0'.repeat(SIG_K * 4),
      cf: { a: Array.from({ length: 25 }, () => ({ n: 'N'.repeat(300), q: 'Q'.repeat(2855) })), t: 'T'.repeat(3000), u: 'https://e.org/' + 'u'.repeat(5000) },
    };
    await w.add(huge, BODY, 1);
    await w.add({ ...META, t: 'Neighbour', hi: 9 }, BODY, 1);
    await w.finish();
    const p = await PackFile.open(file, { verify: true });
    const [a, b] = await p.meta(0);
    expect(a!.c.length).toBe(20_000);
    expect(a!.p.length).toBe(5_000);
    expect(a!.cf!.a).toHaveLength(20);
    expect(a!.cf!.a[0]).toEqual({ n: 'N'.repeat(200), q: 'Q'.repeat(2000) });
    expect(a!.cf!.t!.length).toBe(2000);
    expect(a!.cf!.u).toBeUndefined();
    expect(b!.t).toBe('Neighbour');
    await p.close();
  });

  it('a deflate pack (codec deflate) still writes and reads as version 2', async () => {
    const file = path.join(tmp, 'deflate.cmpack');
    const w = await PackWriter.create(file, { chunkCards: 4, codec: 'deflate' });
    for (let i = 0; i < 5; i++) await w.add({ ...META, hi: i }, BODY, 1);
    expect((await w.finish()).manifest.version).toBe(2);
    const dir = await readZipDirectory(file, { ...DEFAULT_ZIP_LIMITS, accept: () => true });
    expect(dir.skipped).toBe(0);
    expect(dir.entries.every((e) => e.method === 8)).toBe(true);
    const p = await PackFile.open(file, { verify: true });
    expect(p.manifest.cards).toBe(5);
    await p.close();
  });

  it('source zips do not read Zstandard entries; a pack entry may not unpack past its size', async () => {
    const file = path.join(tmp, 'zstd-src.cmpack');
    const w = await PackWriter.create(file, { chunkCards: 4 });
    await w.add(META, BODY, 1);
    await w.finish();
    // Without `zstd`, every Zstandard entry is skipped (as a source zip would).
    const plain = await readZipDirectory(file, { ...DEFAULT_ZIP_LIMITS, accept: () => true });
    expect(plain.skipped).toBe(3);
    // A lied-about size: the entry says 10 bytes but unpacks to more.
    const zip = await ZipFile.open(file, { ...DEFAULT_ZIP_LIMITS, accept: () => true, zstd: true });
    const body = zip.entries.find((e) => e.name === 'body/000000.json')!;
    await expect(zip.read({ ...body, size: 10 })).rejects.toThrow(/inflated|size/);
    await zip.close();
  });
});

// ── a library made before packs existed ────────────────────────────────

/** tests/fixtures/card-library-legacy: a userData/card-library written by
 *  the card library as it was before packs (an OpenEv zip source and an
 *  openCaselist bulk source, state.json, cards.bin, three index segments).
 *  Copied to a temp folder; the fixture itself is never changed. */
const LEGACY = path.resolve(__dirname, '../fixtures/card-library-legacy/userData');

describe('library pack: an existing library', () => {
  it('opens as it is (no rebuild, no download), searches, inserts and exports', async () => {
    const dataDir = path.join(tmp, 'legacy');
    fs.cpSync(LEGACY, dataDir, { recursive: true });
    const lib = path.join(dataDir, 'card-library');
    const zipsBefore = ['1', '2'].map((id) => fs.readFileSync(path.join(lib, 'sources', id, 'source.zip')));
    const cardsBefore = fs.readFileSync(path.join(lib, 'cards.bin'));
    const fetched: string[] = [];
    const core = makeCore(dataDir, {
      fetch: async (url) => {
        fetched.push(url);
        throw new Error('offline');
      },
    });
    await core.ready;
    await core.idle();
    const st = core.status();
    expect(st.sources.map((s) => [s.kind, s.label, s.status, s.cards])).toEqual([
      ['zip', 'OpenEv 2025', 'done', 3],
      ['caselist', 'hspolicy25', 'done', 2],
    ]);
    expect(st.cards).toBe(5);
    expect(st.unique).toBe(3);
    // Nothing was fetched. The cards were scored from the zips already on
    // disk: each record keeps its first 26 bytes (hash, place, team, size,
    // flags other than "highlighted") and gains a score in byte 27; the
    // near-copy signatures go to a new sigs.bin.
    expect(fetched).toEqual([]);
    const cardsAfter = fs.readFileSync(path.join(lib, 'cards.bin'));
    expect(cardsAfter.length).toBe(cardsBefore.length);
    for (let i = 0; i < cardsBefore.length / 32; i++) {
      expect(cardsAfter.subarray(i * 32, i * 32 + 26).equals(cardsBefore.subarray(i * 32, i * 32 + 26))).toBe(true);
      expect(cardsBefore[i * 32 + 27]).toBe(0);
      expect(cardsAfter[i * 32 + 27]).toBeGreaterThan(0);
    }
    expect(fs.statSync(path.join(lib, 'sigs.bin')).size).toBe((cardsBefore.length / 32) * 52);
    expect(st.upgrading).toBe(0);
    expect(fs.readdirSync(path.join(lib, 'index')).sort()).toEqual(['seg-1.idx', 'seg-1.rec', 'seg-2.idx', 'seg-2.rec', 'seg-3.idx', 'seg-3.rec']);

    const res = await ask(core, 'deterrence');
    expect(res.total).toBe(1);
    const hit = res.hits[0]!;
    // Two OpenEv teams and one caselist team cut it.
    expect(hit.teams).toBe(3);
    expect(hit.season).toBe(2025);
    const card = await core.card(hit.id, hit.tag);
    expect(card.error).toBeUndefined();
    expect(marksIn(card.json).has('highlight')).toBe(true);
    expect((await ask(core, 'forward forces')).hits[0]!.source).toBe('hspolicy25 · Example · DoSm');

    // Export straight from that data, then a friend imports it.
    const file = path.join(tmp, 'legacy.cmpack');
    const e = await exportTo(core, file);
    expect(e.cards).toBe(3);
    await core.close();
    ['1', '2'].forEach((id, i) => expect(fs.readFileSync(path.join(lib, 'sources', id, 'source.zip')).equals(zipsBefore[i]!)).toBe(true));

    const b = makeCore(path.join(tmp, 'friend'));
    await b.addPaths([file]);
    await b.idle();
    const again = (await ask(b, 'deterrence')).hits[0]!;
    expect(again.tag).toBe(hit.tag);
    expect(again.teams).toBe(3);
    expect(again.source).toBe(hit.source);
    expect(marksIn((await b.card(again.id, again.tag)).json).has('highlight')).toBe(true);
  });
});

// ── checks on the way in ───────────────────────────────────────────────

describe('library pack: refused on import', () => {
  it('checksum mismatch', async () => {
    expect(await importError(craftPack('badsum.cmpack', { sha: 'a'.repeat(64) }))).toMatch(/checksum does not match/);
  });

  it('manifest problems', async () => {
    expect(await importError(craftPack('v4.cmpack', { manifest: { version: 4 } }))).toMatch(/newer CardMirror/);
    expect(await importError(craftPack('v0.cmpack', { manifest: { version: 0 } }))).toMatch(/newer CardMirror|not a CardMirror|version/i);
    expect(await importError(craftPack('fmt.cmpack', { manifest: { format: 'something-else' } }))).toMatch(/not a CardMirror library pack/);
    expect(await importError(craftPack('count.cmpack', { manifest: { cards: 2 } }))).toMatch(/manifest|files its manifest lists/);
    expect(await importError(craftPack('teams.cmpack', { teams: new Uint8Array(6) }))).toMatch(/files its manifest lists/);
    // A zip with no manifest at all.
    const p = path.join(tmp, 'nomanifest.cmpack');
    fs.writeFileSync(p, zipSync({ 'teams.bin': new Uint8Array(2) }, { level: 0 }));
    expect(await importError(p)).toMatch(/no manifest/);
    // Not a zip.
    const q = path.join(tmp, 'junk.cmpack');
    fs.writeFileSync(q, 'not a zip at all, just text that goes on for a while');
    expect(await importError(q)).toMatch(/not a readable library pack/);
  });

  it('a damaged card list fails its chunk, not the app', async () => {
    const p = craftPack('badmeta.cmpack', { cards: [{ ...META, hi: -1 } as unknown as PackCardMeta] });
    const core = makeCore(path.join(tmp, 'd'));
    await core.addPaths([p]);
    await core.idle();
    const s = core.status().sources[0]!;
    expect(s.status).toBe('done');
    expect(s.filesFailed).toBe(1);
    expect(s.cards).toBe(0);
  });

  it('path traversal and unexpected entries', async () => {
    expect(await importError(craftPack('trav.cmpack', { extra: { '../evil.json': new Uint8Array(4) } }))).toMatch(/does not expect/);
    expect(await importError(craftPack('trav2.cmpack', { extra: { 'meta/../../evil.json': new Uint8Array(4) } }))).toMatch(/does not expect/);
    expect(await importError(craftPack('abs.cmpack', { extra: { 'C:/evil.json': new Uint8Array(4) } }))).toMatch(/does not expect/);
    expect(await importError(craftPack('other.cmpack', { extra: { 'readme.txt': new Uint8Array(4) } }))).toMatch(/does not expect/);
  });

  it('zip bomb: an entry far past the size cap is refused', async () => {
    // 70 MB of zeros deflates to ~70 KB; the cap per entry is 64 MB.
    const big = new Uint8Array(70 * 1024 * 1024);
    const files: Zippable = { 'meta/000000.json': [big, { level: 9 }], 'manifest.json': new Uint8Array(Buffer.from('{}')) };
    const p = path.join(tmp, 'bomb.cmpack');
    fs.writeFileSync(p, zipSync(files));
    expect(await importError(p)).toMatch(/does not expect|not a readable/);
  });

  it('entries that share data are refused', async () => {
    const p = craftPack('shared.cmpack');
    const bytes = fs.readFileSync(p);
    const cens: number[] = [];
    for (let i = 0; i + 4 <= bytes.length; i++) if (bytes.readUInt32LE(i) === 0x02014b50) cens.push(i);
    // body/ points at meta/'s data.
    bytes.writeUInt32LE(bytes.readUInt32LE(cens[0]! + 42), cens[1]! + 42);
    fs.writeFileSync(p, bytes);
    expect(await importError(p)).toMatch(/not a readable library pack/);
    await expect(PackFile.open(p)).rejects.toBeInstanceOf(PackError);
  });
});

// ── Google Drive ───────────────────────────────────────────────────────

const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz_0123-';

describe('Google Drive links', () => {
  it('takes the usual share forms', () => {
    for (const link of [
      `https://drive.google.com/file/d/${ID}/view?usp=sharing`,
      `https://drive.google.com/file/d/${ID}/view`,
      `https://drive.google.com/file/d/${ID}/edit`,
      `https://drive.google.com/file/d/${ID}`,
      `https://drive.google.com/u/0/file/d/${ID}/view?usp=drive_link`,
      `https://drive.google.com/open?id=${ID}`,
      `https://drive.google.com/uc?id=${ID}&export=download`,
      `https://drive.usercontent.google.com/download?id=${ID}&export=download`,
      `  https://DRIVE.GOOGLE.COM/file/d/${ID}/view  `,
    ]) {
      expect(driveFileId(link), link).toBe(ID);
    }
  });

  it('refuses everything else, look-alike hosts included', () => {
    for (const link of [
      `http://drive.google.com/file/d/${ID}/view`,
      `https://drive.google.com.evil.example/file/d/${ID}/view`,
      `https://evil-drive.google.com/file/d/${ID}/view`,
      `https://drive-google.com/file/d/${ID}/view`,
      `https://docs.google.com/document/d/${ID}/edit`,
      `https://user:pw@drive.google.com/file/d/${ID}/view`,
      `https://drive.google.com:8443/file/d/${ID}/view`,
      `https://drive.google.com/file/d/short/view`,
      `https://drive.google.com/file/d/${ID}%2F..%2Fx/view`,
      `https://drive.google.com/file/d/${ID}/view/extra`,
      `https://drive.google.com/open?id=${ID}<script>`,
      `https://drive.google.com/drive/folders/${ID}`,
      'not a link',
      '',
    ]) {
      expect(driveFileId(link), link).toBeNull();
    }
    expect(driveDownloadUrl(ID)).toBe(`https://drive.usercontent.google.com/download?id=${ID}&export=download&confirm=t`);
    expect(() => driveDownloadUrl('../x')).toThrow();
  });

  it('pins hosts', () => {
    expect(driveHostAllowed('https://drive.google.com/x')).toBe(true);
    expect(driveHostAllowed('https://drive.usercontent.google.com/download')).toBe(true);
    expect(driveHostAllowed('https://doc-0s-9c-docs.googleusercontent.com/docs/securesc/x')).toBe(true);
    expect(driveHostAllowed('http://doc-0s.googleusercontent.com/x')).toBe(false);
    expect(driveHostAllowed('https://googleusercontent.com/x')).toBe(false);
    expect(driveHostAllowed('https://evilgoogleusercontent.com/x')).toBe(false);
    expect(driveHostAllowed('https://googleusercontent.com.evil.example/x')).toBe(false);
    expect(driveHostAllowed('https://x.googleusercontent.com:444/x')).toBe(false);
    expect(driveHostAllowed('https://example.com/x')).toBe(false);
  });

  it('reads the confirm page form, and nothing else', () => {
    const page = (action: string, id = ID) =>
      `<html><body><form id="download-form" action="${action}" method="get"><input type="submit" value="Download anyway"/>` +
      `<input type="hidden" name="id" value="${id}"><input type="hidden" name="export" value="download">` +
      `<input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="0f1e2d3c-aaaa-bbbb-cccc-1234567890ab"></form></body></html>`;
    const url = driveConfirmUrl(page('https://drive.usercontent.google.com/download'), ID)!;
    expect(new URL(url).hostname).toBe('drive.usercontent.google.com');
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual({ id: ID, export: 'download', confirm: 't', uuid: '0f1e2d3c-aaaa-bbbb-cccc-1234567890ab' });
    expect(driveConfirmUrl(page('https://evil.example/download'), ID)).toBeNull();
    expect(driveConfirmUrl(page('https://drive.usercontent.google.com/download', `${ID}x`), ID)).toBeNull();
    expect(driveConfirmUrl('<html>Too many users have viewed or downloaded this file recently.</html>', ID)).toBeNull();
  });

  it('parses the built-in pack config', () => {
    expect(parseBuiltInPack(null)).toBeNull();
    expect(parseBuiltInPack({ url: '' })).toBeNull();
    expect(parseBuiltInPack({ url: 'https://example.com/x.cmpack' })).toBeNull();
    expect(parseBuiltInPack({ url: `https://drive.google.com/file/d/${ID}/view`, sizeBytes: 5, cards: 2, sha256: 'AB'.repeat(32) })).toEqual({
      url: `https://drive.google.com/file/d/${ID}/view`,
      sizeBytes: 5,
      cards: 2,
      sha256: 'ab'.repeat(32),
    });
    // No sha256 (or a bad one): no pack is offered, so a swapped Drive file
    // can never be installed unchecked.
    expect(parseBuiltInPack({ url: `https://drive.google.com/file/d/${ID}/view`, sizeBytes: 5, cards: 2 })).toBeNull();
    expect(parseBuiltInPack({ url: `https://drive.google.com/file/d/${ID}/view`, sha256: 'xyz' })).toBeNull();
  });
});

function fileResponse(bytes: Uint8Array, headers: Record<string, string> = {}): Response {
  return new Response(bytes as unknown as BodyInit, { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length), ...headers } });
}

const html = (body: string): Response => new Response(body, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

const CONFIRM_PAGE =
  `<form id="download-form" action="https://drive.usercontent.google.com/download" method="get">` +
  `<input type="hidden" name="id" value="${ID}"><input type="hidden" name="export" value="download">` +
  `<input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="u-123"></form>`;

describe('downloading the built-in pack', () => {
  async function setup(fetch: FetchLike, sha?: string) {
    const packFile = craftPack('shared.cmpack', { cards: [{ ...META, t: 'Shared drive card', hi: 77 }] });
    const bytes = new Uint8Array(fs.readFileSync(packFile));
    const sum = sha ?? (await fileSha256(packFile));
    const core = makeCore(path.join(tmp, 'friend'), {
      fetch: (url, init) => fetch(url, init ?? {}),
      builtInPack: { url: `https://drive.google.com/file/d/${ID}/view?usp=sharing`, sizeBytes: bytes.length, cards: 1, sha256: sum },
    });
    return { core, bytes };
  }

  it('goes through the confirm page once, then sets up the pack', async () => {
    const seen: Array<{ url: string; credentials?: string; cookie?: string }> = [];
    let bytes: Uint8Array = new Uint8Array();
    const { core, bytes: b } = await setup(async (url, init) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url, credentials: (init as RequestInit).credentials as string, cookie: h['Cookie'] });
      const q = new URL(url).searchParams;
      return q.get('uuid') ? fileResponse(bytes) : html(CONFIRM_PAGE);
    });
    bytes = b;
    expect(core.status().builtInPack).toEqual({ sizeBytes: b.length, cards: 1 });
    expect(await core.downloadPack()).toEqual({ started: true });
    await core.idle();
    const st = core.status();
    expect(st.sources[0]).toMatchObject({ kind: 'pack', status: 'done', cards: 1 });
    expect(seen).toHaveLength(2);
    expect(seen[0]!.url).toBe(driveDownloadUrl(ID));
    expect(new URL(seen[1]!.url).searchParams.get('uuid')).toBe('u-123');
    expect(seen.every((s) => s.credentials === 'omit' && !s.cookie)).toBe(true);
    expect((await ask(core, 'shared drive')).total).toBe(1);
    expect(await core.downloadPack()).toMatchObject({ started: true });
  });

  it('a second web page is a clear failure', async () => {
    const { core } = await setup(async (url) => (new URL(url).searchParams.get('uuid') ? html('<html>Quota exceeded</html>') : html(CONFIRM_PAGE)));
    await core.downloadPack();
    await core.idle();
    const s = core.status().sources[0]!;
    expect(s.status).toBe('error');
    expect(s.error).toBe(DRIVE_FAILED);
  });

  it('a 403 from Drive says the same', async () => {
    const { core } = await setup(async () => new Response(null, { status: 403 }));
    await core.downloadPack();
    await core.idle();
    expect(core.status().sources[0]!.error).toBe(DRIVE_FAILED);
  });

  it('follows redirects only to Drive hosts', async () => {
    let bytes: Uint8Array = new Uint8Array();
    const ok = await setup(async (url) =>
      url.startsWith('https://drive.usercontent.google.com/')
        ? new Response(null, { status: 302, headers: { Location: 'https://doc-0k-2s-docs.googleusercontent.com/docs/x?e=download' } })
        : fileResponse(bytes),
    );
    bytes = ok.bytes;
    await ok.core.downloadPack();
    await ok.core.idle();
    expect(ok.core.status().sources[0]!.status).toBe('done');

    const urls: string[] = [];
    const bad = makeCore(path.join(tmp, 'friend2'), {
      fetch: async (url) => {
        urls.push(url);
        return url.startsWith('https://drive.usercontent.google.com/')
          ? new Response(null, { status: 302, headers: { Location: 'https://files.evil.example/pack.cmpack' } })
          : fileResponse(bytes);
      },
      builtInPack: { url: `https://drive.google.com/open?id=${ID}`, sizeBytes: bytes.length, cards: 1, sha256: '' },
    });
    await bad.downloadPack();
    await bad.idle();
    const s = bad.status().sources[0]!;
    expect(s.status).toBe('error');
    expect(s.error).toMatch(/does not download from/);
    expect(urls.some((x) => x.includes('evil'))).toBe(false);
  });

  it('a checksum mismatch deletes the file', async () => {
    let bytes: Uint8Array = new Uint8Array();
    const { core, bytes: b } = await setup(async () => fileResponse(bytes), 'c'.repeat(64));
    bytes = b;
    await core.downloadPack();
    await core.idle();
    const s = core.status().sources[0]!;
    expect(s.status).toBe('error');
    expect(s.error).toMatch(/did not match its checksum/);
    const dir = path.join(tmp, 'friend', 'card-library', 'sources', String(s.id));
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('caps the size at the promised size plus a tenth', async () => {
    let bytes: Uint8Array = new Uint8Array();
    const { core, bytes: b } = await setup(async () => fileResponse(new Uint8Array(bytes.length * 2)));
    bytes = b;
    await core.downloadPack();
    await core.idle();
    expect(core.status().sources[0]!.error).toMatch(/larger/);
  });

  it('no link built in: no download', async () => {
    const core = makeCore(path.join(tmp, 'none'));
    expect(core.status().builtInPack).toBeUndefined();
    expect((await core.downloadPack()).started).toBe(false);
  });
});

describe('library pack: export only the cards strict mode shows', () => {
  it('skipHidden leaves out a card with no cite; the default keeps it', async () => {
    const z = writeZip('mixed.zip', {
      'Camp/TeamA/aff.docx': await docxOf([
        { tag: 'Tariffs hurt growth', ...FULL, body: TARIFF_BODY, marked: 'highlight' },
        { tag: 'Strait closure spikes oil', ...FULL2, body: SHIP_BODY, marked: 'highlight' },
        { tag: 'Uncited solar card', body: SOLAR_BODY, marked: 'highlight' },
      ]),
    });
    const core = makeCore(path.join(tmp, 'mixed'));
    await core.addPaths([z]);
    await core.idle();

    const all = await exportTo(core, path.join(tmp, 'all.cmpack'));
    expect(all.cards).toBe(3);

    const file = path.join(tmp, 'strict.cmpack');
    expect(await core.exportPack(file, { skipHidden: true })).toEqual({ started: true });
    await core.exportIdle();
    const e = core.status().export!;
    expect(e.state).toBe('done');
    expect(e.cards).toBe(2);
    const p = await PackFile.open(file, { verify: true });
    expect((await p.meta(0)).map((m) => m.t).sort()).toEqual(['Strait closure spikes oil', 'Tariffs hurt growth']);
    await p.close();
  });
});
