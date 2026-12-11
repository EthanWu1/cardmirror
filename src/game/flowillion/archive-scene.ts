/**
 * The background of Flowillion: a tall pixel-art cut through an evidence
 * archive, four floors from the top down: the reading room, the library
 * stacks, the basement files and, at the bottom, the vault. The camera
 * sinks through it as the player's score rises (flowillion-ui.ts moves
 * it with one CSS transform; nothing here runs per frame).
 *
 * Built once as an SVG of rects on a SCENE_W x SCENE_H grid. Colours are
 * CSS classes (`s-*`, flowillion.css), so the scene follows the theme.
 * Ambient motion (stars, a timer light, a flickering lamp, the vault's
 * glow) is CSS animation on a handful of rects, off under reduced motion.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

export const SCENE_W = 320;
export const SCENE_H = 720;
/** Height of one floor of the archive. */
const FLOOR = 180;

type Rect = [cls: string, x: number, y: number, w: number, h: number];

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
  const r = (cls: string, x: number, y: number, w: number, h: number): void => void out.push([cls, x, y, w, h]);
  const rand = seeded(7);
  const mid = SCENE_W / 2;

  // ---------------------------------------------------------------- reading room
  r('s-wall-a', 0, 0, SCENE_W, FLOOR);
  r('s-k0', 0, 0, SCENE_W, 6);
  r('s-trim', 0, 6, SCENE_W, 2);
  // Five tall windows with stepped arches.
  for (const wx of [18, 82, mid - 14, 210, 274]) {
    const ww = 28;
    const wy = 24;
    const wh = 68;
    r('s-trim', wx + 8, wy - 6, ww - 16, 2);
    r('s-trim', wx + 4, wy - 4, ww - 8, 2);
    r('s-trim', wx, wy - 2, ww, wh + 4);
    r('s-sky', wx + 8, wy - 4, ww - 16, 2);
    r('s-sky', wx + 4, wy - 2, ww - 8, 2);
    r('s-sky', wx + 2, wy, ww - 4, wh);
    // Stars: a few twinkle.
    for (let i = 0; i < 6; i++) {
      const sx = wx + 3 + Math.floor(rand() * (ww - 6));
      const sy = wy + 1 + Math.floor(rand() * (wh - 28));
      r(i % 3 === 0 ? `s-star s-twinkle s-tw${i % 2}` : 's-star', sx, sy, 1, 1);
    }
    r('s-trim', wx + 13, wy, 2, wh);
    r('s-trim', wx + 2, wy + 22, ww - 4, 2);
    r('s-trim', wx + 2, wy + 44, ww - 4, 2);
    r('s-k1', wx - 2, wy + wh + 2, ww + 4, 3);
  }
  // The moon (the sun in the light theme).
  r('s-moon', 90, 30, 4, 1);
  r('s-moon', 89, 31, 6, 1);
  r('s-moon', 88, 32, 8, 4);
  r('s-moon', 89, 36, 6, 1);
  r('s-moon', 90, 37, 4, 1);
  r('s-sky s-crescent', 92, 31, 3, 1);
  r('s-sky s-crescent', 93, 32, 3, 4);
  r('s-sky s-crescent', 92, 36, 3, 1);
  // Wainscot and floor.
  r('s-wood0', 0, 118, SCENE_W, 2);
  r('s-wood1', 0, 120, SCENE_W, 40);
  for (let x = 4; x < SCENE_W; x += 26) r('s-wood0', x, 126, 20, 28), r('s-wood1', x + 1, 127, 18, 26);
  r('s-k1', 0, 160, SCENE_W, 2);
  r('s-floor-a', 0, 162, SCENE_W, 14);
  for (let x = 0; x < SCENE_W; x += 16) r('s-k1', x, 162, 1, 14);
  // The reading desk across the middle.
  const dx = mid - 70;
  r('s-k0', dx - 1, 129, 142, 9);
  r('s-wood2', dx, 130, 140, 4);
  r('s-wood0', dx, 134, 140, 3);
  r('s-wood0', dx + 4, 137, 4, 25);
  r('s-wood0', dx + 132, 137, 4, 25);
  // A flow pad: yellow sheet, red margin, columns of ink.
  r('s-k0', dx + 17, 113, 30, 17);
  r('s-pad', dx + 18, 114, 28, 16);
  r('s-red', dx + 20, 114, 1, 16);
  for (let row = 0; row < 7; row++) {
    for (let col = 0; col < 4; col++) {
      const len = 2 + Math.floor(rand() * 4);
      if (rand() < 0.8) r('s-ink', dx + 23 + col * 6, 116 + row * 2, len, 1);
    }
  }
  // A desk lamp and its pool of light.
  r('s-glow-soft', dx + 52, 118, 32, 12);
  r('s-k0', dx + 62, 128, 12, 2);
  r('s-steel1', dx + 67, 114, 2, 14);
  r('s-k0', dx + 59, 109, 18, 5);
  r('s-steel2', dx + 60, 109, 16, 4);
  r('s-glow', dx + 62, 114, 12, 1);
  // The round timer: a dark box, red digits and a blinking light.
  r('s-k0', dx + 92, 117, 22, 13);
  r('s-steel0', dx + 93, 118, 20, 11);
  r('s-k0', dx + 95, 120, 12, 7);
  const tx = dx + 96;
  r('s-red', tx, 121, 1, 5), r('s-red', tx + 2, 121, 2, 1), r('s-red', tx + 2, 125, 2, 1), r('s-red', tx + 4, 121, 1, 5);
  r('s-red', tx + 6, 121, 3, 1), r('s-red', tx + 6, 123, 3, 1), r('s-red', tx + 6, 125, 3, 1), r('s-red', tx + 8, 121, 1, 5);
  r('s-led s-blink', dx + 108, 121, 3, 3);
  // A stack of books and a cup at the end of the desk.
  r('s-book-1', dx + 120, 125, 14, 2), r('s-book-5', dx + 121, 123, 12, 2), r('s-book-2', dx + 120, 121, 13, 2);
  // Evidence tubs waiting by the door.
  tub(r, 250, 148, 18, 'a');
  tub(r, 270, 148, 18, 'b');
  tub(r, 260, 136, 18, 'b');
  // A short bookcase under the far-left window.
  bookcase(r, rand, 30, 100, 40, 160, 2);
  // A ladder going down through every floor, at the left wall.
  for (let y = 150; y < SCENE_H - 22; y += 6) r('s-trim', 6, y, 10, 1);
  r('s-trim', 5, 150, 1, SCENE_H - 172);
  r('s-trim', 16, 150, 1, SCENE_H - 172);

  // ---------------------------------------------------------------- library stacks
  const b = FLOOR;
  slab(r, b);
  r('s-wall-b', 0, b + 4, SCENE_W, FLOOR - 4);
  for (const bx of [26, 96, 194, 264]) bookcase(r, rand, bx, b + 16, 58, b + 158, 5);
  // A reading table between the cases with a tub on it.
  r('s-k0', mid - 25, b + 125, 50, 6);
  r('s-wood2', mid - 24, b + 126, 48, 3);
  r('s-wood0', mid - 22, b + 129, 3, 29), r('s-wood0', mid + 19, b + 129, 3, 29);
  tub(r, mid - 16, b + 113, 14, 'a');
  tub(r, mid + 2, b + 113, 14, 'b');
  r('s-k1', 0, b + 158, SCENE_W, 2);
  r('s-floor-b', 0, b + 160, SCENE_W, 16);
  for (let x = 8; x < SCENE_W; x += 20) r('s-k1', x, b + 160, 1, 16);
  hangingLamp(r, mid, b + 4, 16, false);

  // ---------------------------------------------------------------- basement files
  const c = FLOOR * 2;
  slab(r, c);
  r('s-wall-c', 0, c + 4, SCENE_W, FLOOR - 4);
  // Concrete block courses.
  for (let y = c + 12, row = 0; y < c + 156; y += 8, row++) {
    r('s-wall-c2', 0, y, SCENE_W, 1);
    for (let x = row % 2 ? 0 : 10; x < SCENE_W; x += 20) r('s-wall-c2', x, y + 1, 1, 7);
  }
  // Pipes along the ceiling and down the right wall.
  r('s-steel1', 0, c + 8, SCENE_W, 3);
  r('s-steel2', 0, c + 8, SCENE_W, 1);
  for (let x = 20; x < SCENE_W; x += 36) r('s-steel0', x, c + 7, 3, 5);
  r('s-steel1', 304, c + 8, 3, 150);
  r('s-steel2', 304, c + 8, 1, 150);
  hangingLamp(r, 70, c + 11, 20, false);
  hangingLamp(r, mid, c + 11, 20, true);
  hangingLamp(r, 250, c + 11, 20, false);
  // Filing cabinets, one drawer pulled out with its folders showing.
  for (let i = 0; i < 8; i++) cabinet(r, 30 + i * 24 + (i >= 4 ? 8 : 0), c + 78, i === 5);
  // Cardboard boxes stacked by the pipe.
  box(r, 254, c + 138, 30, 20);
  box(r, 258, c + 118, 22, 20);
  box(r, 262, c + 104, 14, 14);
  box(r, 228, c + 142, 20, 16);
  r('s-k1', 0, c + 158, SCENE_W, 2);
  r('s-floor-c', 0, c + 160, SCENE_W, 16);

  // ---------------------------------------------------------------- the vault
  const d = FLOOR * 3;
  slab(r, d);
  r('s-wall-d', 0, d + 4, SCENE_W, FLOOR - 4);
  for (let y = d + 12; y < d + 156; y += 8) {
    for (let x = 24 + ((y / 8) % 2) * 4; x < SCENE_W; x += 8) r('s-rivet', x, y, 1, 1);
  }
  const cy = d + 92;
  // Glow behind the door.
  disc(r, 's-glow-soft s-pulse', mid, cy, 56);
  // The door: frame, ring, face, bolts, the wheel and a lit seam.
  r('s-k0', mid - 55, d + 30, 110, 128);
  r('s-steel0', mid - 54, d + 31, 108, 127);
  disc(r, 's-k0', mid, cy, 48);
  disc(r, 's-steel2', mid, cy, 46);
  disc(r, 's-steel1', mid, cy, 40);
  disc(r, 's-steel0', mid, cy, 16);
  disc(r, 's-steel2', mid, cy, 12);
  for (let k = 0; k < 12; k++) {
    const ang = (k / 12) * Math.PI * 2;
    r('s-rivet-big', Math.round(mid + Math.cos(ang) * 43) - 1, Math.round(cy + Math.sin(ang) * 43) - 1, 3, 3);
  }
  r('s-k0', mid - 2, cy - 27, 4, 54);
  r('s-k0', mid - 27, cy - 2, 54, 4);
  r('s-steel2', mid - 1, cy - 26, 2, 52);
  r('s-steel2', mid - 26, cy - 1, 52, 2);
  disc(r, 's-k0', mid, cy, 5);
  disc(r, 's-gold', mid, cy, 3);
  r('s-gold s-pulse', mid + 40, cy - 20, 2, 40);
  // Shelves of glowing rare files either side.
  for (const sx of [36, 216]) {
    for (let k = 0; k < 4; k++) {
      const sy = d + 58 + k * 26;
      r('s-glow-soft s-pulse', sx - 4, sy - 14, 72, 14);
      r('s-k0', sx - 4, sy, 72, 3);
      r('s-steel2', sx - 4, sy, 72, 2);
      for (let f = 0; f < 12; f++) {
        if ((f + k) % 5 === 4) continue;
        const fh = 8 + ((f * 7 + k) % 3);
        r(f % 3 === 1 ? 's-gold' : f % 3 === 2 ? 's-book-4' : 's-file', sx + f * 5 + 2, sy - fh, 4, fh);
        r('s-k0', sx + f * 5 + 2, sy - fh, 4, 1);
      }
    }
  }
  r('s-k1', 0, d + 158, SCENE_W, 2);
  r('s-floor-d', 0, d + 160, SCENE_W, FLOOR - 160);
  for (let x = 0; x < SCENE_W; x += 8) r(x % 16 ? 's-steel0' : 's-k0', x, d + 160, 8, 4);
  return out;
}


