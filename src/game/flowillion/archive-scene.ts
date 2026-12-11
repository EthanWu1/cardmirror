/**
 * The background of Flowillion: four rooms of an evidence archive, one
 * under the other: the reading room, the stacks, the files and the vault.
 * Each room is composed to fill the window on its own, and the camera
 * snaps from room to room as the score rises (flowillion-ui.ts), so it
 * never rests with furniture cut off at the top edge.
 *
 * Each room has three values (`k1` the wall, `k2` the far shapes, `k3`
 * the near ones; colours in flowillion.css, darker and bluer per floor)
 * and two small warm lights (`lamp`), each with a two-step halo (`glow`),
 * set to the sides, clear of the game panel in the middle.
 *
 * Every room is an SVG of rects on a ROOM_W x ROOM_H grid. All furniture
 * sits between y 36 and y 156, so a crop that fills a wide or tall window
 * only ever trims bare wall and floor.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

export const ROOM_W = 320;
export const ROOM_H = 180;
/** The rooms, top to bottom. */
export const FLOOR_NAMES = ['Reading room', 'Stacks', 'Files', 'Vault'] as const;
export const FLOORS = FLOOR_NAMES.length;
/** Each room's level and short name, for the floor counter in the header. */
export const FLOOR_TAGS = ['B1 · Reading', 'B2 · Stacks', 'B3 · Files', 'B4 · Vault'] as const;

type Tone = 'k2' | 'k3' | 'lamp' | 'glow';
type Rect = [cls: Tone, x: number, y: number, w: number, h: number];
type Draw = (cls: Tone, x: number, y: number, w: number, h: number) => void;

/** The floor line every room stands on. */
const GROUND = 156;

/** Every rect of one room, back to front (the wall is the room's background). */
export function roomRects(floor: number): Rect[] {
  const out: Rect[] = [];
  const r: Draw = (cls, x, y, w, h) => void out.push([cls, x, y, w, h]);
  const mid = ROOM_W / 2;
  // The floor and its skirting, in every room.
  r('k2', 0, GROUND, ROOM_W, ROOM_H - GROUND);
  r('k3', 0, GROUND, ROOM_W, 2);

  if (floor === 0) {
    // Reading room: three tall arched windows, a long table, a desk lamp.
    for (const wx of [36, mid - 14, 256]) arch(r, wx, 40, 28, 76);
    r('k3', mid - 70, 128, 140, 4);
    r('k3', mid - 64, 132, 4, 24);
    r('k3', mid + 60, 132, 4, 24);
    chair(r, mid - 92);
    // A side table at the right with a desk lamp; a sconce on the left wall.
    r('k3', 234, 132, 18, 3);
    r('k3', 236, 135, 2, 21);
    r('k3', 248, 135, 2, 21);
    r('k3', 242, 118, 2, 14);
    r('k3', 236, 112, 14, 4);
    light(r, 238, 116, 10, 2);
    r('k3', 80, 74, 2, 8);
    r('k3', 76, 70, 10, 2);
    light(r, 77, 66, 8, 4);
  } else if (floor === 1) {
    // The stacks: four tall cases, a lamp on the last, one hanging between.
    for (const bx of [12, 76, 186, 250]) bookcase(r, bx, 40, 58, GROUND, 4, bx);
    r('k3', 270, 30, 2, 10);
    r('k3', 264, 26, 14, 4);
    light(r, 266, 30, 10, 2);
    r('k3', 73, 0, 1, 22);
    r('k3', 69, 22, 9, 3);
    light(r, 70, 25, 7, 2);
  } else if (floor === 2) {
    // The files: a pipe along the ceiling, two rows of cabinets, one bulb.
    r('k2', 0, 40, ROOM_W, 4);
    for (let x = 20; x < ROOM_W; x += 44) r('k3', x, 38, 4, 8);
    for (let i = 0; i < 5; i++) cabinet(r, 14 + i * 24, 76, i === 2);
    for (let i = 0; i < 5; i++) cabinet(r, 190 + i * 24, 76, false);
    for (const bx of [64, 252]) {
      r('k3', bx, 44, 1, 18);
      r('k3', bx - 3, 62, 7, 3);
      light(r, bx - 2, 65, 5, 3);
    }
  } else {
    // The vault: the round door at the left, deposit boxes at the right.
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 7; col++) r('k2', 206 + col * 12, 40 + row * 14, 11, 13);
    }
    const cx = 66;
    const cy = 98;
    disc(r, 'k3', cx, cy, 54);
    disc(r, 'k2', cx, cy, 46);
    ring(r, 'k3', cx, cy, 28, 3);
    r('k3', cx - 2, cy - 28, 4, 56);
    r('k3', cx - 28, cy - 2, 56, 4);
    for (let k = 0; k < 12; k++) {
      const ang = (k / 12) * Math.PI * 2;
      r('k3', Math.round(cx + Math.cos(ang) * 39) - 1, Math.round(cy + Math.sin(ang) * 39) - 1, 3, 3);
    }
    disc(r, 'k3', cx, cy, 7);
    light(r, cx - 2, cy - 2, 4, 4);
    // A caged wall lamp above the boxes.
    r('k3', 246, 26, 12, 2);
    light(r, 247, 28, 10, 3);
  }
  return out;
}

