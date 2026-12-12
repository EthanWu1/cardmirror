/**
 * Card library packs (apps/desktop/src/card-library/pack.ts, drive.ts and
 * core.ts exportPack / pack import / downloadPack). Pinned:
 *  - Export then Import gives back every card with its marks, with fresh
 *    heading ids, and writes the sidecar a build needs (sha256 of the file);
 *  - a pack whose checksum does not match is refused and deleted;
 *  - a card past the size cap is not inserted;
 *  - a newer imported pack replaces the older imported one, never the
 *    shared (built-in) pack;
 *  - the shared pack: no link (or no sha256, or not a Drive link) means no
 *    pack; only Google Drive's own hosts are fetched, redirects included;
 *    the whole file is checked against the built-in sha256 before it is read.
 * Every card, pack, link and checksum here is invented; fetch is a fake
 * and nothing goes online.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { zipSync, strToU8 } from 'fflate';
import type { Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { toDocx } from '../../src/export/index.js';
import { createCardLibraryCore, parseBuiltInPack, MAX_CARD_JSON_CHARS, type BuiltInPack, type CardLibraryCore } from '../../apps/desktop/src/card-library/core.js';
import { PackFile, PackWriter, markedFromRuns, runsFromMarked, type PackCardMeta } from '../../apps/desktop/src/card-library/pack.js';
import { driveConfirmUrl, driveFileId, driveHostAllowed } from '../../apps/desktop/src/card-library/drive.js';
import { PREVIEW_EMPHASIS, PREVIEW_HIGHLIGHT, PREVIEW_PARAGRAPH, PREVIEW_UNDERLINE, type CardLibraryPreview } from '../../src/editor/card-library-protocol.js';
import { libraryCardNode } from '../../src/editor/card-library-ui.js';

// ── fixtures ────────────────────────────────────────────────────────────

const u = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create()]);
const hl = (t: string) => schema.text(t, [schema.marks['underline_mark']!.create(), schema.marks['highlight']!.create({ color: 'cyan' })]);

function cardNode(tag: string, body: string): PMNode {
  const words = body.split(' ');
  return schema.nodes['card']!.createChecked(null, [
    schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(tag)),
    schema.nodes['cite_paragraph']!.create(null, [
      schema.text('Lee 24', [schema.marks['cite_mark']!.create()]),
      schema.text(', Ann Lee, professor at Example University, "Ferries", Example Review, 2024'),
    ]),
    schema.nodes['card_body']!.create(null, [hl(words.slice(0, 2).join(' ')), u(' ' + words.slice(2).join(' '))]),
  ]);
}

async function writeDocx(file: string, cards: Array<[string, string]>): Promise<string> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, await toDocx(schema.node('doc', null, cards.map(([t, b]) => cardNode(t, b)))));
  return file;
}

const HARBOUR = 'Harbour towns agreed to share the winter ferry and costs fell for every family on the route';
const RAIL = 'New rail lines raise nearby land values within five years of opening according to every study';
const WHEAT = 'Wheat yields fell sharply in the drought years and prices doubled across the region quickly';

let tmp: string;
const cores: CardLibraryCore[] = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-card-library-pack-'));
});

afterEach(async () => {
  for (const c of cores.splice(0)) await c.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function newCore(dir: string, extra: Partial<Parameters<typeof createCardLibraryCore>[0]> = {}): CardLibraryCore {
  const c = createCardLibraryCore({ dataDir: path.join(tmp, dir), checkpointFiles: 1, sleep: async () => {}, freeBytes: async () => 1e15, ...extra });
  cores.push(c);
  return c;
}

async function waitFor(c: CardLibraryCore, ok: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    await c.idle();
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Export everything in `c` to `file` and wait for it. */
async function exportTo(c: CardLibraryCore, file: string) {
  const r = await c.exportPack(file);
  expect(r).toEqual({ started: true });
  await waitFor(c, () => c.status().export?.state !== 'running', 'the export');
  return c.status().export!;
}

/** A pack with the given cards, written with PackWriter. */
async function writePack(file: string, cards: Array<{ tag: string; body: string }>): Promise<void> {
  const w = await PackWriter.create(file, { chunkCards: 2 });
  for (const [i, c] of cards.entries()) {
    const json = cardNode(c.tag, c.body).toJSON();
    const meta: PackCardMeta = { t: c.tag, c: 'Lee 24, Ann Lee', s: 'Lee 24', p: c.body.slice(0, 200), hi: i + 1, lo: 7, w: 10, tw: 3, m: 5, f: 1, y: 2024, o: 'test pack' };
    await w.add(meta, json, 1);
  }
  await w.finish();
}

