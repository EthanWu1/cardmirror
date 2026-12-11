/**
 * The background of Flowillion: a tall cut through an evidence archive,
 * four floors from the top down: the reading room, the stacks, the files
 * and, at the bottom, the vault. The camera sinks through it as the
 * player's score rises (flowillion-ui.ts moves it with one CSS transform;
 * nothing here runs per frame).
 *
 * The scene is quiet on purpose: two silhouette tones on night ink and
 * nothing else, so the one light object on screen is the game's card.
 * `s-a` is the far tone, `s-b` the near one (colours in flowillion.css).
 *
 * Built once as an SVG of rects on a SCENE_W x SCENE_H grid.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

export const SCENE_W = 320;
export const SCENE_H = 720;
/** Height of one floor of the archive. */
const FLOOR = 180;

type Tone = 's-a' | 's-b';
type Rect = [cls: Tone, x: number, y: number, w: number, h: number];
type Draw = (cls: Tone, x: number, y: number, w: number, h: number) => void;

/** Small seeded generator, so the scene is the same on every open. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every rect of the scene, back to front. */
export function sceneRects(): Rect[] {
  const out: Rect[] = [];
  const r: Draw = (cls, x, y, w, h) => void out.push([cls, x, y, w, h]);
  const rand = seeded(7);
  const mid = SCENE_W / 2;

  // ---------------------------------------------------------------- reading room
  // Tall arched windows, as pale shapes with dark mullions cut through.
  for (const wx of [20, 92, 200, 272]) {
    const ww = 28;
    const wy = 28;
    const wh = 84;
    r('s-a', wx + 8, wy - 6, ww - 16, 2);
    r('s-a', wx + 4, wy - 4, ww - 8, 2);
    r('s-a', wx + 2, wy - 2, ww - 4, 2);
    r('s-a', wx, wy, ww, wh);
    r('s-b', wx - 2, wy + wh, ww + 4, 3);
  }
  // A long reading table and its chairs.
  r('s-b', mid - 72, 140, 144, 4);
  r('s-b', mid - 66, 144, 4, 24);
  r('s-b', mid + 62, 144, 4, 24);
  for (const cx of [mid - 96, mid + 86]) {
    r('s-b', cx, 126, 3, 42);
    r('s-b', cx, 148, 12, 3);
    r('s-b', cx + 9, 151, 3, 17);
  }
  // A short case of books under the outer windows.
  lowCase(r, rand, 4, 132, 40);
  lowCase(r, rand, SCENE_W - 44, 132, 40);
  r('s-b', 0, 168, SCENE_W, 2);

  // ---------------------------------------------------------------- the stacks
  const b = FLOOR;
  slab(r, b);
  for (const bx of [10, 76, 186, 252]) bookcase(r, rand, bx, b + 20, 58, b + 166, 5);
  // A rolling ladder against the second case.
  r('s-b', 132, b + 30, 2, 136);
  r('s-b', 142, b + 30, 2, 136);
  for (let y = b + 38; y < b + 166; y += 10) r('s-b', 132, y, 12, 2);
  r('s-b', 0, b + 166, SCENE_W, 2);

  // ---------------------------------------------------------------- the files
  const c = FLOOR * 2;
  slab(r, c);
  // A pipe along the ceiling.
  r('s-a', 0, c + 10, SCENE_W, 3);
  for (let x = 24; x < SCENE_W; x += 40) r('s-b', x, c + 8, 4, 7);
  // Two rows of filing cabinets, one drawer pulled out.
  for (let i = 0; i < 6; i++) cabinet(r, 8 + i * 22, c + 86, i === 2);
  for (let i = 0; i < 6; i++) cabinet(r, 182 + i * 22, c + 86, false);
  r('s-b', 0, c + 166, SCENE_W, 2);

  // ---------------------------------------------------------------- the vault
  const d = FLOOR * 3;
  slab(r, d);
  // Walls of deposit boxes either side.
  for (const sx of [8, 228]) {
    for (let row = 0; row < 9; row++) {
      for (let col = 0; col < 7; col++) r('s-a', sx + col * 12, d + 30 + row * 14, 11, 13);
    }
  }
  // The door: a ring, its face, and the wheel's spokes.
  const cy = d + 96;
  disc(r, 's-b', mid, cy, 58);
  disc(r, 's-a', mid, cy, 50);
  ring(r, 's-b', mid, cy, 30, 3);
  r('s-b', mid - 2, cy - 30, 4, 60);
  r('s-b', mid - 30, cy - 2, 60, 4);
  disc(r, 's-b', mid, cy, 8);
  for (let k = 0; k < 12; k++) {
    const ang = (k / 12) * Math.PI * 2;
    r('s-b', Math.round(mid + Math.cos(ang) * 43) - 1, Math.round(cy + Math.sin(ang) * 43) - 1, 3, 3);
  }
  r('s-b', 0, d + 166, SCENE_W, FLOOR - 166);
  return out;
}

/** The floor slab between two levels. */
function slab(r: Draw, y: number): void {
  r('s-b', 0, y - 4, SCENE_W, 6);
}