type Draw = (cls: string, x: number, y: number, w: number, h: number) => void;

/** The floor slab between two levels. */
function slab(r: Draw, y: number): void {
  r('s-k0', 0, y - 4, SCENE_W, 8);
  r('s-slab', 0, y - 3, SCENE_W, 5);
}

/** An evidence tub: lid, body and a label. */
function tub(r: Draw, x: number, y: number, w: number, tone: 'a' | 'b'): void {
  r('s-k0', x - 1, y - 1, w + 2, 13);
  r(`s-tub-${tone}`, x, y + 2, w, 9);
  r('s-tub-lid', x - 1, y, w + 2, 2);
  r('s-paper', x + 3, y + 5, w - 6, 3);
}

/** A bookcase: sides, shelves of books; a tall one keeps tubs on the bottom shelf. */
function bookcase(r: Draw, rand: () => number, x: number, top: number, w: number, bottom: number, shelves: number): void {
  r('s-k0', x - 1, top - 1, w + 2, bottom - top + 1);
  r('s-wood0', x, top, w, bottom - top);
  r('s-shelf-back', x + 3, top + 3, w - 6, bottom - top - 3);
  const spines = ['s-book-1', 's-book-2', 's-book-3', 's-book-4', 's-book-5', 's-paper', 's-wood2'];
  const step = Math.floor((bottom - top - 3) / shelves);
  for (let s = 0; s < shelves; s++) {
    const base = top + 3 + (s + 1) * step;
    r('s-wood1', x + 3, base - 2, w - 6, 2);
    if (shelves > 2 && s === shelves - 1) {
      for (let tx = x + 4; tx + 12 < x + w - 3; tx += 13) tub(r, tx, base - 13, 11, tx % 2 ? 'a' : 'b');
      continue;
    }
    let bx = x + 3;
    while (bx < x + w - 5) {
      const bw = 2 + Math.floor(rand() * 3);
      const bh = step - 8 + Math.floor(rand() * 5);
      if (rand() < 0.08) {
        bx += bw + 1;
        continue;
      }
      const cls = spines[Math.floor(rand() * spines.length)]!;
      r(cls, bx, base - 2 - bh, bw, bh);
      if (bh > 8) r('s-k1', bx, base - 2 - bh + 3, bw, 1);
      bx += bw;
    }
  }
  r('s-wood2', x, top, w, 2);
}

