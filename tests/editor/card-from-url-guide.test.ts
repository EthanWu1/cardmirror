// @vitest-environment jsdom
/**
 * Card from URL under the team formatting guide: figures leave
 * "<<Figure N Omitted>>", footnotes stay out, source paragraphs are kept
 * one for one, the optional "<<Title>>" line, and a standard cite. Invented
 * page and names.
 */
import { describe, expect, it } from 'vitest';
import { extractArticle, numberFigures, FIGURE_MARK } from '../../src/editor/article-extract.js';
import { omitFigureCaption } from '../../src/editor/article-text.js';
import { buildCard, buildCite, titleLine } from '../../src/editor/card-from-url.js';

const NOW = new Date(2026, 11, 8);

const PARA = (n: number) =>
  `Paragraph ${n} of the report explains, at some length and with several clauses, why reserve margins matter for the grid this summer.`;

const PAGE = `<!doctype html><html><head><title>Grid Report</title></head><body>
<article>
  <figure><img src="lead.jpg"><figcaption>Lead photo. (Agency)</figcaption></figure>
  <div class="article-body">
    <p>${PARA(1)}<sup>1</sup></p>
    <figure><img src="chart.png"><figcaption>Figure 1: Demand by month.</figcaption></figure>
    <p>${PARA(2)}</p>
    <figure class="chart"><svg width="10" height="10"></svg><figcaption>Reserve margins, 2020–2025</figcaption></figure>
    <figure><img src="map.png"></figure>
    <p>${PARA(3)}<sup><a href="#fn2">2</a></sup></p>
    <figure><blockquote>A pull quote is not a figure.</blockquote></figure>
    <p>${PARA(4)}</p>
  </div>
  <section class="footnotes"><ol><li id="fn1">1. A footnote that should stay out of the card.</li><li id="fn2">2. Another note.</li></ol></section>
  <figure><img src="end.png"><figcaption>Trailing graphic</figcaption></figure>
</article></body></html>`;

describe('figures and footnotes', () => {
  const { paragraphs } = extractArticle(PAGE, 'https://report.example/grid', NOW);

  it('drops figures and captions, leaving numbered notes where they stood', () => {
    expect(paragraphs).toEqual([
      PARA(1),
      '<<Figure 1 Omitted>>',
      PARA(2),
      '<<Figure 2 Omitted>>',
      '<<Figure 3 Omitted>>',
      PARA(3),
      PARA(4),
    ]);
  });

  it('keeps footnotes and their markers out by default', () => {
    for (const p of paragraphs) {
      expect(p).not.toMatch(/footnote|Another note/);
      expect(p).not.toMatch(/\.\d$/);
    }
  });

  it('a lead or trailing figure leaves no note; the numbering skips none', () => {
    expect(numberFigures([FIGURE_MARK, 'a', FIGURE_MARK, 'b', FIGURE_MARK])).toEqual(['a', '<<Figure 1 Omitted>>', 'b']);
    expect(numberFigures([FIGURE_MARK])).toEqual([]);
  });

  it('a pasted caption becomes the note with its own number; prose is untouched', () => {
    expect(omitFigureCaption('Figure 3: Reserve margins by region, 2020–2025.')).toBe('<<Figure 3 Omitted>>');
    expect(omitFigureCaption('Fig. 2. Demand curve')).toBe('<<Figure 2 Omitted>>');
    expect(omitFigureCaption('Figure 3 shows that margins fell in every region last year.')).toBe('Figure 3 shows that margins fell in every region last year.');
    expect(omitFigureCaption(PARA(1))).toBe(PARA(1));
  });
});

describe('the card', () => {
  const cite = buildCite(
    { authors: [{ name: 'Mara Quill', qual: 'Grid analyst' }], date: { year: 2025, month: 4, day: 28 }, title: 'Grid Report', publication: 'Report Weekly', url: 'https://report.example/grid' },
    { shortFormat: 'yy', dateFormat: 'mdy-dash', now: NOW, style: 'standard' },
  );

  it('keeps each source paragraph as its own paragraph and the body out of the cite', () => {
    const paras = [PARA(1), '<<Figure 1 Omitted>>', PARA(2)];
    const card = buildCard('Tag', cite, '', paras);
    expect(card.childCount).toBe(2 + paras.length);
    expect(card.child(1).type.name).toBe('cite_paragraph');
    expect(card.child(1).textContent).toBe(cite.text);
    expect(card.child(1).textContent).not.toContain('Paragraph');
    for (let i = 0; i < paras.length; i++) {
      expect(card.child(2 + i).type.name).toBe('card_body');
      expect(card.child(2 + i).textContent).toBe(paras[i]);
    }
  });

  it('no title line by default; the option adds "<<Title>> Title of Article." first', () => {
    expect(buildCard('Tag', cite, '', [PARA(1)]).child(2).textContent).toBe(PARA(1));
    const withTitle = buildCard('Tag', cite, '', [PARA(1)], { title: 'Grid Report' });
    expect(withTitle.child(2).textContent).toBe('<<Title>> Grid Report.');
    expect(withTitle.child(3).textContent).toBe(PARA(1));
    expect(titleLine('Why Margins Matter?')).toBe('<<Title>> Why Margins Matter?');
    expect(titleLine('')).toBe('');
  });
});
