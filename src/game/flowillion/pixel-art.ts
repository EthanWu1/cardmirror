/**
 * Debatillion's own pixel sprites, drawn in code onto a small grid and
 * turned into SVG data URLs: the highlighter buddy (32x32) and one icon
 * per tier (24x24). Shapes are filled with light from the top left (a
 * highlight on the edges that face it, a shadow on the far edges), then
 * given a dark outline, so each sprite reads as a lit object.
 */

import type { Rarity } from './types.js';

type Pred = (x: number, y: number) => boolean;

const hexN = (h: string): number => parseInt(h.slice(1), 16);
export function shade(hex: string, f: number): string {
  const n = hexN(hex);
  const ch = (s: number): number => Math.max(0, Math.min(255, Math.round(((n >> s) & 255) * f)));
  return `#${[16, 8, 0].map((s) => ch(s).toString(16).padStart(2, '0')).join('')}`;
}

export class Px {
  readonly cells: (string | null)[];
  constructor(readonly w: number, readonly h: number) {
    this.cells = Array<string | null>(w * h).fill(null);
  }
  inside(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this.w && y < this.h;
  }
  get(x: number, y: number): string | null {
    return this.inside(x, y) ? this.cells[y * this.w + x]! : null;
  }
  set(x: number, y: number, c: string | null): void {
    if (this.inside(x, y)) this.cells[y * this.w + x] = c;
  }
  rect(x: number, y: number, w: number, h: number, c: string): void {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) this.set(x + i, y + j, c);
  }
  /** Fill every cell inside `pred` with `base`, lit from the top left. */
  fill(pred: Pred, base: string): void {
    const hi = shade(base, 1.32), mid = shade(base, 0.82), lo = shade(base, 0.62);
    for (let y = 0; y < this.h; y++) {
      for (let x = 0; x < this.w; x++) {
        if (!pred(x, y)) continue;
        let c = base;
        if (!pred(x - 1, y) || !pred(x, y - 1)) c = hi;
        else if (!pred(x + 1, y) || !pred(x, y + 1)) c = lo;
        else if (!pred(x + 2, y) || !pred(x, y + 2)) c = mid;
        this.set(x, y, c);
      }
    }
  }
  /** A flat fill (no shading) inside `pred`. */
  flat(pred: Pred, c: string): void {
    for (let y = 0; y < this.h; y++) for (let x = 0; x < this.w; x++) if (pred(x, y)) this.set(x, y, c);
  }
  /** Make every cell inside pred transparent again. */
  clear(pred: Pred): void {
    for (let y = 0; y < this.h; y++) for (let x = 0; x < this.w; x++) if (pred(x, y)) this.set(x, y, null);
  }
  /** Dark pixels around everything drawn so far. */
  outline(c: string): void {
    const add: number[] = [];
    for (let y = 0; y < this.h; y++) {
      for (let x = 0; x < this.w; x++) {
        if (this.get(x, y)) continue;
        if (this.get(x - 1, y) || this.get(x + 1, y) || this.get(x, y - 1) || this.get(x, y + 1)) add.push(y * this.w + x);
      }
    }
    for (const i of add) this.cells[i] = c;
  }
  /** A soft drop shadow one row under the lowest pixels of each column. */
  shadow(c: string): void {
    for (let x = 0; x < this.w; x++) {
      let low = -1;
      for (let y = 0; y < this.h; y++) if (this.get(x, y)) low = y;
      if (low >= 0 && low + 1 < this.h && !this.get(x, low + 1)) this.set(x, low + 1, c);
    }
  }
  toSvg(): string {
    let body = '';
    for (let y = 0; y < this.h; y++) {
      for (let x = 0; x < this.w; ) {
        const c = this.get(x, y);
        let run = 1;
        while (x + run < this.w && this.get(x + run, y) === c) run++;
        if (c) body += `<path fill="${c}" d="M${x} ${y}h${run}v1H${x}z"/>`;
        x += run;
      }
    }
    const markup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${this.w} ${this.h}" shape-rendering="crispEdges">${body}</svg>`;
    return `data:image/svg+xml,${encodeURIComponent(markup)}`;
  }
}

