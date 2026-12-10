// @vitest-environment jsdom
/** Card clean-up (src/shared/card-clean.ts) on invented pages and PDF-like
 *  text, including the false positives each rule must leave alone. */
import { describe, expect, it } from 'vitest';
import {
  cleanCounts,
  cleanRange,
  cleanText,
  countLine,
  DEFAULT_CLEAN_OPTIONS,
  originalText,
  renderClean,
  viewParagraphs,
  type CleanOptions,
  type Cleaned,
} from '../../src/shared/card-clean';

function cleanHtml(html: string, opts: { isPdf?: boolean } = {}): Cleaned {
  document.body.innerHTML = `<article id="root">${html}</article>`;
  const r = document.createRange();
  r.selectNodeContents(document.getElementById('root')!);
  return cleanRange(r, opts);
}

const body = (c: Cleaned, o: Partial<CleanOptions> = {}, restored: number[] = []): string =>
  renderClean(c, { ...DEFAULT_CLEAN_OPTIONS, ...o }, new Set(restored));

const idsOf = (c: Cleaned, kind: string): number[] => [...new Set(c.segs.filter((s) => s.e?.kind === kind).map((s) => s.e!.id))];

describe('junk boxes', () => {
  it('drops ads, promos, related, newsletter, share bars, asides and overlays by name', () => {
    const c = cleanHtml(`
      <p>The grid strained all week.</p>
      <div class="ad-slot"><p>Buy Widgets Now</p></div>
      <p>Operators asked for calm.</p>
      <div id="promoBox">Try Lantern Plus for $1</div>
      <aside><p>Related: Heat waves explained</p></aside>
      <div class="newsletter-signup"><p>Get our morning email</p></div>
      <div class="share-tools">Share Tweet Email</div>
      <div role="complementary">Most popular today</div>
      <div class="cookie-banner">We use cookies</div>
      <p>Prices rose by evening.</p>`);
    expect(body(c)).toBe('The grid strained all week.\nOperators asked for calm.\nPrices rose by evening.');
    const counts = cleanCounts(c, DEFAULT_CLEAN_OPTIONS);
    expect(counts.ad).toBe(1);
    expect(counts.promo).toBe(1);
    expect(counts.newsletter).toBe(1);
    expect(counts.share).toBe(1);
    expect(counts.overlay).toBe(1);
    expect(counts.related).toBe(2);
  });

  it('drops short link-heavy boxes and "Read more" lines, and inline image credits', () => {
    const c = cleanHtml(`
      <p>First sentence stays.</p>
      <div><a href="/a">Five things about storage</a></div>
      <p>Read more: <a href="/b">Why batteries fail</a></p>
      <p>Photo: Ana Reyes / Lantern Wire</p>
      <p>Second sentence stays.</p>`);
    expect(body(c)).toBe('First sentence stays.\nSecond sentence stays.');
    expect(countLine(cleanCounts(c, DEFAULT_CLEAN_OPTIONS))).toBe('Removed: 1 related box, 1 link box, 1 image credit.');
  });

  it('false positive: an article about ads keeps its words, and names only match whole words', () => {
    const c = cleanHtml(`
      <p class="article-text">Ads now pay for most local news, and promo codes drive sales.</p>
      <p class="shadow-header loaded">Related research on sharing shows readers skim ads.</p>
      <p class="lead">Subscribers rarely click a promo.</p>`);
    expect(body(c)).toBe(originalText(c));
    expect(countLine(cleanCounts(c, DEFAULT_CLEAN_OPTIONS))).toBe('');
  });

  it('never throws away text the user selected inside one box', () => {
    document.body.innerHTML = '<aside class="related"><p id="a">Inside a related box, on purpose.</p><p id="b">Still inside.</p></aside>';
    const r = document.createRange();
    r.setStart(document.getElementById('a')!.firstChild!, 0);
    r.setEnd(document.getElementById('b')!.firstChild!, 5);
    expect(body(cleanRange(r))).toBe('Inside a related box, on purpose.\nStill');
  });

  it('a container named like junk but holding most of the selection is not junk', () => {
    const c = cleanHtml('<div class="story share-enabled"><p>Whole story one.</p><p>Whole story two.</p></div>');
    expect(body(c)).toBe('Whole story one.\nWhole story two.');
  });
});

