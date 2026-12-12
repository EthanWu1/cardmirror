/**
 * The archive below the reading-room floor, drawn procedurally for the
 * screen's actual width (so ultrawide screens get more furniture, never
 * a stretched or repeated strip). Three zones, each cached as one tile
 * that repeats only downward. A tile is a stack of four "levels", each a
 * different room with its own mix of props standing on a floor beam:
 *
 *   the stacks (0-500 m)    library, portrait gallery, reading nook, map room
 *   the files (500-1400 m)  cabinets, card catalogue, binder shelves, utility room
 *   the vault (1400 m-)     evidence tubs, safe-deposit wall, crates and cases, gates
 *
 * The zones are shallow on purpose: an ordinary score of 50-150 points
 * should already see all three.
 *
 * Props stand in the side bands, leaving the middle clear for the game;
 * a dim copy of the same level behind the middle gives depth. Everything
 * is drawn on whole 2-px steps so it stays crisp on the half-resolution
 * canvas.
 */

type Ctx = CanvasRenderingContext2D;
/** Draws one prop standing on `floor` at `x`; returns the width it used. */
type Prop = (c: Ctx, x: number, floor: number, k: number) => number;

const TILE_H = 1400;
const BAND_H = 350;

const hash = (i: number): number => {
  const v = Math.sin(i * 91.37 + 18.9) * 43758.54;
  return v - Math.floor(v);
};
const snap = (v: number): number => Math.round(v / 2) * 2;
const pick = <T>(list: readonly T[], k: number): T => list[Math.floor(hash(k) * list.length) % list.length]!;

function shade(hex: string, f: number): string {
  const n = parseInt(hex.slice(1), 16);
  const ch = (s: number): number => Math.max(0, Math.min(255, Math.round(((n >> s) & 255) * f)));
  return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
}

function rect(c: Ctx, x: number, y: number, w: number, h: number, color: string): void {
  c.fillStyle = color;
  c.fillRect(snap(x), snap(y), snap(w), snap(h));
}

/** A box lit from the top left: highlight on top and left, shadow on the far edges. */
function lit(c: Ctx, x: number, y: number, w: number, h: number, base: string): void {
  rect(c, x, y, w, h, base);
  rect(c, x, y, w, 2, shade(base, 1.35));
  rect(c, x, y, 2, h, shade(base, 1.2));
  rect(c, x, y + h - 2, w, 2, shade(base, 0.6));
  rect(c, x + w - 2, y, 2, h, shade(base, 0.7));
}

/** A soft pool of light. */
function glow(c: Ctx, x: number, y: number, r: number, color: string): void {
  const g = c.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(1, color.slice(0, 7) + '00');
  c.fillStyle = g;
  c.fillRect(x - r, y - r, r * 2, r * 2);
}

function disc(c: Ctx, cx: number, cy: number, r: number, color: string): void {
  c.fillStyle = color;
  c.beginPath();
  c.arc(cx, cy, r, 0, Math.PI * 2);
  c.fill();
}

const BOOKS = ['#7a2a34', '#2b3f6b', '#2f5a45', '#8a6a2a', '#5a3466', '#2d6470', '#a08a6a', '#6b3a22', '#3d4a5c'];
const WOOD = '#4a3020';

// ---- the stacks -----------------------------------------------------

function book(c: Ctx, x: number, base: number, w: number, h: number, color: string, seed: number): void {
  rect(c, x, base - h, w, h, color);
  rect(c, x, base - h, 2, h, shade(color, 1.35));
  rect(c, x + w - 2, base - h, 2, h, shade(color, 0.6));
  if (hash(seed) > 0.4) {
    rect(c, x, base - h + 6, w, 2, '#c9a85a');
    rect(c, x, base - 8, w, 2, '#c9a85a');
  }
  if (w >= 8 && hash(seed + 1) > 0.5) rect(c, x + 2, base - h / 2 - 4, w - 4, 8, shade(color, 1.7));
}

function bookcase(c: Ctx, x: number, top: number, w: number, h: number, seed: number, glass = false): void {
  rect(c, x - 6, top - 10, w + 12, 12, '#3a2618');
  rect(c, x - 6, top - 10, w + 12, 2, '#6b4a30');
  rect(c, x, top, w, h, '#120b08');
  rect(c, x - 6, top, 6, h, '#3a2618');
  rect(c, x - 6, top, 2, h, '#5a3d28');
  rect(c, x + w, top, 6, h, '#24160e');
  const shelfH = 64;
  for (let s = 0; top + (s + 1) * shelfH <= top + h; s++) {
    const base = top + (s + 1) * shelfH - 6;
    let bx = x + 2;
    while (bx < x + w - 6) {
      const k = seed * 131 + s * 37 + bx;
      const bw = 6 + Math.floor(hash(k) * 4) * 2;
      if (bx + bw > x + w - 2) break;
      if (hash(k + 3) < 0.07) {
        c.save();
        c.translate(bx + 4, base);
        c.rotate(-0.28);
        rect(c, 0, -40, 8, 40, pick(BOOKS, k + 4));
        c.restore();
        bx += 18;
        continue;
      }
      book(c, bx, base, bw, 34 + Math.floor(hash(k + 7) * 10) * 2, pick(BOOKS, k + 5), k);
      bx += bw;
    }
    rect(c, x, base, w, 6, WOOD);
    rect(c, x, base, w, 2, '#7a5536');
    rect(c, x, base - shelfH + 6, w, 4, '#00000066');
  }
  if (glass) {
    // Glass doors: a pale sheen, a mullion and a brass handle.
    c.fillStyle = '#9ec8ff14';
    c.fillRect(x, top, w, h);
    rect(c, x + w / 2 - 2, top, 4, h, '#2a1c12');
    rect(c, x + w / 2 - 8, top + h / 2 - 8, 3, 16, '#c9a85a');
    rect(c, x + w / 2 + 5, top + h / 2 - 8, 3, 16, '#c9a85a');
    c.strokeStyle = '#ffffff22';
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(x + 8, top + 20);
    c.lineTo(x + 40, top + 4);
    c.moveTo(x + 8, top + 50);
    c.lineTo(x + 70, top + 20);
    c.stroke();
  }
}

