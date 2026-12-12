// @vitest-environment jsdom
/**
 * Card from URL on think-tank and government pages, with invented HTML
 * shaped like what those sites serve: a WordPress site whose author meta
 * and JSON-LD hold the login that posted the page (the real names are in
 * an "expert-author" line, next to a related-reading list naming others),
 * a Yoast graph whose isPartOf points at the WebPage, and a think-tank
 * PDF with no registry record (cover date, publisher from the host, a
 * login as the file's author).
 */
import { describe, expect, it } from 'vitest';
import { extractArticle, isLoginHandle } from '../../src/editor/article-extract.js';
import { outletFromUrl } from '../../src/editor/source-meta.js';
import { pdfCoverDate, resolvePdfBytes, type FetchResult } from '../../src/editor/card-resolve.js';
import type { PdfExtract } from '../../src/editor/pdf-text.js';

const now = new Date(2026, 11, 8);
const para = (n: number): string =>
  Array.from({ length: n }, (_, i) => `<p>Paragraph ${i + 1} of an invented analysis about pretend alliances, with enough words in it to read as body text rather than a caption or a label.</p>`).join('\n');

const WP_LOGIN_AUTHOR = `<!DOCTYPE html><html lang="en"><head>
<title>Pretend allies should pay more - Imaginary Council</title>
<meta property="og:site_name" content="Imaginary Council" />
<meta property="article:published_time" content="2024-07-03T13:42:12+00:00" />
<meta name="author" content="jdoakes" />
<link rel="canonical" href="https://www.imaginarycouncil.example/blogs/pretend-allies/" />
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[
 {"@type":"Article","@id":"https://www.imaginarycouncil.example/blogs/pretend-allies/#article",
  "isPartOf":{"@id":"https://www.imaginarycouncil.example/blogs/pretend-allies/"},
  "author":{"name":"jdoakes","@id":"https://www.imaginarycouncil.example/#/schema/person/1"},
  "headline":"Pretend allies should pay more","datePublished":"2024-07-03T13:42:12+00:00"},
 {"@type":"WebPage","@id":"https://www.imaginarycouncil.example/blogs/pretend-allies/",
  "name":"Pretend allies should pay more - Imaginary Council","isPartOf":{"@id":"https://www.imaginarycouncil.example/#website"}},
 {"@type":"WebSite","@id":"https://www.imaginarycouncil.example/#website","name":"Imaginary Council"}
]}</script>
</head><body>
<section class="ic-site-banner">
  <p class="ic-site-banner--expert-author upper"><a href="/category/blogs/pretend-allies/">Pretend Allies Blog</a></p>
  <p class="ic-site-banner--date">July 3, 2024</p>
  <h1>Pretend allies should pay more</h1>
  <p class="ic-site-banner--expert-author lower"><span>By</span> <a href="/expert/wren-halloway/">Wren Halloway</a> and <a href="/expert/odo-pemberly/">Odo J. Pemberly</a></p>
</section>
<article><div class="entry-content">${para(8)}</div></article>
<section class="ic-related-reading">
  <p class="ic-related-reading__byline"><a class="ic-related-reading__author" href="/expert/someone-else/">Someone Else</a></p>
  <p class="ic-related-reading__byline"><a class="ic-related-reading__author" href="/expert/another-person/">Another Person</a></p>
</section>
</body></html>`;

describe('think-tank pages', () => {
  it('drops a login posing as the author and reads the "By" line under the headline', () => {
    const { meta } = extractArticle(WP_LOGIN_AUTHOR, 'https://www.imaginarycouncil.example/blogs/pretend-allies/', now);
    expect(meta.authors.map((a) => a.name)).toEqual(['Wren Halloway', 'Odo J. Pemberly']);
    expect(meta.date).toEqual({ year: 2024, month: 7, day: 3 });
    expect(meta.title).toBe('Pretend allies should pay more');
    // isPartOf → WebPage → WebSite: the site's name, not "Headline - Site".
    expect(meta.publication).toBe('Imaginary Council');
  });

  it('a login is not a name; real names are', () => {
    for (const h of ['jdoakes', 'web_editor2', 'admin1', 'tcoder']) expect(isLoginHandle(h)).toBe(true);
    for (const n of ['Wren Halloway', 'Madonna', 'Odo J. Pemberly', '']) expect(isLoginHandle(n)).toBe(false);
  });

  it('a lone page with no byline keeps its author meta when it is a name', () => {
    const html = WP_LOGIN_AUTHOR.replace('content="jdoakes"', 'content="Pell Marchbank"').replace(/"author":\{"name":"jdoakes"[^}]*\},/, '').replace(/<section class="ic-site-banner">[\s\S]*?<\/section>/, '<h1>Pretend allies should pay more</h1>');
    const { meta } = extractArticle(html, 'https://www.imaginarycouncil.example/blogs/pretend-allies/', now);
    expect(meta.authors.map((a) => a.name)).toEqual(['Pell Marchbank']);
  });

  it('a one-word lowercase author with no other source stays (it may be a lowercased name)', () => {
    const html = `<html><head><meta name="author" content="madonna"><title>Pretend notes</title></head><body><article>${para(3)}</article></body></html>`;
    const { meta } = extractArticle(html, 'https://blog.example.org/notes/', now);
    // Meta "author" needs a capitalised name; JSON-LD does not.
    const ld = html.replace('</head>', '<script type="application/ld+json">{"@type":"BlogPosting","author":{"@type":"Person","name":"madonna"}}</script></head>');
    expect(meta.authors).toEqual([]);
    expect(extractArticle(ld, 'https://blog.example.org/notes/', now).meta.authors.map((a) => a.name)).toEqual(['madonna']);
    // A machine login is never an author.
    expect(extractArticle(ld.replace(/madonna/g, 'web_editor2'), 'https://blog.example.org/notes/', now).meta.authors).toEqual([]);
  });

  it('a namespaced wrapper class ("js-comments") does not hide the byline', () => {
    const html = `<html><head><title>Pretend notes</title></head><body><div class="js-comments"><article><p class="byline">By Wren Halloway</p>${para(4)}</article></div></body></html>`;
    expect(extractArticle(html, 'https://news.example.org/a/', now).meta.authors.map((a) => a.name)).toEqual(['Wren Halloway']);
  });

  it('names think tanks and agencies by their host (for their PDFs)', () => {
    expect(outletFromUrl('https://www.niskanencenter.org/wp-content/uploads/x.pdf')).toBe('Niskanen Center');
    expect(outletFromUrl('https://www.atlanticcouncil.org/wp-content/uploads/report.pdf')).toBe('Atlantic Council');
    expect(outletFromUrl('https://www.osti.gov/servlets/purl/1')).toBe('Office of Scientific and Technical Information');
    expect(outletFromUrl('https://www.gao.gov/assets/x.pdf')).toBe('Government Accountability Office');
    expect(outletFromUrl('https://www.cbo.gov/system/files/x.pdf')).toBe('Congressional Budget Office');
    expect(outletFromUrl('https://crsreports.congress.gov/product/pdf/R/R99999')).toBe('Congressional Research Service');
  });
});