/** A warm light: the lit rect inside a two-step halo, hard edged. */
function light(r: Draw, x: number, y: number, w: number, h: number): void {
  r('glow', x - 6, y - 4, w + 12, h + 8);
  r('glow', x - 3, y - 2, w + 6, h + 4);
  r('lamp', x, y, w, h);
}

/** A tall window with a stepped arch, and its sill. */
function arch(r: Draw, x: number, y: number, w: number, h: number): void {
  r('k2', x + 8, y - 6, w - 16, 2);
  r('k2', x + 4, y - 4, w - 8, 2);
  r('k2', x + 2, y - 2, w - 4, 2);
  r('k2', x, y, w, h);
  r('k3', x + w / 2 - 1, y, 2, h);
  r('k3', x, y + 30, w, 2);
  r('k3', x - 2, y + h, w + 4, 3);
}

function chair(r: Draw, x: number): void {
  r('k3', x, 118, 3, 38);
  r('k3', x, 136, 12, 3);
  r('k3', x + 9, 139, 3, 17);
}

/** A tall bookcase: frame and shelves near, books far. */
function bookcase(r: Draw, x: number, top: number, w: number, bottom: number, shelves: number, seed: number): void {
  r('k3', x, top, w, 3);
  r('k3', x, top, 3, bottom - top);
  r('k3', x + w - 3, top, 3, bottom - top);
  const step = Math.floor((bottom - top - 3) / shelves);
  for (let s = 1; s <= shelves; s++) {
    const base = top + 3 + s * step;
    r('k3', x, base - 2, w, 2);
    // One even run of spines per shelf, against alternating ends.
    const run = 18 + ((seed + s * 7) % 4) * 6;
    const start = (seed + s) % 2 ? x + 4 : x + w - 4 - run;
    for (let bx = start; bx + 2 <= start + run; bx += 3) r('k2', bx, base - 2 - (step - 7), 2, step - 7);
  }
}

/** A four-drawer cabinet; `open` pulls the third drawer out. */
function cabinet(r: Draw, x: number, top: number, open: boolean): void {
  const w = 20;
  r('k2', x, top, w, GROUND - top);
  for (let k = 0; k < 4; k++) {
    const dy = top + 2 + k * 20;
    if (open && k === 2) r('k3', x - 3, dy, w + 6, 16);
    else r('k3', x + 7, dy + 7, 6, 2);
  }
}

function disc(r: Draw, cls: Tone, cx: number, cy: number, rad: number): void {
  for (let dy = -rad; dy < rad; dy++) {
    const half = Math.round(Math.sqrt(rad * rad - (dy + 0.5) * (dy + 0.5)));
    r(cls, cx - half, cy + dy, half * 2, 1);
  }
}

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

/** One room as an SVG. */
export function buildRoom(floor: number): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${ROOM_W} ${ROOM_H}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'pmd-flow-room-art');
  for (const [cls, x, y, w, h] of roomRects(floor)) {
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

/** A small pixel glyph (a grid of '#' and '.') as an SVG in currentColor. */
export function glyph(grid: readonly string[], cls: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${grid[0]!.length} ${grid.length}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', cls);
  grid.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] !== '#') continue;
      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', String(x));
      rect.setAttribute('y', String(y));
      rect.setAttribute('width', '1');
      rect.setAttribute('height', '1');
      rect.setAttribute('fill', 'currentColor');
      svg.append(rect);
    }
  });
  return svg;
}

/** A 7 x 7 pixel cross, for the close button and a missed pip. */
export const CROSS = ['#.....#', '##...##', '.##.##.', '..###..', '.##.##.', '##...##', '#.....#'];