// ── preview text ────────────────────────────────────────────────────────

describe('pack preview text', () => {
  it('round-trips highlight, underline, emphasis and paragraphs', () => {
    const runs: CardLibraryPreview = [
      ['Harbour towns', PREVIEW_UNDERLINE | PREVIEW_HIGHLIGHT],
      [' agreed ', 0],
      ['to share', PREVIEW_UNDERLINE],
      [' the ', 0],
      ['winter', PREVIEW_UNDERLINE | PREVIEW_EMPHASIS],
      ['', PREVIEW_PARAGRAPH],
      ['Second == paragraph', 0],
    ];
    const marked = markedFromRuns(runs);
    expect(marked).toBe('==<u>Harbour towns</u>== agreed <u>to share</u> the **<u>winter</u>**\n\nSecond =​= paragraph');
    const back = runsFromMarked(marked);
    expect(back).toEqual([
      ['Harbour towns', PREVIEW_UNDERLINE | PREVIEW_HIGHLIGHT],
      [' agreed ', 0],
      ['to share', PREVIEW_UNDERLINE],
      [' the ', 0],
      ['winter', PREVIEW_UNDERLINE | PREVIEW_EMPHASIS],
      ['', PREVIEW_PARAGRAPH],
      ['Second == paragraph', 0],
    ]);
  });
});

// ── export and import ───────────────────────────────────────────────────