function ladderOn(c: Ctx, x: number, floor: number, h: number): void {
  for (const rx of [x, x + 30]) {
    c.save();
    c.translate(rx, floor - h);
    c.rotate(0.1);
    rect(c, 0, 0, 4, h, '#6b4a30');
    rect(c, 0, 0, 2, h, '#8a6440');
    c.restore();
  }
  for (let y = 24; y < h - 10; y += 34) rect(c, x + Math.round((h - y) * -0.1) + 6, floor - h + y, 34, 4, '#7a5536');
}

const caseWide: Prop = (c, x, floor, k) => {
  const w = 150 + Math.floor(hash(k) * 4) * 14, h = 230 + Math.floor(hash(k + 1) * 4) * 18;
  bookcase(c, x, floor - h, w, h, k);
  if (hash(k + 2) > 0.65) ladderOn(c, x + 30 + Math.floor(hash(k + 3) * 50), floor, h - 20);
  return w + 14;
};
const caseTall: Prop = (c, x, floor, k) => {
  const w = 96 + Math.floor(hash(k) * 3) * 12, h = 290 + Math.floor(hash(k + 1) * 3) * 14;
  bookcase(c, x, floor - h, w, h, k);
  return w + 14;
};
const caseGlass: Prop = (c, x, floor, k) => {
  const w = 130 + Math.floor(hash(k) * 3) * 12, h = 240;
  bookcase(c, x, floor - h, w, h, k + 9, true);
  return w + 14;
};

const bust: Prop = (c, x, floor, k) => {
  const stone = pick(['#cfc8b8', '#bdb6a6', '#d8d2c4'], k);
  lit(c, x + 4, floor - 8, 52, 8, '#6e695e');
  lit(c, x + 10, floor - 84, 40, 78, '#8a8478');
  lit(c, x + 6, floor - 92, 48, 10, '#a39d90');
  // The bust: shoulders, neck, head, hair and a face.
  lit(c, x + 8, floor - 128, 44, 34, stone);
  lit(c, x + 22, floor - 144, 16, 18, shade(stone, 0.95));
  lit(c, x + 16, floor - 176, 28, 38, stone);
  rect(c, x + 14, floor - 178, 32, 12, shade(stone, 0.7));
  rect(c, x + 21, floor - 156, 6, 2, '#7a7468');
  rect(c, x + 33, floor - 156, 6, 2, '#7a7468');
  rect(c, x + 28, floor - 150, 4, 8, shade(stone, 0.85));
  rect(c, x + 24, floor - 140, 12, 2, '#8a8478');
  return 76;
};

const clock: Prop = (c, x, floor, k) => {
  const w = 70, h = 270;
  lit(c, x, floor - h, w, h, '#4a2e1a');
  lit(c, x + 8, floor - h + 8, w - 16, 70, '#2a1a10');
  disc(c, x + w / 2, floor - h + 44, 24, '#efe4c6');
  disc(c, x + w / 2, floor - h + 44, 21, '#f8f0d8');
  for (let i = 0; i < 12; i++) rect(c, x + w / 2 + Math.sin((i / 6) * Math.PI) * 17 - 1, floor - h + 44 - Math.cos((i / 6) * Math.PI) * 17 - 1, 3, 3, '#3a2618');
  rect(c, x + w / 2 - 1, floor - h + 26, 3, 20, '#1a1020');
  rect(c, x + w / 2, floor - h + 43, 14, 3, '#1a1020');
  rect(c, x + 12, floor - h + 96, w - 24, 150, '#1a1008');
  rect(c, x + w / 2 - 1, floor - h + 100, 3, 100, '#c9a85a');
  disc(c, x + w / 2, floor - h + 212 + (k % 3) * 2, 14, '#c9a85a');
  disc(c, x + w / 2 - 3, floor - h + 208, 5, '#fff0a8');
  return w + 10;
};

const tableLamp: Prop = (c, x, floor, k) => {
  const w = 130;
  lit(c, x, floor - 76, w, 10, '#6b4a30');
  rect(c, x + 6, floor - 66, 8, 66, '#3a2618');
  rect(c, x + w - 14, floor - 66, 8, 66, '#3a2618');
  rect(c, x + 14, floor - 40, w - 28, 6, '#4a3020');
  // A green banker's lamp, an open book and a stack of papers.
  rect(c, x + 14, floor - 90, 6, 14, '#c9a85a');
  lit(c, x + 4, floor - 120, 36, 10, '#1f6b4a');
  glow(c, x + 22, floor - 96, 70, '#ffd16633');
  lit(c, x + 52, floor - 86, 30, 10, '#f4ecd8');
  rect(c, x + 66, floor - 86, 2, 10, '#a89f86');
  lit(c, x + 92, floor - 92, 26, 16, pick(BOOKS, k));
  rect(c, x + 94, floor - 84, 22, 2, '#f4ecd8');
  // A chair pushed in.
  lit(c, x + 40, floor - 52, 46, 8, '#6b3a22');
  rect(c, x + 40, floor - 92, 6, 40, '#4a2a16');
  return w + 20;
};

