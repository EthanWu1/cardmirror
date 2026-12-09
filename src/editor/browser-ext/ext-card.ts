/**
 * Cards from the browser extension ("Cut to CardMirror").
 *
 * The extension sends the page's head metadata (meta tags as name/content
 * pairs, JSON-LD, title, canonical URL) and what the user selected. The
 * cite comes from the same reader Card from URL uses: the metadata is laid
 * back into a small head-only HTML document and read by `extractMeta` /
 * `pageScholar`, then written by `buildCite` in the user's cite style.
 *
 * The body is exactly the selection, one paragraph per selected paragraph.
 * Nothing is cut, summarized or rewritten; no model is involved. The
 * paragraphs around the selection travel along as context the user can
 * widen the card into from the Research inbox.
 */

import type { Node as PMNode } from 'prosemirror-model';
import { extractMeta, type ArticleMeta } from '../article-extract.js';
import { pageScholar } from '../scholarly-meta.js';
import { outletFromUrl } from '../cite-fix.js';
import { buildCard, buildCite, type BuiltCite, type CiteFormatOptions } from '../card-from-url.js';
import { trimQual } from '../cite-format.js';
import { isHomepage } from './source-key.js';

/** Mirrors apps/desktop/src/ext-bridge.ts (validated there). */
export interface ExtPage {
  url: string;
  canonicalUrl: string;
  title: string;
  meta: Array<[string, string]>;
  jsonLd: string[];
  pageNumber: string;
  isPdf: boolean;
  /** Byline text found on the page (raw, for the author reader). */
  bylines?: string[];
  /** A short author-bio region near the article's end (raw). */
  authorBio?: string[];
}
/** A cite the user edited in the extension. */
export interface ExtCite {
  text: string;
  markFrom: number;
  markTo: number;
}
export interface ExtSelection {
  text: string;
  before: string[];
  after: string[];
  /** The tag the user typed. */
  tag?: string;
  /** The cite as the user edited it (else the app writes it). */
  cite?: ExtCite;
}
export interface ExtCardsPayload {
  target: 'inbox' | 'document';
  page: ExtPage;
  cards: ExtSelection[];
  /** A heading the cards go under (current document). */
  heading?: string;
}

/** A canonical URL that is only the site's front page, on an article page:
 *  some sites do that, and it would make every article look the same. */
const frontPageCanonical = (page: ExtPage): boolean => isHomepage(page.canonicalUrl) && !isHomepage(page.url);

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The page's head, rebuilt as HTML for the shared metadata reader. */
export function headHtml(page: ExtPage): string {
  const parts: string[] = ['<!doctype html><html><head>'];
  if (page.title) parts.push(`<title>${esc(page.title)}</title>`);
  if (page.canonicalUrl && !frontPageCanonical(page)) parts.push(`<link rel="canonical" href="${esc(page.canonicalUrl)}">`);
  for (const [name, content] of page.meta) {
    const attr = /^(?:og|article|book|profile|music|video):/i.test(name) ? 'property' : 'name';
    parts.push(`<meta ${attr}="${esc(name)}" content="${esc(content)}">`);
  }
  // JSON-LD stays JSON; "</" is escaped so it cannot close the script.
  for (const ld of page.jsonLd) parts.push(`<script type="application/ld+json">${ld.replace(/<\//g, '<\\/')}</script>`);
  parts.push('</head><body>');
  // The page's visible bylines and author bios, as the reader finds them on
  // a real page (it reads .byline and author-bio boxes).
  for (const b of page.bylines ?? []) parts.push(`<div class="byline">${esc(b)}</div>`);
  for (const b of page.authorBio ?? []) parts.push(`<div class="author-bio"><p>${esc(b)}</p></div>`);
  parts.push('</body></html>');
  return parts.join('');
}

export interface PageMeta {
  meta: ArticleMeta;
  doi: string;
  /** The site's name for the toast ("The Lantern", else the host). */
  site: string;
}

/** Cite fields, DOI and site name from the extension's page metadata. */
export function metaFromPage(page: ExtPage, now: Date = new Date()): PageMeta {
  const doc = new DOMParser().parseFromString(headHtml(page), 'text/html');
  const pageUrl = page.canonicalUrl && !frontPageCanonical(page) ? page.canonicalUrl : page.url;
  const meta = extractMeta(doc, pageUrl, now);
  // og:url can name the front page too: the article's own address wins.
  if (meta.url && isHomepage(meta.url) && !isHomepage(page.url)) meta.url = page.url;
  const scholar = pageScholar(doc, pageUrl);
  if (!meta.title && page.title) meta.title = page.title.trim();
  if (!meta.publication) meta.publication = outletFromUrl(page.url) ?? '';
  if (!meta.url) meta.url = pageUrl;
  if (page.pageNumber.trim()) meta.publication = withPage(meta.publication, page.pageNumber.trim());
  let host = '';
  try {
    host = new URL(page.url).hostname.replace(/^www\./, '');
  } catch {
    /* validated upstream */
  }
  const site = siteName(page) || host;
  return { meta, doi: scholar.doi, site };
}

function siteName(page: ExtPage): string {
  const og = page.meta.find(([n]) => /^og:site_name$/i.test(n));
  return og ? og[1].replace(/\s+/g, ' ').trim().slice(0, 80) : '';
}

/** The page the user is citing, after the publication: "Journal, p. 12".
 *  A page range already written there gives way to the page typed. */
export function withPage(publication: string, page: string): string {
  const p = page.replace(/^pp?\.\s*/i, '').trim();
  if (!p) return publication;
  const base = publication.replace(/,?\s*pp?\.\s*[\w–-]+\s*$/i, '').trim();
  return base ? `${base}, p. ${p}` : `p. ${p}`;
}

/** The selection's paragraphs, in order, as selected. Line breaks inside
 *  the selection separate paragraphs; nothing is merged, dropped or cut. */
export function selectionParagraphs(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((p) => p.replace(/[ \t ]+/g, ' ').trim())
    .filter((p) => p.length > 0);
}

export interface CardBuildOptions extends CiteFormatOptions {
  /** Lead the body with "<<Title>> …" (the Card from URL setting). */
  titleLine?: boolean;
}

/** The cite in the user's style. */
export function citeFor(meta: ArticleMeta, opts: CardBuildOptions): BuiltCite {
  const authors = opts.style === 'standard' ? meta.authors.map((a) => ({ ...a, qual: trimQual(a.qual, opts.format?.qualMax) })) : meta.authors;
  return buildCite({ authors, date: meta.date, title: meta.title, publication: meta.publication, url: meta.url }, opts);
}

/** A cite the user edited: the text as typed, its mark, and the URL linked
 *  only where it still stands in the text. */
export function editedCite(c: ExtCite, url: string): BuiltCite {
  const u = url.trim();
  const at = u && /^https?:\/\//i.test(u) ? c.text.indexOf(u, c.markTo) : -1;
  return { text: c.text, markFrom: c.markFrom, markTo: c.markTo, shortLength: c.markTo, urlAt: at, url: at >= 0 ? u : '' };
}

export interface CardExtras {
  tag?: string;
  cite?: ExtCite;
}

/** The card: the tag (empty unless typed), the cite in the user's style
 *  (or as the user edited it), the paragraphs. */
export function buildExtCard(meta: ArticleMeta, paragraphs: readonly string[], opts: CardBuildOptions, extras: CardExtras = {}): PMNode {
  const cite = extras.cite ? editedCite(extras.cite, meta.url) : citeFor(meta, opts);
  return buildCard(extras.tag ?? '', cite, meta.url, paragraphs, opts.titleLine ? { title: meta.title } : {});
}