/** A lamp on a cord, with a stepped cone of light under it. */
function hangingLamp(r: Draw, x: number, top: number, cord: number, flicker: boolean): void {
  r('s-k0', x, top, 1, cord);
  const y = top + cord;
  const light = flicker ? 's-glow-soft s-flicker' : 's-glow-soft';
  for (let i = 0; i < 6; i++) r(light, x - 6 - i * 3, y + 5 + i * 6, 13 + i * 6, 6);
  r('s-steel2', x - 5, y, 11, 4);
  r('s-k0', x - 5, y + 3, 11, 1);
  r(flicker ? 's-glow s-flicker' : 's-glow', x - 2, y + 4, 5, 2);
}

/** A four-drawer filing cabinet; `open` pulls the third drawer out. */
function cabinet(r: Draw, x: number, top: number, open: boolean): void {
  const w = 20;
  r('s-k0', x - 1, top - 1, w + 2, 82);
  r('s-steel1', x, top, w, 80);
  for (let k = 0; k < 4; k++) {
    const y = top + 2 + k * 19.5;
    const dy = Math.round(y);
    if (open && k === 2) {
      r('s-k0', x - 2, dy - 4, w + 4, 18);
      for (let f = 0; f < 6; f++) r(f % 3 === 0 ? 's-book-3' : 's-paper', x + 1 + f * 3, dy - 3 - (f % 2), 2, 5);
      r('s-steel2', x - 2, dy + 1, w + 4, 13);
      r('s-k0', x + 7, dy + 6, 6, 2);
      r('s-paper', x + 7, dy + 3, 6, 2);
      continue;
    }
    r('s-steel2', x + 1, dy, w - 2, 17);
    r('s-steel0', x + 1, dy + 16, w - 2, 1);
    r('s-paper', x + 7, dy + 4, 6, 3);
    r('s-k0', x + 7, dy + 9, 6, 2);
  }
}