describe('library pack export and import', () => {
  it('exports every distinct card and imports them back with their marks', async () => {
    const a = newCore('a');
    await writeDocx(path.join(tmp, 'files', 'Ferries.docx'), [
      ['Ferries cut harbour costs', HARBOUR],
      ['Rail lines raise land values', RAIL],
    ]);
    // The same card again in another file: exported once.
    await writeDocx(path.join(tmp, 'files', 'Copy.docx'), [['Ferries cut harbour costs', HARBOUR]]);
    await a.addPaths([path.join(tmp, 'files')]);
    await a.idle();
    expect(a.status().unique).toBe(2);

    const out = path.join(tmp, 'out', 'library.cmpack');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const ex = await exportTo(a, out);
    expect(ex.state).toBe('done');
    expect(ex.cards).toBe(2);
    expect(fs.existsSync(`${out}.part`)).toBe(false);
    // The sidecar a build needs: the whole file's sha256, its size, no link.
    const side = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'library.card-pack.json'), 'utf8')) as Record<string, unknown>;
    const sha = crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex');
    expect(side).toEqual({ url: '', sizeBytes: fs.statSync(out).size, cards: 2, sha256: sha });
    expect(ex.sha256).toBe(sha);
    // The pack itself checks out.
    const pack = await PackFile.open(out, { verify: true });
    expect(pack.manifest.cards).toBe(2);
    await pack.close();

    // A friend imports it.
    const b = newCore('b');
    const r = await b.addPaths([out]);
    expect(r).toEqual({ added: 1, errors: [] });
    await waitFor(b, () => b.status().sources[0]?.status === 'done', 'the import');
    const src = b.status().sources[0]!;
    expect(src.kind).toBe('pack');
    expect(src.cards).toBe(2);
    expect(src.created).toMatch(/^\d{4}-\d\d-\d\dT/);
    const q = await b.query('s1', { qid: 1, query: 'harbour', limit: 10 });
    expect(q.hits.map((h) => h.tag)).toEqual(['Ferries cut harbour costs']);
    const hit = q.hits[0]!;
    expect(hit.highlighted).toBe(true);
    expect(hit.preview[0]![1] & PREVIEW_HIGHLIGHT).toBeTruthy();
    expect(hit.source).toMatch(/^Library pack · files · /);
    // Insert: the card with its marks, a fresh heading id each time.
    const one = await b.card(hit.id);
    const two = await b.card(hit.id);
    const node = schema.nodeFromJSON(one.json);
    expect(node.type.name).toBe('card');
    expect(node.firstChild!.textContent).toBe('Ferries cut harbour costs');
    let highlighted = false;
    let underlined = false;
    node.descendants((n) => {
      if (n.marks.some((m) => m.type.name === 'highlight')) highlighted = true;
      if (n.marks.some((m) => m.type.name === 'underline_mark')) underlined = true;
    });
    expect(highlighted && underlined).toBe(true);
    const id1 = (one.json as { content: Array<{ attrs?: { id?: string } }> }).content[0]!.attrs!.id;
    const id2 = (two.json as { content: Array<{ attrs?: { id?: string } }> }).content[0]!.attrs!.id;
    expect(id1).toBeTruthy();
    expect(id1).not.toBe(id2);
  });

  it('refuses a pack whose checksum does not match, and deletes its copy', async () => {
    const meta = [{ t: 'Tampered', c: 'Lee 24', s: 'Lee 24', p: WHEAT, hi: 1, lo: 2, w: 10, tw: 1, m: 0, f: 1, y: 2024, o: 'x' }];
    const body = [cardNode('Tampered', WHEAT).toJSON()];
    const bytes = zipSync({
      'meta/000000.json': strToU8(JSON.stringify(meta)),
      'body/000000.json': strToU8(JSON.stringify(body)),
      'teams.bin': new Uint8Array([1, 0]),
      'manifest.json': strToU8(
        JSON.stringify({ format: 'cardmirror-card-pack', version: 1, cards: 1, chunks: 1, chunkCards: 256, created: '2026-12-01T00:00:00.000Z', sha256: '0'.repeat(64) }),
      ),
    });
    const file = path.join(tmp, 'bad.cmpack');
    fs.writeFileSync(file, bytes);
    await expect(PackFile.open(file, { verify: true })).rejects.toThrow(/checksum/);

    const c = newCore('c');
    await c.addPaths([file]);
    await waitFor(c, () => c.status().sources[0]?.status === 'error', 'the refusal');
    const s = c.status().sources[0]!;
    expect(s.error).toMatch(/checksum/);
    expect(s.cards).toBe(0);
    expect(c.status().cards).toBe(0);
    const own = path.join(tmp, 'c', 'card-library', 'sources', String(s.id), 'source.cmpack');
    expect(fs.existsSync(own)).toBe(false);
  });

  it('a pack card with a javascript: link inserts without the link', async () => {
    const file = path.join(tmp, 'links.cmpack');
    const w = await PackWriter.create(file);
    const json = cardNode('Linked ferries', HARBOUR).toJSON() as { content: Array<{ content?: Array<{ marks?: unknown[] }> }> };
    json.content[2]!.content![0]!.marks!.push({ type: 'link', attrs: { href: 'javascript:alert(1)' } });
    json.content[2]!.content![1]!.marks!.push({ type: 'link', attrs: { href: 'https://example.org/ok' } });
    await w.add({ t: 'Linked ferries', c: 'Lee 24', s: 'Lee 24', p: HARBOUR, hi: 5, lo: 5, w: 10, tw: 2, m: 5, f: 1, y: 0, o: 'x' }, json, 1);
    await w.finish();
    const c = newCore('links');
    await c.addPaths([file]);
    await waitFor(c, () => c.status().sources[0]?.status === 'done', 'the import');
    const q = await c.query('s', { qid: 1, query: 'linked', limit: 5 });
    const got = await c.card(q.hits[0]!.id);
    const node = libraryCardNode(got.json)!;
    const hrefs: string[] = [];
    node.descendants((n) => {
      for (const m of n.marks) if (m.type.name === 'link') hrefs.push(String(m.attrs['href']));
      return true;
    });
    expect(hrefs.length).toBeGreaterThan(0);
    expect(hrefs.every((h) => h === 'https://example.org/ok')).toBe(true);
    expect(node.textContent).toContain('Harbour towns');
  });

  it('does not insert a card past the size cap', async () => {
    const file = path.join(tmp, 'big.cmpack');
    const w = await PackWriter.create(file);
    const huge = 'x'.repeat(MAX_CARD_JSON_CHARS + 10);
    const json = cardNode('Huge card', 'one two three').toJSON() as { content: Array<{ type: string; content?: unknown[] }> };
    json.content[2]!.content = [{ type: 'text', text: huge }];
    await w.add({ t: 'Huge card', c: 'Lee 24', s: 'Lee 24', p: 'one two three', hi: 9, lo: 9, w: 3, tw: 2, m: 0, f: 1, y: 0, o: 'x' }, json, 1);
    await w.finish();
    const c = newCore('d');
    await c.addPaths([file]);
    await waitFor(c, () => c.status().sources[0]?.status === 'done', 'the import');
    const q = await c.query('s', { qid: 1, query: 'huge', limit: 5 });
    expect(q.hits).toHaveLength(1);
    expect(await c.card(q.hits[0]!.id)).toEqual({ json: null, error: 'That card is too large to insert.' });
  });

  it('a newer imported pack replaces the older imported one only', async () => {
    const first = path.join(tmp, 'first.cmpack');
    const second = path.join(tmp, 'second.cmpack');
    await writePack(first, [{ tag: 'Old ferries', body: HARBOUR }]);
    await writePack(second, [{ tag: 'New rail', body: RAIL }, { tag: 'New wheat', body: WHEAT }, { tag: 'New ferries', body: HARBOUR }]);
    const c = newCore('e');
    await c.addPaths([first]);
    await waitFor(c, () => c.status().sources[0]?.status === 'done', 'the first pack');
    await c.addPaths([second]);
    await waitFor(c, () => c.status().sources.length === 1 && c.status().sources[0]!.status === 'done', 'the replace');
    const s = c.status().sources[0]!;
    expect(s.cards).toBe(3);
    expect((await c.query('s', { qid: 1, query: 'old', limit: 5 })).hits).toHaveLength(0);
    expect((await c.query('s', { qid: 2, query: 'wheat', limit: 5 })).hits).toHaveLength(1);
  });
});