const globe: Prop = (c, x, floor) => {
  rect(c, x + 28, floor - 12, 24, 12, '#3a2618');
  rect(c, x + 36, floor - 80, 8, 70, '#6b4a30');
  disc(c, x + 40, floor - 110, 38, '#c9a85a');
  disc(c, x + 40, floor - 110, 34, '#2e6fb0');
  c.fillStyle = '#4f9a58';
  for (const [dx, dy, r] of [[-12, -16, 14], [10, -6, 10], [-8, 14, 9], [18, 18, 7]] as const) {
    c.beginPath();
    c.arc(x + 40 + dx, floor - 110 + dy, r, 0, Math.PI * 2);
    c.fill();
  }
  disc(c, x + 28, floor - 124, 8, '#ffffff22');
  c.strokeStyle = '#c9a85a';
  c.lineWidth = 3;
  c.beginPath();
  c.ellipse(x + 40, floor - 110, 42, 14, 0.3, 0, Math.PI * 2);
  c.stroke();
  return 84;
};

const armchair: Prop = (c, x, floor, k) => {
  const col = pick(['#7a2a34', '#2b5a6b', '#5a4a2a'], k);
  lit(c, x, floor - 130, 90, 100, col);
  lit(c, x - 8, floor - 80, 24, 56, shade(col, 0.85));
  lit(c, x + 74, floor - 80, 24, 56, shade(col, 0.85));
  lit(c, x + 10, floor - 60, 70, 30, shade(col, 1.1));
  rect(c, x + 4, floor - 30, 10, 30, '#2a1a10');
  rect(c, x + 76, floor - 30, 10, 30, '#2a1a10');
  for (let i = 0; i < 4; i++) rect(c, x + 16 + i * 18, floor - 118, 4, 4, '#ffd16688');
  return 112;
};

const plant: Prop = (c, x, floor, k) => {
  lit(c, x + 14, floor - 36, 34, 36, '#8a4a2a');
  rect(c, x + 10, floor - 44, 42, 10, '#a85a34');
  c.fillStyle = '#2f6b3a';
  for (let i = 0; i < 9; i++) {
    const a = -Math.PI / 2 + (i - 4) * 0.35;
    c.beginPath();
    c.moveTo(x + 31, floor - 44);
    c.lineTo(x + 31 + Math.cos(a - 0.2) * 70, floor - 44 + Math.sin(a - 0.2) * 70);
    c.lineTo(x + 31 + Math.cos(a + 0.2) * 70, floor - 44 + Math.sin(a + 0.2) * 70);
    c.closePath();
    c.fill();
    if (i % 2) {
      c.fillStyle = shade('#2f6b3a', 1.4);
      c.fill();
      c.fillStyle = '#2f6b3a';
    }
  }
  void k;
  return 66;
};

function frame(c: Ctx, x: number, y: number, w: number, h: number, k: number): void {
  lit(c, x, y, w, h, '#a8822e');
  rect(c, x + 8, y + 8, w - 16, h - 16, '#3a2a14');
  const sky = pick(['#5a7fb0', '#c98a5a', '#3a4a7a', '#7a9a8a'], k);
  rect(c, x + 10, y + 10, w - 20, h - 20, sky);
  // A landscape: hills, a sun, a tree, or a portrait's head and shoulders.
  if (hash(k + 1) > 0.45) {
    c.fillStyle = '#2f5a45';
    c.beginPath();
    c.moveTo(x + 10, y + h - 10);
    c.quadraticCurveTo(x + w * 0.35, y + h * 0.45, x + w * 0.6, y + h - 10);
    c.fill();
    c.fillStyle = '#244a38';
    c.beginPath();
    c.moveTo(x + w * 0.4, y + h - 10);
    c.quadraticCurveTo(x + w * 0.75, y + h * 0.4, x + w - 10, y + h - 10);
    c.fill();
    disc(c, x + w * 0.72, y + h * 0.3, 8, '#ffe9a8');
  } else {
    c.fillStyle = '#2a1f2a';
    c.beginPath();
    c.ellipse(x + w / 2, y + h - 10, w * 0.3, h * 0.28, 0, Math.PI, 0);
    c.fill();
    disc(c, x + w / 2, y + h * 0.42, w * 0.14, '#d8b08a');
    rect(c, x + w / 2 - w * 0.16, y + h * 0.28, w * 0.32, 8, '#3a2618');
  }
  rect(c, x + 10, y + 10, w - 20, 2, '#ffffff22');
}

const painting: Prop = (c, x, floor, k) => {
  const w = 100 + Math.floor(hash(k) * 3) * 20, h = 130 + Math.floor(hash(k + 1) * 3) * 20;
  frame(c, x, floor - 310, w, h, k);
  rect(c, x + w / 2 - 22, floor - 310 + h + 6, 44, 10, '#c9a85a');
  // A bench below it.
  lit(c, x, floor - 56, w, 10, '#6b3a22');
  rect(c, x + 8, floor - 46, 8, 46, '#3a2618');
  rect(c, x + w - 16, floor - 46, 8, 46, '#3a2618');
  return w + 24;
};

const sconce: Prop = (c, x, floor) => {
  rect(c, x + 6, floor - 220, 6, 22, '#c9a85a');
  lit(c, x, floor - 236, 18, 18, '#e8dcc0');
  glow(c, x + 9, floor - 226, 90, '#ffd16633');
  rect(c, x + 6, floor - 230, 6, 8, '#fff0a8');
  return 40;
};