/** A taped cardboard box with a label. */
function box(r: Draw, x: number, y: number, w: number, h: number): void {
  r('s-k0', x - 1, y - 1, w + 2, h + 1);
  r('s-box', x, y, w, h);
  r('s-box-dark', x, y + h - 2, w, 2);
  r('s-box-tape', x + Math.floor(w / 2) - 1, y, 2, Math.floor(h / 2));
  r('s-paper', x + 3, y + h - 8, Math.max(4, Math.floor(w / 3)), 4);
}

/** A filled disc as horizontal runs. */
function disc(r: Draw, cls: string, cx: number, cy: number, rad: number): void {
  for (let dy = -rad; dy < rad; dy++) {
    const half = Math.round(Math.sqrt(rad * rad - (dy + 0.5) * (dy + 0.5)));
    r(cls, cx - half, cy + dy, half * 2, 1);
  }
}

/** The whole scene as one SVG. */
export function buildArchiveScene(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${SCENE_W} ${SCENE_H}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'pmd-flow-archive');
  for (const [cls, x, y, w, h] of sceneRects()) {
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', String(x));
    rect.setAttribute('y', String(y));
    rect.setAttribute('width', String(w));
    rect.setAttribute('height', String(h));
    rect.setAttribute('class', cls);
    svg.append(rect);
  }
  return svg;
}