// ── the shared (built-in) pack ──────────────────────────────────────────

const FILE_ID = 'FAKEfileIdForTests_0123456789';
const SHARE = `https://drive.google.com/file/d/${FILE_ID}/view?usp=sharing`;

describe('built-in pack link', () => {
  it('is null without a config, without a sha256, or for a non-Drive link', () => {
    expect(parseBuiltInPack(null)).toBeNull();
    expect(parseBuiltInPack({})).toBeNull();
    expect(parseBuiltInPack({ url: SHARE, sizeBytes: 10, cards: 1, sha256: '' })).toBeNull();
    expect(parseBuiltInPack({ url: SHARE, sha256: 'abc' })).toBeNull();
    expect(parseBuiltInPack({ url: 'https://example.com/library.cmpack', sha256: 'a'.repeat(64) })).toBeNull();
    expect(parseBuiltInPack({ url: SHARE, sizeBytes: 10, cards: 1, sha256: 'A'.repeat(64) })).toEqual({ url: SHARE, sizeBytes: 10, cards: 1, sha256: 'a'.repeat(64) });
  });

  it('allows only Google Drive hosts', () => {
    expect(driveFileId(SHARE)).toBe(FILE_ID);
    expect(driveHostAllowed('https://drive.usercontent.google.com/download?id=x')).toBe(true);
    expect(driveHostAllowed('https://doc-0s-1a-docs.googleusercontent.com/docs/x')).toBe(true);
    for (const bad of [
      'http://drive.google.com/x',
      'https://drive.google.com.evil.example/x',
      'https://googleusercontent.com.evil.example/x',
      'https://evilgoogleusercontent.com/x',
      'https://drive.google.com:8443/x',
      'https://user:pw@drive.google.com/x',
      'https://example.com/x',
      'https://127.0.0.1/x',
    ]) {
      expect(driveHostAllowed(bad), bad).toBe(false);
    }
    // The confirm page can only send us back to Drive, for the same file.
    const page = `<form id="download-form" action="https://drive.usercontent.google.com/download" method="get"><input name="id" value="${FILE_ID}"><input name="export" value="download"><input name="confirm" value="t"><input name="uuid" value="u-1"></form>`;
    expect(driveConfirmUrl(page, FILE_ID)).toMatch(/^https:\/\/drive\.usercontent\.google\.com\/download\?/);
    expect(driveConfirmUrl(page.replace('drive.usercontent.google.com', 'evil.example'), FILE_ID)).toBeNull();
    expect(driveConfirmUrl(page, 'someOtherFileId_0123456789')).toBeNull();
  });

  it('a build with no link offers no shared pack', async () => {
    const c = newCore('f');
    await c.ready;
    expect(c.status().builtInPack).toBeUndefined();
    expect(await c.downloadPack()).toEqual({ started: false, note: 'This copy of CardMirror has no shared card library link.' });
  });
});

interface Call {
  url: string;
  headers: Record<string, string>;
}

function fakeFetch(answer: (url: string) => Response) {
  const calls: Call[] = [];
  const fn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, headers: { ...((init?.headers ?? {}) as Record<string, string>) } });
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return answer(url);
  };
  return { fn, calls };
}

const packResponse = (bytes: Uint8Array): Response =>
  new Response(bytes.slice().buffer as ArrayBuffer, { status: 200, headers: { 'Content-Length': String(bytes.byteLength), 'Content-Type': 'application/octet-stream' } });

