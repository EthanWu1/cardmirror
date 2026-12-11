/**
 * Debatillion's own pixel sprites, drawn from text grids into SVG data
 * URLs: the highlighter buddy and one icon per tier. Each character is
 * one pixel; '.' is clear, any other letter is looked up in the palette.
 * Every row of a grid has the same width (checked by the tests).
 */

import type { Rarity } from './types.js';

type Palette = Record<string, string>;

export function svg(rows: readonly string[], palette: Palette): string {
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
const SHADOW = '#0d0b1866';

export const HIGHLIGHTER = [
  '.......KKKKKK.......',
  '......KCCCCCcK......',
  '......KCWCCCcK......',
  '......KCCCCCcK......',
  '.....KKKKKKKKKK.....',
  '.....KYWYYYYYyK.....',
  '.....KYWYYYYYyK.....',
  '.....KYEeYYEeyK.....',
  '.....KYEEYYEEyK.....',
  '.....KPYYYYYPyK.....',
  '.....KYYMMMYYyK.....',
  '.....KYYYMYYYyK.....',
  '.....KYWYYYYYyK.....',
  '.....KBBBBBBBbK.....',
  '.....KBbbBBBBbK.....',
  '.....KYWYYYYYyK.....',
  '.....KYWYYYYYyK.....',
  '.....KYYYYYYYyK.....',
  '.....KKKKKKKKKK.....',
  '......KyYYYYyK......',
  '.......KYYYyK.......',
  '........KTtK........',
  '........KTtK........',
  '.........KK.........',
];

const FACE = { K, E: '#0d0b18', e: '#ffffff', M: '#5a1a2a', s: SHADOW };

/** The dive buddy: a pixel highlighter with a face. */
export const BUDDY = svg(HIGHLIGHTER, { ...FACE, C: '#ff5d8f', c: '#c43a6a', W: '#fffbe0', Y: '#ffe14d', y: '#d4a81f', P: '#ff9fb0', B: '#24304a', b: '#141b2c', T: '#ffe14d', t: '#c99a1a' });
/** The buddy after a One in a Debatillion. */
export const BUDDY_GOLD = svg(HIGHLIGHTER, { ...FACE, C: '#ffd166', c: '#d49a2a', W: '#fff7cf', Y: '#ffc94a', y: '#c98a12', P: '#ffb07a', B: '#7a4a00', b: '#4a2c00', T: '#fff1a8', t: '#d4a81f' });

export const CARD = [
  '....................',
  '....................',
  '..KKKKKKKKKKKKKKKK..',
  '..KWWWWWWWWWWWWWWKs.',
  '..KWAAAAAAAAAAAAWKs.',
  '..KWWWWWWWWWWWWWWKs.',
  '..KWLLLLLLLLLLWWWKs.',
  '..KWWWWWWWWWWWWWWKs.',
  '..KWHHHHHHHHHHHHWKs.',
  '..KWWWWWWWWWWWWWWKs.',
  '..KWLLLLLLLWWWWWWKs.',
  '..KWWWWWWWWWWWWWWKs.',
  '..KWHHHHHHHHHHHWWKs.',
  '..KWWWWWWWWWWWWWWKs.',
  '..KWLLLLLLLLWWWWWKs.',
  '..KWWWWWWWWWWWWWWKs.',
  '..KKKKKKKKKKKKKKKKs.',
  '...sssssssssssssss..',
  '....................',
  '....................',
];

export const TUB = [
  '....................',
  '....................',
  '.KKKKKKKKKKKKKKKKKK.',
  '.KLWLLLLLLLLLLLLLlK.',
  '.KllllllllllllllllK.',
  '.KKKKKKKKKKKKKKKKKKs',
  '..KBWBBBBBBBBBBBbKss',
  '..KBWBBBBKKKKBBBbKs.',
  '..KBWBBBBBBBBBBBbKs.',
  '..KBWPPPPPPPPPPBbKs.',
  '..KBWPDDDDDDDDPBbKs.',
  '..KBWPPPPPPPPPPBbKs.',
  '..KBWPDDDDDPPPPBbKs.',
  '..KBWPPPPPPPPPPBbKs.',
  '..KBWBBBBBBBBBBBbKs.',
  '..KbbbbbbbbbbbbbbKs.',
  '..KKKKKKKKKKKKKKKKs.',
  '...ssssssssssssssss.',
  '....................',
  '....................',
];

export const FOLDER = [
  '....................',
  '....................',
  '.KKKKKKK............',
  '.KAWAAAAKKKKKKKKKK..',
  '.KAAAAAAAAAAAAAAAK..',
  '.KAAWWWWWWWWWWWAAKs.',
  '.KAAWLLLLLLLLLWAAKs.',
  '.KKKKKKKKKKKKKKKKKKs',
  '.KFWFFFFFFFFFFFFFfKs',
  '.KFWFFFFFFFFFFFFFfKs',
  '.KFWFFFFFFFFFFFFFfKs',
  '.KFWFFFFFKKFFFFFFfKs',
  '.KFWFFFFKSSKFFFFFfKs',
  '.KFWFFFFFKKFFFFFFfKs',
  '.KFWFFFFFFFFFFFFFfKs',
  '.KffffffffffffffffKs',
  '.KKKKKKKKKKKKKKKKKKs',
  '..sssssssssssssssss.',
  '....................',
  '....................',
];

export const TROPHY = [
  '....................',
  '....KKKKKKKKKKKK....',
  '..KKKGWGGGGGGGgKKK..',
  '.KGGKGWGGGGGGGgKGGK.',
  '.KGKKGWGGXGGGGgKKGK.',
  '.KGK.KGWGXXGGGgK.KGK',
  '.KGK.KGWXXXXGgK..KGK',
  '..KGKKGGGXXGGgKKKGK.',
  '...KKKGGGXGGGgKKK...',
  '......KGGGGGgK......',
  '.......KGGGgK.......',
  '........KGgK........',
  '........KGgK........',
  '.......KKGgKK.......',
  '.....KKDDDDDDKK.....',
  '.....KDWDDDDDdK.....',
  '.....KDDDDDDDdK.....',
  '....KKKKKKKKKKKK....',
  '....ssssssssssss....',
  '....................',
];

/** One icon per tier: a stock card, a backfile tub, a highlighted card,
 *  a deep-cut folder and the Debatillion trophy. */
export const TIER_ICONS: Record<Rarity, string> = {
  common: svg(CARD, { K, s: SHADOW, W: '#f4ecd8', A: '#8fa3c4', L: '#a89f86', H: '#a89f86' }),
  uncommon: svg(TUB, { K, s: SHADOW, L: '#6fe9ff', W: '#c9f7ff', l: '#2ba7c4', B: '#2b7f99', b: '#17495a', P: '#f4ecd8', D: '#5a5244' }),
  rare: svg(CARD, { K, s: SHADOW, W: '#f4ecd8', A: '#ff5252', L: '#a89f86', H: '#ff7b7b' }),
  deep: svg(FOLDER, { K, s: SHADOW, A: '#b59cff', W: '#f4ecd8', L: '#a89f86', F: '#9d7bff', f: '#5e43b8', S: '#ffe14d' }),
  vault: svg(TROPHY, { K, s: SHADOW, G: '#ffd166', g: '#d49a2a', W: '#fff7cf', X: '#fff1a8', D: '#8a5a1a', d: '#5a3a10' }),
};