const archWindow: Prop = (c, x, floor) => {
  const w = 110, h = 230, y = floor - 300;
  const g = c.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, '#0f1f3d');
  g.addColorStop(1, '#2a4d7a');
  rect(c, x - 8, y - 8, w + 16, h + 16, '#120d1c');
  c.fillStyle = '#120d1c';
  c.beginPath();
  c.arc(x + w / 2, y, w / 2 + 8, Math.PI, 0);
  c.fill();
  c.fillStyle = g;
  c.beginPath();
  c.arc(x + w / 2, y, w / 2, Math.PI, 0);
  c.fill();
  c.fillRect(x, y, w, h);
  for (let i = 0; i < 9; i++) rect(c, x + hash(i + x) * w, y - 40 + hash(i + 5 + x) * (h - 20), 2, 2, '#ffffff99');
  rect(c, x + w / 2 - 2, y - w / 2, 4, h + w / 2, '#120d1c');
  rect(c, x, y + h / 3, w, 4, '#120d1c');
  rect(c, x, y + (h * 2) / 3, w, 4, '#120d1c');
  rect(c, x - 14, y + h + 8, w + 28, 8, '#5a3d28');
  glow(c, x + w / 2, y + h + 60, 120, '#9ec8ff18');
  return w + 40;
};

const mapRack: Prop = (c, x, floor, k) => {
  const w = 130, h = 160;
  lit(c, x, floor - h, w, h, '#3a2618');
  for (let r = 0; r < 4; r++) for (let q = 0; q < 4; q++) {
    const cx = x + 18 + q * 30, cy = floor - h + 20 + r * 36;
    disc(c, cx, cy, 13, '#2a1a10');
    disc(c, cx, cy, 11, pick(['#d8c99a', '#c9b886', '#e4d8b0'], k + r * 4 + q));
    disc(c, cx, cy, 5, '#a8946a');
  }
  return w + 16;
};

const bigMap: Prop = (c, x, floor, k) => {
  const w = 190, h = 150, y = floor - 290;
  lit(c, x, y, w, h, '#5a3d28');
  rect(c, x + 8, y + 8, w - 16, h - 16, '#cdbf94');
  c.fillStyle = '#7a9a6a';
  for (const [dx, dy, r] of [[0.28, 0.4, 28], [0.56, 0.35, 22], [0.7, 0.62, 18], [0.4, 0.7, 14]] as const) {
    c.beginPath();
    c.ellipse(x + w * dx, y + h * dy, r * 1.3, r, hash(k + dx * 9), 0, Math.PI * 2);
    c.fill();
  }
  c.strokeStyle = '#8a6a4a';
  c.lineWidth = 2;
  c.setLineDash([6, 6]);
  c.beginPath();
  c.moveTo(x + 24, y + h - 30);
  c.bezierCurveTo(x + 60, y + 30, x + 110, y + 110, x + w - 24, y + 36);
  c.stroke();
  c.setLineDash([]);
  rect(c, x + w - 46, y + h - 40, 26, 26, '#00000022');
  rect(c, x + w - 34, y + h - 38, 2, 22, '#8a3a3a');
  rect(c, x + w - 44, y + h - 28, 22, 2, '#8a3a3a');
  lit(c, x + 20, floor - 52, 150, 10, '#6b4a30');
  rect(c, x + 28, floor - 42, 8, 42, '#3a2618');
  rect(c, x + 154, floor - 42, 8, 42, '#3a2618');
  return w + 20;
};

const STACK_BANDS: readonly (readonly Prop[])[] = [
  [caseWide, caseWide, caseTall, caseGlass, caseWide, bust, clock, caseTall],
  [painting, painting, sconce, painting, bust, archWindow, plant, painting],
  [tableLamp, armchair, tableLamp, archWindow, globe, caseWide, plant, armchair],
  [mapRack, bigMap, globe, mapRack, caseTall, bigMap, tableLamp, plant],
];

// ---- the files ------------------------------------------------------

function cabinet(c: Ctx, x: number, top: number, w: number, drawers: number, seed: number): void {
  const dh = 56, h = drawers * dh + 8;
  const body = pick(['#1c2b3a', '#26352a', '#2e2a3a', '#2a3138'], seed);
  rect(c, x, top, w, h, body);
  rect(c, x, top, w, 2, shade(body, 2.2));
  rect(c, x, top, 2, h, shade(body, 1.8));
  rect(c, x + w - 2, top, 2, h, shade(body, 0.45));
  for (let d = 0; d < drawers; d++) {
    const dy = top + 4 + d * dh, k = seed * 17 + d;
    if (hash(k) > 0.84) {
      rect(c, x + 4, dy, w - 8, dh - 6, '#0a121b');
      for (let f = 0; f < 6; f++) {
        const fx = x + 10 + f * ((w - 24) / 6);
        rect(c, fx, dy - 10 - (f % 2) * 4, (w - 24) / 6 - 4, 18, pick(['#c9a85a', '#d8cfb4', '#8fb3c9', '#c98a8a'], k + f));
      }
      rect(c, x + 2, dy + dh - 14, w - 4, 10, shade(body, 1.7));
      continue;
    }
    rect(c, x + 4, dy, w - 8, dh - 6, shade(body, 1.45));
    rect(c, x + 4, dy, w - 8, 2, shade(body, 2.2));
    rect(c, x + 4, dy + dh - 8, w - 8, 2, shade(body, 0.5));
    const lx = x + w / 2 - 14;
    rect(c, lx, dy + 10, 28, 14, '#0e1620');
    rect(c, lx + 2, dy + 12, 24, 10, hash(k + 2) > 0.7 ? '#d8cfb4' : '#a89f86');
    rect(c, lx + 6, dy + 16, 14, 2, '#5a5244');
    rect(c, x + w / 2 - 12, dy + 32, 24, 6, '#7f93a8');
    rect(c, x + w / 2 - 12, dy + 36, 24, 2, '#3a4a5a');
  }
}

