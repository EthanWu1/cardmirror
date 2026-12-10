// @vitest-environment jsdom
/** Cut to CardMirror extension: what the content script reads from a page
 *  (invented HTML), and the library sign-in link. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { capRange, collect, collectPage, pageFromUrl, rangeText } from '../../apps/extension/src/collect.js';
import { libraryUrl, validLibraryPrefix } from '../../apps/extension/src/library.js';
import { validateCardsPayload } from '../../apps/desktop/src/ext-bridge.js';
import { draftBody, newDraft, outgoing } from '../../apps/extension/src/panel-logic.js';

const PAGE = `<!doctype html><html><head>
<title>Grid Operators Brace for a Record Summer | The Lantern</title>
<link rel="canonical" href="/2025/grid-summer">
<meta name="citation_title" content="Grid Operators Brace for a Record Summer">
<meta name="citation_author" content="Quill, Mara">
<meta name="citation_publication_date" content="2025/04/28">
<meta name="citation_doi" content="10.5555/inv.2025.42">
<meta name="DC.creator" content="Mara Quill">
<meta property="og:site_name" content="The Lantern">
<meta name="viewport" content="width=device-width">
<meta name="csrf-token" content="secret-ish">
<script type="application/ld+json">{"@type":"NewsArticle","author":{"name":"Mara Quill"},"datePublished":"2025-04-28"}</script>
</head><body>
<nav><p>Menu item</p></nav>
<article>
<p id="p1">Para one sets the scene.</p>
<p id="p2">Para two is context.</p>
<p id="p3">Para three is <b>selected</b> from here.</p>
<p id="p4">Para four ends   the selection.</p>
<p id="p5">Para five follows.</p>
<script>var x = "not text";</script>
<p id="p6">Para six follows too.</p>
</article></body></html>`;

function load(html: string): Document {
  document.open();
  document.write(html);
  document.close();
  return document;
}

function select(doc: Document, startId: string, startOffset: number, endId: string, endOffset: number): Selection {
  const sel = doc.getSelection()!;
  const range = doc.createRange();
  range.setStart(doc.getElementById(startId)!.firstChild!, startOffset);
  const end = doc.getElementById(endId)!;
  range.setEnd(end.lastChild!, endOffset);
  sel.removeAllRanges();
  sel.addRange(range);
  return sel;
}

describe('content script collection', () => {
  it('keeps paragraph breaks and only the selected text', () => {
    const doc = load(PAGE);
    const sel = select(doc, 'p3', 5, 'p4', 'Para four ends   the selection.'.length);
    const c = collect(doc, sel, 'https://lantern.example/2025/grid-summer?utm_source=feed');
    expect(c.selection!.text).toBe('three is selected from here.\nPara four ends the selection.');
    expect(c.selection!.before).toEqual(['Para one sets the scene.', 'Para two is context.']);
    expect(c.selection!.after).toEqual(['Para five follows.', 'Para six follows too.']);
  });

  it('a selection inside one paragraph has no line breaks', () => {
    const doc = load(PAGE);
    const sel = doc.getSelection()!;
    const r = doc.createRange();
    const t = doc.getElementById('p5')!.firstChild!;
    r.setStart(t, 5);
    r.setEnd(t, 9);
    sel.removeAllRanges();
    sel.addRange(r);
    expect(rangeText(r)).toBe('five');
    expect(collect(doc, sel, 'https://lantern.example/x').selection!.after).toEqual(['Para six follows too.']);
  });

  it('reads canonical, title, citation_*, Dublin Core, og: and JSON-LD; skips other meta', () => {
    const doc = load(PAGE);
    const p = collectPage(doc, 'https://lantern.example/2025/grid-summer?utm_source=feed');
    expect(p.canonicalUrl).toBe('https://lantern.example/2025/grid-summer');
    expect(p.title).toBe('Grid Operators Brace for a Record Summer | The Lantern');
    const names = p.meta.map(([n]) => n);
    expect(names).toEqual(['citation_title', 'citation_author', 'citation_publication_date', 'citation_doi', 'DC.creator', 'og:site_name']);
    expect(p.jsonLd).toHaveLength(1);
    expect(p.isPdf).toBe(false);
    expect(p.pageNumber).toBe('');
  });

  it('no selection: page only', () => {
    const doc = load(PAGE);
    doc.getSelection()!.removeAllRanges();
    expect(collect(doc, doc.getSelection(), 'https://lantern.example/x').selection).toBeNull();
  });

  it('PDFs: the page number only when the address names it', () => {
    expect(pageFromUrl('https://journal.example/a.pdf#page=12')).toBe('12');
    expect(pageFromUrl('https://journal.example/a.pdf')).toBe('');
    const doc = load('<html><head><title>a.pdf</title></head><body></body></html>');
    const p = collectPage(doc, 'https://journal.example/a.pdf#page=3');
    expect(p.isPdf).toBe(true);
    expect(p.pageNumber).toBe('3');
  });

  it('a non-web page gives no URL (the app would refuse it)', () => {
    const doc = load(PAGE);
    expect(collectPage(doc, 'file:///C:/notes.html').url).toBe('');
  });

  it('what the extension sends passes the app’s strict schema', () => {
    const doc = load(PAGE);
    const sel = select(doc, 'p3', 0, 'p4', 4);
    const c = collect(doc, sel, 'https://lantern.example/2025/grid-summer');
    const d = newDraft({ id: 'c1', at: 0, collected: c })!;
    const out = outgoing({ ...d, tag: 'A tag', citeEdit: 'Quill 25 [edited]' });
    if ('error' in out) throw new Error(out.error);
    const v = validateCardsPayload({ target: 'inbox', page: out.page, cards: [out.card], heading: 'Grid' });
    expect(v.ok).toBe(true);
    // The raw clean-up data stays in the extension.
    expect(validateCardsPayload({ target: 'inbox', page: c.page, cards: [c.selection] }).ok).toBe(false);
  });

  it('sends raw metadata: every citation_*, dc, og, article, twitter tag in order, bylines and the bio', () => {
    const doc = load(`<!doctype html><html><head><title>T</title>
      <meta name="citation_author" content="Quill, Mara">
      <meta name="citation_author_institution" content="Lantern Institute">
      <meta name="citation_author" content="Vance, Teo">
      <meta name="citation_author_institution" content="Harbor College">
      <meta name="dc.date" content="2025-04-28">
      <meta property="article:published_time" content="2025-04-28T10:00:00Z">
      <meta name="twitter:data1" content="Mara Quill">
      <meta name="robots" content="index">
      </head><body><article>
      <p class="byline">By <a rel="author" href="/mq">Mara Quill</a> and Teo Vance</p>
      <p>Body text.</p>
      <div class="author-bio"><p>Mara Quill is a senior fellow at the Lantern Institute.</p></div>
      </article></body></html>`);
    const p = collectPage(doc, 'https://lantern.example/a');
    expect(p.meta).toEqual([
      ['citation_author', 'Quill, Mara'],
      ['citation_author_institution', 'Lantern Institute'],
      ['citation_author', 'Vance, Teo'],
      ['citation_author_institution', 'Harbor College'],
      ['dc.date', '2025-04-28'],
      ['article:published_time', '2025-04-28T10:00:00Z'],
      ['twitter:data1', 'Mara Quill'],
      ['cm:byline', 'By Mara Quill and Teo Vance'],
      ['cm:byline', 'Mara Quill'],
      ['cm:bio', 'Mara Quill is a senior fellow at the Lantern Institute.'],
    ]);
  });

  it('a page’s own cm: tags are not taken; bios are capped', () => {
    const doc = load(`<html><head><meta name="cm:byline" content="Planted"></head><body><article><p>x</p>
      <div class="author-bio">Ann Lee is a fellow. ${'word '.repeat(400)}</div></article></body></html>`);
    const p = collectPage(doc, 'https://lantern.example/e');
    expect(p.meta.filter(([, v]) => v === 'Planted')).toEqual([]);
    expect(p.meta.filter(([n]) => n === 'cm:bio').every(([, v]) => v.length <= 1500)).toBe(true);
  });

  it('with no named bio box, the last paragraphs count only when they describe a person', () => {
    const bios = (html: string): string[] => collectPage(load(html), 'https://lantern.example/b').meta.filter(([n]) => n === 'cm:bio').map(([, v]) => v);
    expect(bios('<html><body><article><p>Story text here.</p><p>Teo Vance is a reporter for the Lantern.</p></article></body></html>')).toEqual(['Teo Vance is a reporter for the Lantern.']);
    expect(bios('<html><body><article><p>Story text here.</p><p>The grid is a network.</p></article></body></html>')).toEqual([]);
  });

  it('clean-up covers only the capped selection (100k), not the whole huge range', () => {
    const para = 'Grid load rose again. '.repeat(1000); // 22,000 characters
    const doc = load(`<html><body><article>${Array.from({ length: 10 }, (_, i) => `<p id="q${i}">${para}</p>`).join('')}</article></body></html>`);
    const c = collect(doc, select(doc, 'q0', 0, 'q9', para.length), 'https://lantern.example/big');
    expect(c.selection!.text.length).toBe(100_000);
    const cleaned = c.selection!.clean.segs.map((s) => s.t).join('');
    expect(cleaned.length).toBeLessThanOrEqual(100_000 + 20);
    expect(cleaned.length).toBeGreaterThan(90_000);
    const r = doc.createRange();
    r.selectNodeContents(doc.body);
    expect(capRange(r, 10).toString()).toBe('Grid load ');
  });

  it('cleans the selection on the page and keeps the raw text', () => {
    const doc = load('<html><body><article><p id="a">Grid load rose.<sup>1</sup></p><div class="ad-slot"><p>Buy now</p></div><p id="b">Then it fell.</p></article></body></html>');
    const c = collect(doc, select(doc, 'a', 0, 'b', 13), 'https://lantern.example/d');
    expect(c.selection!.text).toBe('Grid load rose.1\nBuy now\nThen it fell.');
    expect(draftBody(newDraft({ id: 'x', at: 0, collected: c })!)).toBe('Grid load rose.\nThen it fell.');
  });
});

describe('library sign-in link', () => {
  it('puts the prefix in front of the page address', () => {
    expect(libraryUrl('https://login.proxy.library.example/login?url=', 'https://journal.example/a/42')).toBe(
      'https://login.proxy.library.example/login?url=https://journal.example/a/42',
    );
    expect(libraryUrl('https://proxy.library.example/go?target={url}', 'https://journal.example/a?b=1')).toBe(
      'https://proxy.library.example/go?target=https%3A%2F%2Fjournal.example%2Fa%3Fb%3D1',
    );
  });
  it('validates http(s) only and does not double-wrap', () => {
    expect(validLibraryPrefix('javascript:alert(1)//')).toBe(false);
    expect(validLibraryPrefix('')).toBe(false);
    expect(libraryUrl('javascript:alert(1)//', 'https://journal.example/a')).toBeNull();
    expect(libraryUrl('https://login.proxy.library.example/login?url=', 'chrome://settings')).toBeNull();
    expect(libraryUrl('https://login.proxy.library.example/login?url=', 'https://login.proxy.library.example/login?url=https://j.example/')).toBeNull();
  });
});

describe('manifest', () => {
  it('asks only for the minimal permissions and loopback hosts, no remote code', () => {
    const m = JSON.parse(readFileSync(resolve(__dirname, '../../apps/extension/static/manifest.json'), 'utf8'));
    expect(m.manifest_version).toBe(3);
    expect([...m.permissions].sort()).toEqual(['activeTab', 'contextMenus', 'scripting', 'sidePanel', 'storage']);
    expect(m.side_panel.default_path).toBe('panel.html');
    expect(m.action.default_popup).toBeUndefined();
    expect(m.host_permissions.every((h: string) => /^http:\/\/127\.0\.0\.1:\d+\/\*$/.test(h))).toBe(true);
    expect(m.content_scripts).toBeUndefined();
    expect(m.content_security_policy.extension_pages).toBe("script-src 'self'; object-src 'self'");
  });
});
