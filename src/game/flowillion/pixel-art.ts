/**
 * Flowillion's small pixel art: one icon per rarity tier and the logo,
 * each drawn on a grid of characters and turned into an inline SVG of
 * rects. The colours come from CSS classes (flowillion.css), so the art
 * follows the theme and the tier colour without its own palette here.
 *
 * Grid characters: '.' empty, 'o' outline, 'a' the tier colour, 'd' its
 * shade, 'w' white. The logo adds 'y' pad yellow, 'r' margin red and
 * 'g' vault orange.
 */

import type { Rarity } from './types.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const CLASS: Record<string, string> = {
  o: 'px-o',
  a: 'px-a',
  d: 'px-d',
  w: 'px-w',
  y: 'px-y',
  r: 'px-r',
  g: 'px-g',
};

/** A grid of characters as an SVG, one rect per horizontal run. */
export function pixelSvg(grid: readonly string[], cls: string): SVGSVGElement {
  const h = grid.length;
  const w = Math.max(...grid.map((row) => row.length));
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', cls);
  grid.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      const ch = row[x]!;
      let end = x + 1;
      while (end < row.length && row[end] === ch) end++;
      const c = CLASS[ch];
      if (c) {
        const r = document.createElementNS(SVG_NS, 'rect');
        r.setAttribute('x', String(x));
        r.setAttribute('y', String(y));
        r.setAttribute('width', String(end - x));
        r.setAttribute('height', '1');
        r.setAttribute('class', c);
        svg.append(r);
      }
      x = end;
    }
  });
  return svg;
}

/** 12 x 12 icons, one per tier. */
export const RARITY_ICONS: Record<Rarity, readonly string[]> = {
  // Stock: a stack of cards, the top one with lines of text.
  common: [
    '............',
    '..oooooooo..',
    '..oaaaaaao..',
    '.oooooooooo.',
    '.oaaaaaaaao.',
    'oooooooooooo',
    'owwwwwwwwwwo',
    'owoooooooowo',
    'owwwwwwwwwwo',
    'owoooooowwwo',
    'owwwwwwwwwwo',
    'oooooooooooo',
  ],
  // Backfile: an evidence tub with its lid and a label.
  uncommon: [
    '............',
    '.oooooooooo.',
    'oaaaaaaaaaao',
    'oddddddddddo',
    '.oaaaaaaaao.',
    '.oawwwwwwao.',
    '.oawoooowao.',
    '.oawwwwwwao.',
    '.oaaaaaaaao.',
    '.oaaaaaaaao.',
    '.oddddddddo.',
    '..oooooooo..',
  ],
  // Rare: a four-point glint.
  rare: [
    '.....o......',
    '....oao.....',
    '....oao.....',
    '...oaaao....',
    'oooaawaaooo.',
    'oaaawwwaaao.',
    'oooaawaaooo.',
    '...oaaao....',
    '....oao.....',
    '....oao.....',
    '.....o......',
    '............',
  ],
  // Deep Cut: scissors, for the card nobody else cut.
  deep: [
    'oo.......oo.',
    'owo.....owo.',
    '.owo...owo..',
    '..owo.owo...',
    '...owowo....',
    '....owo.....',
    '...oaoao....',
    '.ooao.oaoo..',
    'oaao...oaao.',
    'oa.ao.oa.ao.',
    'oaao...oaao.',
    '.oo.....oo..',
  ],
  // Vault Find: a round vault door with its wheel.
  vault: [
    '...oooooo...',
    '.ooaaaaaaoo.',
    '.oaaaaaaaao.',
    'oaaaawwaaaao',
    'oaaaawwaaaao',
    'oaawwddwwaao',
    'oaawwddwwaao',
    'oaaaawwaaaao',
    'oaaaawwaaaao',
    '.oaaaaaaaao.',
    '.ooaaaaaaoo.',
    '...oooooo...',
  ],
};

/** 16 x 16 logo: a flow pad with an arrow heading down into the archive. */
export const LOGO: readonly string[] = [
  '.oooooooooooo...',
  '.oyryyyyyyyyo...',
  '.oyryooyoooyo...',
  '.oyryyyyyyyyo...',
  '.oyryoooyooyo...',
  '.oyryyyyyyyyo...',
  '.oyryooyoooyo...',
  '.oyryyyyyyyyooo.',
  '.oyryoooyooogggo',
  '.oyryyyyyyyogggo',
  '.oyryooyoooogggo',
  '.oyryyyyyooggggg',
  '.oyryyyyyyoggggg',
  '.ooooooooooogggo',
  '............ogo.',
  '.............o..',
];

export function rarityIcon(rarity: Rarity): SVGSVGElement {
  return pixelSvg(RARITY_ICONS[rarity], `pmd-flow-icon pmd-flow-rc-${rarity}`);
}