const cabinetP: Prop = (c, x, floor, k) => {
  const drawers = 4 + Math.floor(hash(k) * 4), w = 104 + Math.floor(hash(k + 1) * 3) * 10;
  cabinet(c, x, floor - drawers * 56 - 8, w, drawers, k);
  return w + 10;
};

const catalogue: Prop = (c, x, floor, k) => {
  const cols = 5 + Math.floor(hash(k) * 3), rows = 5 + Math.floor(hash(k + 1) * 2);
  const cw = 34, ch = 30, w = cols * cw + 12, h = rows * ch + 20;
  lit(c, x, floor - h - 30, w, h, '#4a3320');
  for (let r = 0; r < rows; r++) for (let q = 0; q < cols; q++) {
    const dx = x + 6 + q * cw, dy = floor - h - 30 + 10 + r * ch;
    lit(c, dx, dy, cw - 4, ch - 4, '#6b4a2e');
    rect(c, dx + 7, dy + 5, cw - 18, 10, '#e8dcc0');
    rect(c, dx + 9, dy + 8, cw - 22, 2, '#7a6a4e');
    disc(c, dx + (cw - 4) / 2, dy + ch - 11, 3, '#e0b84a');
  }
  lit(c, x - 4, floor - 34, w + 8, 34, '#3a2618');
  for (let q = 0; q < Math.floor(w / 40); q++) rect(c, x + 8 + q * 40, floor - 24, 24, 10, '#2a1a10');
  return w + 20;
};

const binders: Prop = (c, x, floor, k) => {
  const w = 170 + Math.floor(hash(k) * 3) * 16, rows = 4;
  lit(c, x, floor - rows * 64 - 10, w, rows * 64 + 10, '#2a3138');
  for (let r = 0; r < rows; r++) {
    const base = floor - r * 64 - 8;
    let bx = x + 6;
    while (bx < x + w - 16) {
      const bw = 12 + Math.floor(hash(k * 7 + r * 13 + bx) * 3) * 4;
      if (bx + bw > x + w - 6) break;
      const col = pick(['#b03a3a', '#2e6fb0', '#2f8a5a', '#d4962a', '#5a4a9a', '#3a3a44', '#c9c0a8'], k + r * 5 + bx);
      const bh = 44 + Math.floor(hash(k + bx + r) * 3) * 4;
      lit(c, bx, base - bh, bw, bh, col);
      rect(c, bx + 3, base - bh + 8, bw - 6, 18, '#f4ecd8');
      rect(c, bx + 4, base - bh + 14, bw - 8, 2, '#7a725e');
      bx += bw + 2;
    }
    rect(c, x, base, w, 4, '#4a5560');
  }
  return w + 14;
};

const lockers: Prop = (c, x, floor, k) => {
  const n = 2 + Math.floor(hash(k) * 2), w = n * 56 + 8, h = 250;
  const body = pick(['#3f5a6a', '#5a6a3f', '#6a4a3f'], k);
  lit(c, x, floor - h, w, h, shade(body, 0.7));
  for (let i = 0; i < n; i++) {
    const lx = x + 6 + i * 56;
    lit(c, lx, floor - h + 8, 50, h - 16, body);
    for (let v = 0; v < 5; v++) rect(c, lx + 10, floor - h + 20 + v * 5, 30, 2, shade(body, 0.5));
    rect(c, lx + 36, floor - h / 2, 6, 22, '#c9c0a8');
    rect(c, lx + 8, floor - h + 70, 34, 18, '#e8dcc0');
    rect(c, lx + 12, floor - h + 76, 20, 2, '#5a5244');
  }
  return w + 12;
};

const pipes: Prop = (c, x, floor, k) => {
  const h = 330;
  for (let i = 0; i < 2; i++) {
    const px = x + i * 26;
    lit(c, px, floor - h, 18, h, '#5a6a78');
    for (let y = 30; y < h; y += 70) rect(c, px - 3, floor - h + y, 24, 8, '#7a8a98');
  }
  // A pneumatic-tube canister mid-pipe, a valve wheel and a pressure gauge.
  lit(c, x - 6, floor - 190 - (k % 5) * 6, 30, 44, '#b8c4cc');
  rect(c, x - 2, floor - 180 - (k % 5) * 6, 22, 8, '#3a4650');
  rect(c, x + 22, floor - 260, 32, 6, '#c94a4a');
  disc(c, x + 38, floor - 256, 14, '#c94a4a');
  disc(c, x + 38, floor - 256, 5, '#5a1a1a');
  disc(c, x + 40, floor - 120, 20, '#e8dcc0');
  disc(c, x + 40, floor - 120, 16, '#1a1a22');
  rect(c, x + 40, floor - 134, 2, 14, '#ff6b6b');
  return 74;
};