describe('think-tank PDFs', () => {
  it('reads the cover date (month and year), never a bare year', () => {
    expect(pdfCoverDate('IMAGINARY COUNCIL\nPretend Deterrence\nMarch 2024\nReport No. 2031', now)).toEqual({ year: 2024, month: 3, day: null });
    expect(pdfCoverDate('Updated May 3, 2025\nPretend Programs: Background', now)).toEqual({ year: 2025, month: 5, day: 3 });
    expect(pdfCoverDate('The Pretend Act of 2019\nAn overview', now)).toBeNull();
  });

  it('cover dates: version and section numbers, document-number lines, and the last date wins', () => {
    // Version, section and numeric dates are not cover dates.
    expect(pdfCoverDate('Pretend Guidance\nVersion 3.12.2024\nSection 4/5/21', now)).toBeNull();
    expect(pdfCoverDate('Pretend Standard Rev. 10/2023\nPart 12-2021', now)).toBeNull();
    // A full ISO date with a 4-digit year counts.
    expect(pdfCoverDate('Pretend Lab Report\n2023-09-14\nPrepared for an invented office', now)).toEqual({ year: 2023, month: 9, day: 14 });
    // A date inside a document-number line belongs to that document.
    expect(pdfCoverDate('Implementing Executive Order 14028 of May 12, 2021\nPretend Agency\nFebruary 2024', now)).toEqual({ year: 2024, month: 2, day: null });
    expect(pdfCoverDate('Executive Order 14028 of May 12, 2021\nAn invented summary', now)).toBeNull();
    expect(pdfCoverDate('Public Law 117-58, November 15, 2021\nPretend Act explained', now)).toBeNull();
    // The cover names the original first and the update after it: the last one wins.
    expect(pdfCoverDate('Pretend Programs\nOriginally published January 2022\nUpdated 7 March 2024', now)).toEqual({ year: 2024, month: 3, day: 7 });
    // Day-month-year and abbreviated months.
    expect(pdfCoverDate('Pretend Brief · Sept. 9, 2025', now)).toEqual({ year: 2025, month: 9, day: 9 });
    // A year far in the future is not a date.
    expect(pdfCoverDate('Pretend Outlook to March 2090', now)).toBeNull();
  });

  it('builds the cite from the PDF when no registry knows it: cover date, host as publisher, no login author', async () => {
    const pdfText = async (): Promise<PdfExtract> => ({
      paragraphs: ['Pretend Deterrence in an Imaginary Strait', 'June 2025', 'Body text of the invented report goes on for a while and says things.'],
      unchecked: [],
      info: { title: 'Pretend Deterrence in an Imaginary Strait', author: 'jdoakes' },
      headText: 'Pretend Deterrence in an Imaginary Strait\nJune 2025\nBody text',
      pages: 12,
    });
    const fetch = async (): Promise<FetchResult> => ({ ok: false, error: 'no route' });
    const r = await resolvePdfBytes({ fetch, pdfText, now }, new Uint8Array([37, 80, 68, 70]), 'https://www.niskanencenter.org/wp-content/uploads/pretend.pdf', now);
    expect(r.article.meta.authors).toEqual([]);
    expect(r.article.meta.date).toEqual({ year: 2025, month: 6, day: null });
    expect(r.article.meta.publication).toBe('Niskanen Center');
    expect(r.article.meta.title).toBe('Pretend Deterrence in an Imaginary Strait');
  });
});