/** Books on a shelf: spines of uneven height in the far tone. */
function books(r: Draw, rand: () => number, x: number, base: number, w: number, tall: number): void {
  // One run of even spines per shelf, against one end: the rest of the
  // shelf stays empty, so the silhouette reads as books but stays quiet.
  const run = Math.floor(w * (0.35 + rand() * 0.3));
  const fromLeft = rand() < 0.5;
  const start = fromLeft ? x : x + w - run;
  const bh = tall - 3 - Math.floor(rand() * 3);
  for (let bx = start; bx + 2 <= start + run; bx += 3) r('s-a', bx, base - bh, 2, bh);
}

/** A tall bookcase: the frame and shelves in the near tone, books in the far one. */
function bookcase(r: Draw, rand: () => number, x: number, top: number, w: number, bottom: number, shelves: number): void {
  r('s-b', x, top, w, 3);
  r('s-b', x, top, 3, bottom - top);
  r('s-b', x + w - 3, top, 3, bottom - top);
  const step = Math.floor((bottom - top - 3) / shelves);
  for (let s = 1; s <= shelves; s++) {
    const base = top + 3 + s * step;
    r('s-b', x, base - 2, w, 2);
    books(r, rand, x + 4, base - 2, w - 8, step - 6);
  }
}

/** A low case of books, two shelves. */
function lowCase(r: Draw, rand: () => number, x: number, top: number, w: number): void {
  r('s-b', x, top, w, 2);
  r('s-b', x, top, 2, 36);
  r('s-b', x + w - 2, top, 2, 36);
  r('s-b', x, top + 18, w, 2);
  books(r, rand, x + 3, top + 18, w - 6, 13);
  books(r, rand, x + 3, top + 36, w - 6, 13);
}

/** A four-drawer filing cabinet; `open` pulls the third drawer out. */
function cabinet(r: Draw, x: number, top: number, open: boolean): void {
  const w = 20;
  r('s-a', x, top, w, 80);
  for (let k = 0; k < 4; k++) {
    const dy = top + 2 + k * 20;
    if (open && k === 2) {
      r('s-b', x - 3, dy, w + 6, 16);
      continue;
    }
    r('s-b', x + 7, dy + 7, 6, 2);
  }
}

/** A filled disc as horizontal runs. */
function disc(r: Draw, cls: Tone, cx: number, cy: number, rad: number): void {
  for (let dy = -rad; dy < rad; dy++) {
    const half = Math.round(Math.sqrt(rad * rad - (dy + 0.5) * (dy + 0.5)));
    r(cls, cx - half, cy + dy, half * 2, 1);
  }
}

/** A ring `width` thick, as runs either side of the hole. */
function ring(r: Draw, cls: Tone, cx: number, cy: number, rad: number, width: number): void {
  const inner = rad - width;
  for (let dy = -rad; dy < rad; dy++) {
    const yy = (dy + 0.5) * (dy + 0.5);
    const outer = Math.round(Math.sqrt(rad * rad - yy));
    const hole = yy < inner * inner ? Math.round(Math.sqrt(inner * inner - yy)) : 0;
    if (hole === 0) r(cls, cx - outer, cy + dy, outer * 2, 1);
    else {
      r(cls, cx - outer, cy + dy, outer - hole, 1);
      r(cls, cx + hole, cy + dy, outer - hole, 1);
    }
  }
}

function svgOf(w: number, h: number, cls: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', cls);
  return svg;
}

function rectOf(cls: string, x: number, y: number, w: number, h: number): SVGRectElement {
  const rect = document.createElementNS(SVG_NS, 'rect');
  rect.setAttribute('x', String(x));
  rect.setAttribute('y', String(y));
  rect.setAttribute('width', String(w));
  rect.setAttribute('height', String(h));
  rect.setAttribute('class', cls);
  return rect;
}

/** The whole scene as one SVG. */
export function buildArchiveScene(): SVGSVGElement {
  const svg = svgOf(SCENE_W, SCENE_H, 'pmd-flow-archive');
  for (const [cls, x, y, w, h] of sceneRects()) svg.append(rectOf(cls, x, y, w, h));
  return svg;
}

/** Size of the light pool, in scene pixels. */
export const POOL_W = 300;
export const POOL_H = 200;

/**
 * The pool of light the card throws on the archive: three stepped
 * ellipses, each a little brighter, with hard pixel edges (no blur).
 */
export function buildLightPool(): SVGSVGElement {
  const svg = svgOf(POOL_W, POOL_H, 'pmd-flow-pool');
  const cx = POOL_W / 2;
  const cy = POOL_H / 2;
  const bands: [string, number][] = [
    ['p-1', 1],
    ['p-2', 0.74],
    ['p-3', 0.5],
  ];
  for (const [cls, k] of bands) {
    const rx = (POOL_W / 2) * k;
    const ry = (POOL_H / 2) * k;
    // Rows two pixels tall keep the edge visibly stepped.
    for (let dy = -ry; dy < ry; dy += 2) {
      const t = (dy + 1) / ry;
      const half = Math.round(rx * Math.sqrt(Math.max(0, 1 - t * t)) / 2) * 2;
      if (half > 0) svg.append(rectOf(cls, cx - half, Math.round(cy + dy), half * 2, 2));
    }
  }
  return svg;
}