const cart: Prop = (c, x, floor, k) => {
  const w = 130;
  lit(c, x, floor - 56, w, 10, '#5a6a78');
  rect(c, x + 6, floor - 46, 6, 24, '#3a4650');
  rect(c, x + w - 12, floor - 46, 6, 24, '#3a4650');
  disc(c, x + 16, floor - 10, 10, '#1a1a22');
  disc(c, x + w - 16, floor - 10, 10, '#1a1a22');
  for (let i = 0; i < 3; i++) {
    const bw = 52 + Math.floor(hash(k + i) * 2) * 8;
    lit(c, x + 8 + (i % 2) * 20, floor - 56 - (i + 1) * 34, bw, 34, pick(['#b09a6a', '#8a7a52', '#c0aa7a'], k + i));
    rect(c, x + 8 + (i % 2) * 20 + bw / 2 - 12, floor - 56 - (i + 1) * 34 + 10, 24, 12, '#e8dcc0');
  }
  rect(c, x + w - 20, floor - 250, 4, 200, '#5a6a78');
  rect(c, x + w - 30, floor - 250, 24, 4, '#5a6a78');
  return w + 14;
};

const steelDesk: Prop = (c, x, floor, k) => {
  const w = 150;
  lit(c, x, floor - 80, w, 14, '#5a6a78');
  lit(c, x + 8, floor - 66, 40, 66, '#3a4650');
  lit(c, x + w - 48, floor - 66, 40, 66, '#3a4650');
  rect(c, x + 22, floor - 52, 12, 4, '#c9c0a8');
  rect(c, x + w - 34, floor - 52, 12, 4, '#c9c0a8');
  // A typewriter and a lamp.
  lit(c, x + 62, floor - 100, 40, 20, '#1a1a22');
  rect(c, x + 66, floor - 108, 32, 8, '#e8dcc0');
  for (let i = 0; i < 6; i++) rect(c, x + 66 + i * 6, floor - 94, 4, 4, '#c9c0a8');
  rect(c, x + 118, floor - 130, 4, 50, '#c9a85a');
  lit(c, x + 108, floor - 142, 26, 14, '#2e6fb0');
  glow(c, x + 122, floor - 124, 60, '#ffd16633');
  void k;
  return w + 20;
};

const FILE_BANDS: readonly (readonly Prop[])[] = [
  [cabinetP, cabinetP, cabinetP, steelDesk, cabinetP, lockers, cabinetP, cabinetP],
  [catalogue, catalogue, cabinetP, catalogue, cart, catalogue, cabinetP, catalogue],
  [binders, binders, cart, binders, steelDesk, pipes, binders, binders],
  [lockers, pipes, cabinetP, lockers, cart, pipes, lockers, cabinetP],
];

// ---- the vault ------------------------------------------------------

function tub(c: Ctx, x: number, base: number, w: number, kind: number, glowColor: string | null): void {
  const h = 44;
  const body = kind === 0 ? '#7a5a38' : kind === 1 ? '#2b5f73' : '#3a3f4a';
  rect(c, x, base - h, w, h, body);
  rect(c, x - 2, base - h - 8, w + 4, 10, shade(body, 1.25));
  rect(c, x - 2, base - h - 8, w + 4, 2, shade(body, 1.6));
  rect(c, x, base - h + 2, 2, h - 2, shade(body, 1.3));
  rect(c, x + w - 2, base - h + 2, 2, h - 2, shade(body, 0.55));
  rect(c, x, base - 2, w, 2, shade(body, 0.45));
  rect(c, x + w / 2 - 10, base - h + 6, 20, 6, shade(body, 0.35));
  const lw = Math.min(40, w - 16);
  rect(c, x + w / 2 - lw / 2, base - h + 18, lw, 18, '#e8dcc0');
  rect(c, x + w / 2 - lw / 2 + 4, base - h + 22, lw - 12, 2, '#5a5244');
  rect(c, x + w / 2 - lw / 2 + 4, base - h + 28, lw - 20, 2, '#5a5244');
  if (glowColor) {
    rect(c, x + w / 2 - lw / 2, base - h + 18, lw, 4, glowColor);
    glow(c, x + w / 2, base - h + 20, 40, glowColor.slice(0, 7) + '30');
  }
}

const tubStackP: Prop = (c, x, floor, k) => {
  const count = 3 + Math.floor(hash(k) * 4);
  let y = floor, w0 = 0;
  for (let i = 0; i < count; i++) {
    const kk = k * 13 + i;
    const w = 76 + Math.floor(hash(kk) * 4) * 8;
    const off = Math.floor((hash(kk + 1) - 0.5) * 6) * 2;
    const g = hash(kk + 2);
    tub(c, x + off, y, w, Math.floor(hash(kk + 3) * 3), g > 0.86 ? '#ffd166cc' : g > 0.7 ? '#47ced9cc' : g > 0.62 ? '#ed4a8bcc' : null);
    y -= 54;
    w0 = Math.max(w0, w);
  }
  return w0 + 14;
};

const safeBoxes: Prop = (c, x, floor, k) => {
  const cols = 4 + Math.floor(hash(k) * 3), rows = 5 + Math.floor(hash(k + 1) * 3);
  const cw = 42, ch = 34, w = cols * cw + 12, h = rows * ch + 12;
  lit(c, x, floor - h, w, h, '#3a4350');
  for (let r = 0; r < rows; r++) for (let q = 0; q < cols; q++) {
    const dx = x + 6 + q * cw, dy = floor - h + 6 + r * ch;
    lit(c, dx, dy, cw - 4, ch - 4, '#8a7a4a');
    rect(c, dx + 4, dy + 4, cw - 12, 2, '#fff0a8');
    disc(c, dx + (cw - 4) / 2, dy + (ch - 4) / 2 + 2, 5, '#2a2210');
    rect(c, dx + (cw - 4) / 2 - 1, dy + (ch - 4) / 2 + 2, 2, 6, '#2a2210');
    if (hash(k * 7 + r * 5 + q) > 0.9) glow(c, dx + (cw - 4) / 2, dy + (ch - 4) / 2, 22, '#ffd16666');
  }
  return w + 14;
};