describe('built-in pack download', () => {
  async function packBytes(): Promise<{ bytes: Uint8Array; built: BuiltInPack }> {
    const file = path.join(tmp, 'shared.cmpack');
    await writePack(file, [
      { tag: 'Shared ferries', body: HARBOUR },
      { tag: 'Shared rail', body: RAIL },
    ]);
    const bytes = new Uint8Array(fs.readFileSync(file));
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    return { bytes, built: { url: SHARE, sizeBytes: bytes.byteLength, cards: 2, sha256: sha } };
  }

  it('downloads from Drive, checks the sha256, then reads the pack', async () => {
    const { bytes, built } = await packBytes();
    const f = fakeFetch(() => packResponse(bytes));
    const c = newCore('g', { builtInPack: built, fetch: f.fn });
    await c.ready;
    expect(c.status().builtInPack).toEqual({ sizeBytes: built.sizeBytes, cards: 2 });
    expect(await c.downloadPack()).toEqual({ started: true });
    await waitFor(c, () => c.status().sources[0]?.status === 'done', 'the shared pack');
    const s = c.status().sources[0]!;
    expect(s.builtIn).toBe(true);
    expect(s.cards).toBe(2);
    expect(f.calls.length).toBeGreaterThan(0);
    for (const call of f.calls) {
      expect(new URL(call.url).hostname).toBe('drive.usercontent.google.com');
      expect(call.headers['Authorization']).toBeUndefined();
    }
    expect(f.calls[0]!.url).toContain(`id=${FILE_ID}`);
    expect(f.calls[0]!.url).toContain('confirm=t');
    expect((await c.query('s', { qid: 1, query: 'shared', limit: 5 })).hits).toHaveLength(2);
  });

  it('refuses a download whose sha256 does not match the built-in one', async () => {
    const { bytes, built } = await packBytes();
    const f = fakeFetch(() => packResponse(bytes));
    const c = newCore('h', { builtInPack: { ...built, sha256: 'b'.repeat(64) }, fetch: f.fn });
    await c.ready;
    expect(await c.downloadPack()).toEqual({ started: true });
    await waitFor(c, () => c.status().sources[0]?.status === 'error', 'the refusal');
    const s = c.status().sources[0]!;
    expect(s.error).toMatch(/checksum/);
    expect(c.status().cards).toBe(0);
    const dir = path.join(tmp, 'h', 'card-library', 'sources', String(s.id));
    expect(fs.existsSync(path.join(dir, 'source.cmpack'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'download.part'))).toBe(false);
  });

  it('follows a redirect to googleusercontent but refuses one to any other host', async () => {
    const { bytes, built } = await packBytes();
    const good = fakeFetch((url) =>
      new URL(url).hostname === 'drive.usercontent.google.com'
        ? new Response(null, { status: 302, headers: { Location: 'https://doc-0s-1a-docs.googleusercontent.com/docs/fake' } })
        : packResponse(bytes),
    );
    const c = newCore('i', { builtInPack: built, fetch: good.fn });
    await c.ready;
    await c.downloadPack();
    await waitFor(c, () => c.status().sources[0]?.status === 'done', 'the redirected pack');
    expect(good.calls.map((x) => new URL(x.url).hostname)).toEqual(['drive.usercontent.google.com', 'doc-0s-1a-docs.googleusercontent.com']);

    for (const target of ['https://evil.example/pack', 'https://doc-0s.googleusercontent.com:8443/x', 'https://127.0.0.1/pack', 'http://doc-0s.googleusercontent.com/x']) {
      const bad = fakeFetch((url) =>
        new URL(url).hostname === 'drive.usercontent.google.com' ? new Response(null, { status: 302, headers: { Location: target } }) : packResponse(bytes),
      );
      const d = newCore(`j${cores.length}`, { builtInPack: built, fetch: bad.fn });
      await d.ready;
      await d.downloadPack();
      await waitFor(d, () => d.status().sources[0]?.status === 'error', `the refusal of ${target}`);
      expect(bad.calls.map((x) => new URL(x.url).hostname), target).toEqual(['drive.usercontent.google.com']);
      expect(d.status().cards).toBe(0);
    }
  });

  it('a downloaded shared pack is not replaced by an imported one', async () => {
    const { bytes, built } = await packBytes();
    const f = fakeFetch(() => packResponse(bytes));
    const c = newCore('k', { builtInPack: built, fetch: f.fn });
    await c.ready;
    await c.downloadPack();
    await waitFor(c, () => c.status().sources[0]?.status === 'done', 'the shared pack');
    const mine = path.join(tmp, 'mine.cmpack');
    await writePack(mine, [{ tag: 'Friend wheat', body: WHEAT }]);
    await c.addPaths([mine]);
    await waitFor(c, () => c.status().sources.length === 2 && c.status().sources.every((s) => s.status === 'done'), 'both packs');
    expect(c.status().sources.map((s) => s.builtIn === true)).toEqual([true, false]);
  });
});
