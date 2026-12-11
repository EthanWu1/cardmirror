/**
 * Debatillion's own pixel sprites, drawn from text grids into SVG data
 * URLs: the highlighter buddy and one icon per tier. Each character is
 * one pixel; '.' is clear, any other letter is looked up in the palette.
 */

import type { Rarity } from './types.js';

type Palette = Record<string, string>;

function svg(rows: readonly string[], palette: Palette): string {
  const w = Math.max(...rows.map((r) => r.length));
  let body = '';
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; ) {
      const ch = row[x]!;
      let run = 1;
      while (row[x + run] === ch) run++;
      const fill = palette[ch];
      if (fill) body += `<path fill="${fill}" d="M${x} ${y}h${run}v1H${x}z"/>`;
      x += run;
    }
  });
  const markup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${rows.length}" shape-rendering="crispEdges">${body}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(markup)}`;
}

const K = '#0d0b18';
const W = '#f4ecd8';

const HIGHLIGHTER = [
  '......KKKK......',
  '.....KCCCCK.....',
  '.....KCCCCK.....',
  '.....KKKKKK.....',
  '....KYYYYYYK....',
  '....KYWYYYyK....',
  '....KYKYYKyK....',
  '....KYKYYKyK....',
  '....KYWYYYyK....',
  '....KYYKKYyK....',
  '....KYYYYYyK....',
  '....KYLLLLyK....',
  '....KKKKKKKK....',
  '.....KTTTTK.....',
  '......KTTK......',
  '.......KK.......',
];

/** The dive buddy: a pixel highlighter. */
export const BUDDY = svg(HIGHLIGHTER, { K, C: '#ff5d8f', Y: '#ffe14d', y: '#d4b21f', W: '#fffbe0', L: '#1f2a44', T: '#ffe14d' });
/** The buddy after a One in a Debatillion. */
export const BUDDY_GOLD = svg(HIGHLIGHTER, { K, C: '#ffd166', Y: '#ffd166', y: '#e0a526', W: '#fff4c2', L: '#7a4a00', T: '#fff1a8' });

const CARD = [
  '................',
  '................',
  '.KKKKKKKKKKKKKK.',
  '.KAAAAAAAAAAAAK.',
  '.KWWWWWWWWWWWWK.',
  '.KWggggggggWWWK.',
  '.KWWWWWWWWWWWWK.',
  '.KWHHHHHHHHHHWK.',
  '.KWggggggggggWK.',
  '.KWHHHHHHgWWWWK.',
  '.KWWWWWWWWWWWWK.',
  '.KWggggggWWWWWK.',
  '.KWWWWWWWWWWWWK.',
  '.KKKKKKKKKKKKKK.',
  '................',
  '................',
];

const TUB = [
  '................',
  '................',
  '.KKKKKKKKKKKKKK.',
  '.KAAAAAAAAAAAAK.',
  '.KKKKKKKKKKKKKK.',
  '..KBBBBBBBBBBK..',
  '..KBWWWWWWWWBK..',
  '..KBWgggggggBK..',
  '..KBWWWWWWWWBK..',
  '..KBBBBBBBBBBK..',
  '..KBBBBKKBBBBK..',
  '..KBBBBBBBBBBK..',
  '..KBBBBBBBBBBK..',
  '..KKKKKKKKKKKK..',
  '................',
  '................',
];

const FOLDER = [
  '................',
  '................',
  '.KKKKKK.........',
  '.KAAAAAKKKKKKKK.',
  '.KAAAAAAAAAAAAK.',
  '.KAWWWWWWWWWWAK.',
  '.KAWggggggggWAK.',
  '.KAWWWWWWWWWWAK.',
  '.KAAAAAAAAAAAAK.',
  '.KAAAAAAAAAAAAK.',
  '.KAAAAAKKAAAAAK.',
  '.KAAAAAAAAAAAAK.',
  '.KAAAAAAAAAAAAK.',
  '.KKKKKKKKKKKKKK.',
  '................',
  '................',
];

const TROPHY = [
  '................',
  '...KKKKKKKKKK...',
  '.KKKAAAAAAAAKKK.',
  '.KAKAWAAAAAAKAK.',
  '.KAKAWAAAAAAKAK.',
  '.KKKAAAAAAAAKKK.',
  '...KAAAAAAAAK...',
  '....KAAAAAAK....',
  '.....KAAAAK.....',
  '......KAAK......',
  '......KAAK......',
  '.....KKAAKK.....',
  '....KDDDDDDK....',
  '....KDDDDDDK....',
  '...KKKKKKKKKK...',
  '................',
];

/** One icon per tier: a stock card, a backfile tub, a highlighted card,
 *  a deep-cut folder and the Debatillion trophy. */
export const TIER_ICONS: Record<Rarity, string> = {
  common: svg(CARD, { K, A: '#8fa3c4', W, g: '#9a937f', H: '#9a937f' }),
  uncommon: svg(TUB, { K, A: '#4de3ff', B: '#2b6f86', W, g: '#4de3ff' }),
  rare: svg(CARD, { K, A: '#ff5252', W, g: '#9a937f', H: '#ff7b7b' }),
  deep: svg(FOLDER, { K, A: '#9d7bff', W, g: '#9d7bff' }),
  vault: svg(TROPHY, { K, A: '#ffd166', W: '#fff4c2', D: '#b8862a' }),
};