const crate: Prop = (c, x, floor, k) => {
  const n = 1 + Math.floor(hash(k) * 3);
  const w = 96 + Math.floor(hash(k + 1) * 2) * 16;
  for (let i = 0; i < n; i++) {
    const y = floor - (i + 1) * 80;
    lit(c, x, y, w, 80, '#6b5030');
    for (let p = 8; p < 80; p += 22) rect(c, x, y + p, w, 3, '#3a2a14');
    rect(c, x + 6, y, 8, 80, '#3a2a14');
    rect(c, x + w - 14, y, 8, 80, '#3a2a14');
    rect(c, x + w / 2 - 22, y + 26, 44, 28, '#d8cfb4');
    rect(c, x + w / 2 - 16, y + 32, 32, 4, '#8a3a3a');
    rect(c, x + w / 2 - 16, y + 42, 22, 3, '#5a5244');
  }
  return w + 14;
};

const displayCase: Prop = (c, x, floor, k) => {
  const w = 110, h = 160;
  lit(c, x, floor - 70, w, 70, '#2a2a3a');
  rect(c, x + 12, floor - 56, w - 24, 8, '#c9a85a');
  c.fillStyle = '#9ec8ff1c';
  c.fillRect(x, floor - 70 - h, w, h);
  c.strokeStyle = '#c9a85a';
  c.lineWidth = 4;
  c.strokeRect(x + 2, floor - 70 - h + 2, w - 4, h - 4);
  // A glowing card on a stand inside.
  glow(c, x + w / 2, floor - 70 - h / 2, 80, pick(['#ffd16644', '#47ced944', '#ed4a8b44'], k));
  rect(c, x + w / 2 - 22, floor - 70 - h / 2 - 28, 44, 56, '#f4ecd8');
  rect(c, x + w / 2 - 16, floor - 70 - h / 2 - 20, 32, 4, '#a89f86');
  rect(c, x + w / 2 - 16, floor - 70 - h / 2 - 10, 32, 8, '#ffe14d');
  rect(c, x + w / 2 - 16, floor - 70 - h / 2 + 6, 24, 4, '#a89f86');
  rect(c, x + w / 2 - 4, floor - 70 - 20, 8, 14, '#c9a85a');
  return w + 20;
};

const gate: Prop = (c, x, floor, k) => {
  const w = 150, h = 300;
  rect(c, x, floor - h, w, 14, '#4a5560');
  rect(c, x, floor - 14, w, 14, '#4a5560');
  for (let b = 0; b <= w - 10; b += 18) lit(c, x + b, floor - h, 10, h, '#6a7580');
  rect(c, x, floor - h / 2, w, 10, '#4a5560');
  lit(c, x + w / 2 - 20, floor - h / 2 - 20, 40, 40, '#c9a85a');
  disc(c, x + w / 2, floor - h / 2, 8, '#2a2210');
  glow(c, x + w / 2, floor - h / 2 + 100, 110, '#ffd16622');
  void k;
  return w + 24;
};

const VAULT_BANDS: readonly (readonly Prop[])[] = [
  [tubStackP, tubStackP, crate, tubStackP, displayCase, tubStackP, tubStackP, crate],
  [safeBoxes, safeBoxes, displayCase, safeBoxes, tubStackP, safeBoxes, crate, safeBoxes],
  [crate, tubStackP, crate, displayCase, crate, tubStackP, crate, displayCase],
  [gate, displayCase, safeBoxes, gate, tubStackP, crate, gate, displayCase],
];

// ---- composing the tiles --------------------------------------------

interface Zone {
  bands: readonly (readonly Prop[])[];
  wall: (c: Ctx, w: number, y0: number, k: number) => void;
  /** Colour of the floor beam under each level. */
  beam: string;
  tint: string;
  tintAlpha: number;
}

const stripes = (c: Ctx, w: number, y0: number, a: string, b: string): void => {
  for (let x = 0; x < w; x += 28) {
    rect(c, x, y0, 14, BAND_H, a);
    rect(c, x + 14, y0, 14, BAND_H, b);
  }
};

const ZONES: readonly Zone[] = [
  {
    bands: STACK_BANDS,
    beam: '#3a2618',
    tint: '#0e0a1a',
    tintAlpha: 0.28,
    wall: (c, w, y0, k) => {
      stripes(c, w, y0, '#2a2038', '#251c33');
      rect(c, 0, y0 + BAND_H - 90, w, 90, '#3a2a30');
      rect(c, 0, y0 + BAND_H - 92, w, 4, '#6b4a30');
      for (let x = 0; x < w; x += 80) rect(c, x + 6, y0 + BAND_H - 82, 68, 70, '#31242c');
      void k;
    },
  },
  {
    bands: FILE_BANDS,
    beam: '#2a3540',
    tint: '#050b14',
    tintAlpha: 0.3,
    wall: (c, w, y0) => {
      rect(c, 0, y0, w, BAND_H, '#16222c');
      for (let y = 0; y < BAND_H; y += 70) rect(c, 0, y0 + y, w, 2, '#0e1820');
      for (let x = 0; x < w; x += 110) {
        rect(c, x, y0, 2, BAND_H, '#0e1820');
        for (let y = 20; y < BAND_H; y += 70) disc(c, x + 8, y0 + y, 2, '#2e4252');
      }
    },
  },
  {
    bands: VAULT_BANDS,
    beam: '#1a2430',
    tint: '#02060e',
    tintAlpha: 0.3,
    wall: (c, w, y0) => {
      rect(c, 0, y0, w, BAND_H, '#0e1620');
      for (let x = 0; x < w; x += 140) {
        rect(c, x, y0, 140, 2, '#2a3a4a');
        rect(c, x, y0, 2, BAND_H, '#1a2634');
        for (const [dx, dy] of [[8, 8], [128, 8], [8, BAND_H - 12], [128, BAND_H - 12]] as const) disc(c, x + dx, y0 + dy, 3, '#3a4a5a');
      }
    },
  },
];