/** A rounded rectangle predicate (corners cut by `r`). */
const rr = (x0: number, y0: number, x1: number, y1: number, r = 1): Pred => (x, y) => {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const dx = Math.min(x - x0, x1 - x), dy = Math.min(y - y0, y1 - y);
  return !(dx < r && dy < r && dx + dy < r);
};
const ell = (cx: number, cy: number, rx: number, ry: number): Pred => (x, y) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;
const INK = '#0d0b18';

function sparkle(p: Px, x: number, y: number, c: string, big = false): void {
  p.set(x, y, c);
  p.set(x - 1, y, c);
  p.set(x + 1, y, c);
  p.set(x, y - 1, c);
  p.set(x, y + 1, c);
  if (big) {
    p.set(x - 2, y, shade(c, 0.8));
    p.set(x + 2, y, shade(c, 0.8));
    p.set(x, y - 2, shade(c, 0.8));
    p.set(x, y + 2, shade(c, 0.8));
  }
}

interface BuddyColors { cap: string; body: string; label: string; ink: string; sparkle: string }

/**
 * The dive buddy: a highlighter with a face, a waving arm, a glowing nib
 * with a drop of ink, and sparkles. The gold one wears a crown.
 */
function buddy(col: BuddyColors, crown: boolean): string {
  const p = new Px(32, 32);
  const oy = crown ? 1 : 0;
  // Body, then a cap on top, a clip on the cap, and the grip ring between.
  p.fill(rr(9, 9 + oy, 22, 26, 3), col.body);
  p.fill(rr(10, 3 + oy, 21, 9 + oy, 2), col.cap);
  p.rect(22, 4 + oy, 2, 5, shade(col.cap, 0.7));
  p.rect(22, 4 + oy, 1, 5, shade(col.cap, 1.25));
  p.rect(10, 9 + oy, 12, 1, shade(col.body, 0.55));
  p.rect(11, 5 + oy, 1, 3, shade(col.cap, 1.5));
  // A glossy strip down the left of the barrel, a shaded one down the right.
  p.rect(11, 11 + oy, 1, 12, shade(col.body, 1.5));
  p.rect(21, 11 + oy, 1, 14, shade(col.body, 0.6));
  // The face: shiny eyes, a smile, blush.
  for (const ex of [12, 17]) {
    p.rect(ex, 12 + oy, 3, 4, INK);
    p.set(ex, 12 + oy, '#ffffff');
    p.set(ex + 1, 12 + oy, '#ffffff');
    p.set(ex + 2, 15 + oy, '#9fe7ff');
  }
  p.set(11, 17 + oy, '#ff8aa8');
  p.set(12, 17 + oy, '#ff8aa8');
  p.set(19, 17 + oy, '#ff8aa8');
  p.set(20, 17 + oy, '#ff8aa8');
  for (const [x, y] of [[14, 17], [15, 18], [16, 18], [17, 17]] as const) p.set(x, y + oy, INK);
  // The label band with two lines of text.
  p.rect(10, 21 + oy, 12, 4, col.label);
  p.rect(10, 21 + oy, 12, 1, shade(col.label, 1.6));
  p.rect(12, 22 + oy, 7, 1, shade(col.label, 2.2));
  p.rect(12, 24 + oy, 5, 1, shade(col.label, 1.6));
  // Arms: a stub on the left, a waving one on the right, with hands.
  p.fill(rr(6, 16 + oy, 8, 20 + oy, 1), shade(col.body, 0.9));
  p.fill(rr(5, 19 + oy, 8, 22 + oy, 1), shade(col.body, 1.15));
  p.fill(rr(23, 11 + oy, 25, 15 + oy, 1), shade(col.body, 0.9));
  p.fill(rr(23, 8 + oy, 26, 11 + oy, 1), shade(col.body, 1.15));
  // The nib: a tapering tip with a glowing end and a drip.
  for (let k = 0; k < 4; k++) p.rect(10 + k, 27 + k - 1 + oy, 12 - 2 * k, 1, k < 2 ? shade(col.body, 0.62) : col.ink);
  p.rect(13, 30 + oy, 6, 1, col.ink);
  p.rect(14, 30 + oy, 4, 1, shade(col.ink, 1.4));
  p.set(15, 31 + oy, col.ink);
  p.set(16, 31 + oy, col.ink);
  p.outline(INK);
  if (crown) {
    p.rect(10, 2, 12, 2, '#ffd166');
    for (const x of [10, 15, 20]) p.rect(x, 0, 2, 2, '#ffe9a8');
    p.rect(10, 2, 12, 1, '#fff4c2');
    p.outline(INK);
  }
  sparkle(p, 3, 5, col.sparkle, true);
  sparkle(p, 28, 21, col.sparkle);
  sparkle(p, 29, 4, col.sparkle);
  p.set(2, 24, col.sparkle);
  return p.toSvg();
}