describe('headings', () => {
  const html = `
    <p>Demand rose in March.</p>
    <h2>What comes next</h2>
    <p>Supply lagged behind.</p>
    <p><strong>A bold subhead</strong></p>
    <p>Then prices settled.</p>`;
  it('drops interrupting headings and bold one-line subheads', () => {
    const c = cleanHtml(html);
    expect(body(c)).toBe('Demand rose in March.\nSupply lagged behind.\nThen prices settled.');
    expect(cleanCounts(c, DEFAULT_CLEAN_OPTIONS).heading).toBe(2);
  });
  it('Keep headings keeps them as their own paragraphs', () => {
    expect(body(cleanHtml(html), { keepHeadings: true })).toBe(
      'Demand rose in March.\nWhat comes next\nSupply lagged behind.\nA bold subhead\nThen prices settled.',
    );
  });
  it('false positive: a bold sentence, and a selection that is only a heading', () => {
    const c = cleanHtml('<p>Intro.</p><p><b>This sentence is bold for emphasis.</b></p><p>After.</p>');
    expect(body(c)).toBe('Intro.\nThis sentence is bold for emphasis.\nAfter.');
    expect(body(cleanHtml('<h3>Only a heading</h3>'))).toBe('Only a heading');
  });

  it('false positive: bold interview questions and bold quotes stay', () => {
    const c = cleanHtml('<p><b>Why did storage win?</b></p><p>Prices fell.</p><p><b>What now!</b></p><p>More of it.</p><p><strong>“We are ready”</strong></p><p>She said.</p>');
    expect(body(c)).toBe(originalText(c));
  });
});

describe('footnotes', () => {
  it('drops sup markers, #fn links, bracket and superscript markers, and the notes at the end', () => {
    const c = cleanHtml(`
      <p>Load grew<sup>1</sup> fast.<a href="#fn2">[2]</a> Costs fell.[3] Wages too.¹</p>
      <p>1. Lantern Grid Report, 2024, p. 4.</p>
      <p>2. Reyes et al., Journal of Power, vol. 3.</p>`);
    expect(body(c)).toBe('Load grew fast. Costs fell. Wages too.');
    const counts = cleanCounts(c, DEFAULT_CLEAN_OPTIONS);
    expect(counts.footnote).toBe(4);
    expect(counts.notes).toBe(1);
    expect(body(c, { keepFootnotes: true })).toBe(originalText(c));
  });
  it('false positive: a bracket after a space, a year in brackets, a numbered list, units', () => {
    const c = cleanHtml(`
      <p>See item [3] below; the rule dates from [2019]. The room is 12 m² wide.</p>
      <p>1. Charge the battery.</p>
      <p>2. Turn the key.</p>`);
    expect(body(c)).toBe(originalText(c));
  });

  it('false positive: superscripts that are math stay; a linked one is a marker', () => {
    const c = cleanHtml(`<p>The site covers 50 km<sup>2</sup> and 3 m<sup>3</sup> of water, about 10<sup>6</sup> litres; growth is x<sup>n</sup>.</p>`);
    expect(body(c)).toBe('The site covers 50 km2 and 3 m3 of water, about 106 litres; growth is xn.');
    const linked = cleanHtml(`<p>Output rose 10<sup><a href="#fn4">4</a></sup> percent. Demand fell.<sup>5</sup></p>`);
    expect(body(linked)).toBe('Output rose 10 percent. Demand fell.');
  });

  it('false positive: a last paragraph that is a numbered point with a year is not a note', () => {
    const c = cleanText('The reasons are plain.\nFirst, prices rose.\n1. In 2020 the policy failed');
    expect(body(c)).toBe('The reasons are plain.\nFirst, prices rose.\n1. In 2020 the policy failed');
    const notes = cleanText('Demand rose sharply in the evening hours.\nOperators added storage to meet it.\n1. Quill, Grid Report, 2020.');
    expect(body(notes)).toBe('Demand rose sharply in the evening hours.\nOperators added storage to meet it.');
  });
});

describe('figures and tables', () => {
  const html = `
    <p>Before the chart.</p>
    <figure><img src="x.png" alt=""><figcaption>Figure 3: Peak load by hour <span class="credit">Lantern Data</span></figcaption></figure>
    <table><caption>Prices by region</caption><tr><td>North</td><td>12</td></tr></table>
    <p>After the chart.</p>`;
  it('Omit writes the app’s marker, keeping the source’s number', () => {
    expect(body(cleanHtml(html))).toBe('Before the chart.\n<<Figure 3 Omitted>>\n<<Table 1 Omitted>>\nAfter the chart.');
  });
  it('Include writes the caption, without the credit', () => {
    expect(body(cleanHtml(html), { figures: 'include' })).toBe('Before the chart.\nFigure 3: Peak load by hour\nPrices by region\nAfter the chart.');
  });
  it('an image-only figure still leaves its marker', () => {
    expect(body(cleanHtml('<p>A.</p><figure><img src="y.png"></figure><p>B.</p>'))).toBe('A.\n<<Figure 1 Omitted>>\nB.');
  });
});