/** Free band widths on each side for a given screen width. */
function bands(w: number): { left: number; right: number; mid: number } {
  const mid = Math.min(w, Math.max(560, Math.min(760, w * 0.42)));
  const side = Math.max(0, (w - mid) / 2);
  return { left: side, right: w - side, mid };
}

function fill(c: Ctx, props: readonly Prop[], x0: number, x1: number, floor: number, seed: number): void {
  let x = x0 - Math.floor(hash(seed) * 30);
  let i = 0;
  while (x < x1) {
    const prop = pick(props, seed * 31 + i * 7 + Math.floor(x));
    x += prop(c, x, floor, seed * 101 + i) + 6 + Math.floor(hash(seed + i) * 3) * 8;
    i++;
  }
}

function paintZone(c: Ctx, w: number, zone: Zone, zoneIndex: number): void {
  const { left, right } = bands(w);
  for (let b = 0; b < TILE_H / BAND_H; b++) {
    const y0 = b * BAND_H, floor = y0 + BAND_H - 16;
    const props = zone.bands[(b + zoneIndex) % zone.bands.length]!;
    const seed = zoneIndex * 40 + b * 9 + 3;
    zone.wall(c, w, y0, seed);
    // A dim copy of the level behind the middle, then the lit sides.
    c.save();
    c.beginPath();
    c.rect(0, y0, w, BAND_H);
    c.clip();
    c.globalAlpha = 0.2;
    fill(c, props, -20, w, floor, seed + 500);
    c.globalAlpha = 1;
    if (left > 90) {
      c.save();
      c.beginPath();
      c.rect(0, y0, left, BAND_H);
      c.clip();
      fill(c, props, -20, left + 60, floor, seed);
      c.restore();
    }
    if (w - right > 90) {
      c.save();
      c.beginPath();
      c.rect(right, y0, w - right, BAND_H);
      c.clip();
      fill(c, props, right - 60, w + 40, floor, seed + 77);
      c.restore();
    }
    c.restore();
    // The floor beam under the level, with a shadow below it.
    rect(c, 0, floor, w, 16, zone.beam);
    rect(c, 0, floor, w, 2, shade(zone.beam, 2.2));
    rect(c, 0, floor + 14, w, 2, shade(zone.beam, 0.5));
    for (let x = 0; x < w; x += 120) rect(c, x, floor + 2, 2, 12, shade(zone.beam, 0.6));
  }
  c.save();
  c.globalAlpha = zone.tintAlpha;
  c.fillStyle = zone.tint;
  c.fillRect(0, 0, w, TILE_H);
  c.restore();
  // Dust and loose pages in the air.
  for (let i = 0; i < 70; i++) rect(c, hash(i + 3 + zoneIndex) * w, hash(i + 77 + zoneIndex) * TILE_H, 2, 2, '#f4ecd822');
  for (let i = 0; i < 24; i++) rect(c, hash(i + 11 + zoneIndex) * w, hash(i + 41 + zoneIndex) * TILE_H, 12, 8, '#d8cfb414');
}

export class Archive {
  private tiles: HTMLCanvasElement[] = [];
  private width = 0;

  private build(w: number): void {
    this.width = w;
    this.tiles = [];
    ZONES.forEach((zone, zi) => {
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(w / 2);
      canvas.height = TILE_H / 2;
      const c = canvas.getContext('2d');
      if (!c) {
        this.tiles = [];
        return;
      }
      c.imageSmoothingEnabled = false;
      c.scale(0.5, 0.5);
      paintZone(c, w, zone, zi);
      this.tiles.push(canvas);
    });
  }

  draw(ctx: Ctx, w: number, h: number, worldY: (d: number) => number): void {
    if (w !== this.width) this.build(w);
    if (this.tiles.length < 3) return;
    for (const [index, start, end] of [[0, 0, 520], [1, 500, 1420], [2, 1400, 7100]] as const) {
      const top = worldY(start), bottom = worldY(end);
      if (top > h || bottom < 0) continue;
      const tile = this.tiles[index]!;
      ctx.save();
      for (let y = Math.max(0, top); y < Math.min(h, bottom);) {
        const sy = (((y - top) % TILE_H) + TILE_H) % TILE_H;
        // Thin strips only in the 120 px fades at a zone's ends; one big
        // copy per tile in between (far fewer draw calls per frame).
        const inFade = y - top < 120 || bottom - y < 120;
        const strip = Math.min(inFade ? 16 : Math.max(16, bottom - 120 - y), h - y, bottom - y, TILE_H - sy);
        const fade = Math.max(0, Math.min(1, (y + strip / 2 - top) / 120, (bottom - y - strip / 2) / 120));
        ctx.globalAlpha = fade;
        ctx.drawImage(tile, 0, sy / 2, tile.width, strip / 2, 0, y, w, strip);
        y += strip;
      }
      ctx.restore();
    }
  }
}