export const BUDDY = buddy({ cap: '#ff5d8f', body: '#ffe14d', label: '#2a3b66', ink: '#ffee70', sparkle: '#fff3a8' }, false);
export const BUDDY_GOLD = buddy({ cap: '#ffcf4a', body: '#ffd166', label: '#7a4a00', ink: '#fff1a8', sparkle: '#ffffff' }, true);

/** A sheet of paper with ruled lines, lit and outlined. */
function sheet(p: Px, x0: number, y0: number, x1: number, y1: number, paper: string, head: string): void {
  p.fill(rr(x0, y0, x1, y1, 1), paper);
  p.rect(x0 + 1, y0 + 1, x1 - x0 - 1, 2, head);
  p.rect(x0 + 1, y0 + 1, x1 - x0 - 1, 1, shade(head, 1.3));
}

function stockIcon(): string {
  const p = new Px(24, 24);
  // A stack of three cards fanned back, then the front card.
  sheet(p, 2, 6, 16, 19, '#cfc6b0', '#7d8ba6');
  sheet(p, 4, 4, 18, 17, '#e6dcc4', '#8a98b6');
  sheet(p, 6, 2, 20, 15, '#f6eedb', '#8fa3c4');
  const line = '#a89f86';
  p.rect(8, 6, 10, 1, line);
  p.rect(8, 8, 8, 1, line);
  p.rect(8, 10, 10, 1, line);
  p.rect(8, 12, 6, 1, line);
  p.rect(7, 5, 1, 9, '#d98a8a');
  p.outline(INK);
  p.shadow('#0d0b1866');
  return p.toSvg();
}

function backfileIcon(): string {
  const p = new Px(24, 24);
  // An archive box: lid, body, label, handhold, corner guards.
  p.fill(rr(2, 4, 21, 9, 1), '#46c8e6');
  p.fill(rr(3, 9, 20, 21, 1), '#2e87a3');
  p.rect(4, 11, 16, 1, '#1d5d73');
  p.fill(rr(7, 13, 16, 18, 0), '#f4ecd8');
  p.rect(8, 15, 7, 1, '#7a725e');
  p.rect(8, 17, 5, 1, '#7a725e');
  p.rect(8, 13, 8, 1, '#c94a4a');
  p.fill(rr(9, 5, 14, 7, 0), '#12394a');
  p.rect(10, 6, 4, 1, '#2e87a3');
  for (const [x, y] of [[3, 19], [19, 19], [3, 10], [19, 10]] as const) p.rect(x, y, 2, 2, '#ffd166');
  p.rect(2, 8, 20, 1, '#1d5d73');
  sparkle(p, 20, 3, '#bff4ff');
  p.outline(INK);
  p.shadow('#0d0b1866');
  return p.toSvg();
}

