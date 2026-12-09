// @vitest-environment jsdom
/** Cut to CardMirror extension: what the content script reads from a page
 *  (invented HTML), and the library sign-in link. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { collect, collectPage, pageFromUrl, rangeText } from '../../apps/extension/src/collect.js';
import { libraryUrl, validLibraryPrefix } from '../../apps/extension/src/library.js';
import { validateCardsPayload } from '../../apps/desktop/src/ext-bridge.js';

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
    const v = validateCardsPayload({ target: 'inbox', page: c.page, cards: [c.selection] });
    expect(v.ok).toBe(true);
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
    expect([...m.permissions].sort()).toEqual(['activeTab', 'contextMenus', 'scripting', 'storage']);
    expect(m.host_permissions.every((h: string) => /^http:\/\/127\.0\.0\.1:\d+\/\*$/.test(h))).toBe(true);
    expect(m.content_scripts).toBeUndefined();
    expect(m.content_security_policy.extension_pages).toBe("script-src 'self'; object-src 'self'");
  });
});