describe('PDF-like text', () => {
  const pdf = [
    'JOURNAL OF GRID STUDIES 12',
    'The transition to storage has been slow because eco-',
    'nomic incentives favour peaking plants, and the',
    'self-',
    'driving logic of markets rewards them.[4] Operators',
    'still hesitate.',
    '',
    'A second paragraph begins here and, after the break,',
    '13',
    'JOURNAL OF GRID STUDIES 13',
    'it ends with a well-known   result.',
  ].join('\n');

  it('joins broken lines, mends split words, drops page furniture and markers, collapses spaces', () => {
    const c = cleanText(pdf);
    expect(body(c)).toBe(
      'The transition to storage has been slow because economic incentives favour peaking plants, and the self-driving logic of markets rewards them. Operators still hesitate.\nA second paragraph begins here and, after the break, it ends with a well-known result.',
    );
    const counts = cleanCounts(c, DEFAULT_CLEAN_OPTIONS);
    expect(counts.pageheader).toBe(2);
    expect(counts.pagenumber).toBe(1);
    expect(counts.hyphen).toBe(1);
    expect(counts.space).toBe(1);
    expect(counts.footnote).toBe(1);
  });

  it('false positive: a real hyphen inside a line stays, and a word written whole elsewhere decides', () => {
    expect(body(cleanText('A long-term plan matters.'))).toBe('A long-term plan matters.');
    const c = cleanText('The cross-\nborder line was drawn by the cross-border board in the long run.');
    expect(body(c)).toBe('The cross-border line was drawn by the cross-border board in the long run.');
  });

  it('false positive: compounds and common prefixes keep their hyphen across a break', () => {
    expect(body(cleanText('The plant uses state-of-\nthe-art cells in its new design today.'))).toBe('The plant uses state-of-the-art cells in its new design today.');
    expect(body(cleanText('The bank took an anti-\ninflation stance for the whole year.'))).toBe('The bank took an anti-inflation stance for the whole year.');
  });

  it('every repair can be restored one by one', () => {
    const c = cleanText(pdf);
    const hyphen = idsOf(c, 'hyphen');
    expect(body(c, {}, hyphen)).toContain('eco-\nnomic');
    const header = idsOf(c, 'pageheader');
    expect(body(c, {}, header)).toContain('JOURNAL OF GRID STUDIES 12');
    expect(body(c, { enabled: false })).toBe(originalText(c));
  });

  it('a short selection with one number is left alone', () => {
    expect(body(cleanText('Turnout was\n42'))).toBe('Turnout was\n42');
  });
});

describe('large input stays fast', () => {
  it('20,000 hyphenated line breaks finish in under 200 ms', () => {
    const text = Array.from({ length: 20_000 }, () => 'ab-\ncd').join(' ');
    const t0 = performance.now();
    const c = cleanText(text);
    const ms = performance.now() - t0;
    expect(c.segs.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(200);
  });

  it('2,000 levels of nesting clean quickly and keep the text', () => {
    const open = Array.from({ length: 2000 }, (_, i) => (i % 2 ? '<span>' : '<div>')).join('');
    const close = Array.from({ length: 2000 }, (_, i) => (i % 2 ? '</span>' : '</div>')).reverse().join('');
    // Timed against jsdom's own cost of building the same tree: jsdom itself
    // grows with depth (a fixed 1500 ms bound failed under a loaded full
    // run), while the old depth x text clean-up ran far past the build cost.
    const t0 = performance.now();
    document.body.innerHTML = `<article id="root"><p>Start.</p>${open}<b>Deep text here.</b>${close}<p>End.</p></article>`;
    const r = document.createRange();
    r.selectNodeContents(document.getElementById('root')!);
    const build = performance.now() - t0;
    const t1 = performance.now();
    const c = cleanRange(r, {});
    const ms = performance.now() - t1;
    expect(originalText(c)).toContain('Deep text here.');
    expect(ms).toBeLessThan(build * 4 + 250);
  });

  it('a junk box with a huge subtree is not read as text (only text-free rules apply)', () => {
    const big = 'Grid words. '.repeat(400);
    const c = cleanHtml(`<p>Before.</p><div class="ad-slot"><p>${big}</p></div><h2>${big}</h2><p>After.</p>`);
    // Too big to be a named junk box; a heading is still a heading.
    expect(body(c)).toContain('Grid words.');
    expect(idsOf(c, 'ad')).toEqual([]);
    expect(idsOf(c, 'heading')).toHaveLength(1);
  });
});

describe('view and counts', () => {
  it('shows every removed piece in place, and restoring one puts it back', () => {
    const c = cleanHtml('<p>Keep this.<sup>7</sup></p><div class="ad">Buy now</div><p>And this.</p>');
    const v = viewParagraphs(c, DEFAULT_CLEAN_OPTIONS);
    const removed = v.flat().filter((p) => p.edit && p.active);
    expect(removed.map((p) => p.text)).toEqual(['7', 'Buy now']);
    const ad = idsOf(c, 'ad');
    expect(body(c, {}, ad)).toBe('Keep this.\nBuy now\nAnd this.');
    expect(countLine(cleanCounts(c, DEFAULT_CLEAN_OPTIONS, new Set(ad)))).toBe('Removed: 1 footnote marker.');
  });
  it('the original text is always kept', () => {
    const c = cleanHtml('<p>One.</p><div class="ad">Ad</div>');
    expect(originalText(c)).toBe('One.\nAd');
  });
});