function rareIcon(): string {
  const p = new Px(24, 24);
  sheet(p, 3, 3, 19, 20, '#f6eedb', '#ff6b6b');
  const line = '#a89f86';
  p.rect(5, 7, 12, 1, line);
  p.rect(5, 9, 9, 1, line);
  p.rect(5, 13, 12, 1, line);
  p.rect(5, 15, 7, 1, line);
  p.rect(4, 6, 1, 13, '#d98a8a');
  // Highlighter strokes over two lines, with glow at the ends.
  p.rect(5, 10, 12, 2, '#ffe14d');
  p.rect(5, 10, 12, 1, '#fff08a');
  p.rect(4, 11, 1, 1, '#e0b800');
  p.rect(17, 10, 1, 2, '#e0b800');
  p.rect(5, 16, 9, 2, '#ff8f8f');
  p.rect(5, 16, 9, 1, '#ffb5b5');
  p.rect(14, 16, 1, 2, '#d85c5c');
  p.outline(INK);
  sparkle(p, 19, 4, '#ff9d9d', true);
  sparkle(p, 4, 20, '#fff08a');
  p.shadow('#0d0b1866');
  return p.toSvg();
}

function deepIcon(): string {
  const p = new Px(24, 24);
  // A leather-bound book with a gem clasp, gold corners and a ribbon.
  p.fill(rr(4, 2, 20, 21, 1), '#7c5bd6');
  p.rect(4, 2, 3, 20, '#4a328f');
  p.rect(6, 2, 1, 20, '#9d82f0');
  p.rect(20, 4, 2, 17, '#f0e8d0');
  p.rect(5, 21, 16, 1, '#f0e8d0');
  p.rect(20, 5, 1, 15, '#c8bf9f');
  for (const y of [5, 8, 15, 18]) p.rect(7, y, 11, 1, '#ffd166');
  for (const [x, y] of [[4, 2], [18, 2], [4, 19], [18, 19]] as const) p.rect(x, y, 3, 3, '#ffd166');
  // The gem.
  p.flat((x, y) => Math.abs(x - 13) + Math.abs(y - 11) <= 3, '#5fe3d4');
  p.flat((x, y) => Math.abs(x - 13) + Math.abs(y - 11) <= 1, '#d6fff9');
  p.set(12, 9, '#ffffff');
  p.rect(13, 21, 2, 3, '#e04a5a');
  p.outline(INK);
  sparkle(p, 21, 2, '#e5d8ff');
  p.shadow('#0d0b1866');
  return p.toSvg();
}

function vaultIcon(): string {
  const p = new Px(24, 24);
  // A trophy: cup, handles, stem, base, gem and shine.
  p.fill((x, y) => y >= 3 && y <= 12 && Math.abs(x - 12) <= 6 - Math.max(0, y - 8) * 0.7, '#ffcf4a');
  p.flat((x, y) => y === 3 && Math.abs(x - 12) <= 6, '#fff0a8');
  p.fill(ell(5, 7, 3, 3), '#e0a526');
  p.fill(ell(19, 7, 3, 3), '#e0a526');
  p.clear(ell(5, 7, 1.3, 1.3));
  p.clear(ell(19, 7, 1.3, 1.3));
  p.rect(11, 13, 3, 4, '#e0a526');
  p.rect(11, 13, 1, 4, '#ffe58a');
  p.fill(rr(7, 17, 17, 20, 0), '#d4962a');
  p.fill(rr(5, 20, 19, 22, 0), '#7a4a1a');
  p.rect(6, 20, 3, 1, '#b07a3a');
  // A star gem on the cup and a long shine down its left.
  p.flat((x, y) => Math.abs(x - 12) + Math.abs(y - 7) <= 2, '#fff7cf');
  p.flat((x, y) => Math.abs(x - 12) + Math.abs(y - 7) <= 1, '#ffffff');
  p.rect(8, 4, 1, 5, '#fff7cf');
  p.rect(9, 3, 1, 1, '#ffffff');
  p.outline(INK);
  sparkle(p, 21, 2, '#fff7cf', true);
  sparkle(p, 2, 14, '#ffe58a');
  p.shadow('#0d0b1866');
  return p.toSvg();
}

/** One icon per tier: a stock card stack, a backfile box, a highlighted
 *  card, a leather-bound deep cut and the Debatillion trophy. */
export const TIER_ICONS: Record<Rarity, string> = {
  common: stockIcon(),
  uncommon: backfileIcon(),
  rare: rareIcon(),
  deep: deepIcon(),
  vault: vaultIcon(),
};
