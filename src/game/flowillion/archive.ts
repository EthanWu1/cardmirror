/**
 * The archive below the reading-room floor, drawn procedurally for the
 * screen's actual width (so ultrawide screens get more furniture, never
 * a stretched or repeated strip). Three zones, each cached as one tile
 * that repeats only downward:
 *
 *   the stacks (0-500 m)    tall wooden bookcases, rolling ladders, lamps
 *   the files (500-1400 m)  steel filing cabinets, open drawers, folders
 *   the vault (1400 m-)     stacked evidence tubs and boxes, glowing labels
 *
 * The zones are shallow on purpose: an ordinary score of 50-150 points
 * should already see all three.
 *
 * Furniture stands in the side bands, leaving the middle clear for the
 * game; a dim far row behind the middle gives depth. Everything is drawn
 * on whole 2-px steps so it stays crisp on the half-resolution canvas.
 */

type Ctx = CanvasRenderingContext2D;

const TILE_H = 1400;

const hash = (i: number): number => {
  const v = Math.sin(i * 91.37 + 18.9) * 43758.54;
  return v - Math.floor(v);
};
const snap = (v: number): number => Math.round(v / 2) * 2;

function shade(hex: string, f: number): string {
  const n = parseInt(hex.slice(1), 16);
  const ch = (s: number): number => Math.max(0, Math.min(255, Math.round(((n >> s) & 255) * f)));
  return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
}

function rect(c: Ctx, x: number, y: number, w: number, h: number, color: string): void {
  c.fillStyle = color;
  c.fillRect(snap(x), snap(y), snap(w), snap(h));
}

/** A soft pool of light. */
function glow(c: Ctx, x: number, y: number, r: number, color: string): void {
  const g = c.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(1, color.slice(0, 7) + '00');
  c.fillStyle = g;
  c.fillRect(x - r, y - r, r * 2, r * 2);
}

const BOOKS = ['#7a2a34', '#2b3f6b', '#2f5a45', '#8a6a2a', '#5a3466', '#2d6470', '#a08a6a', '#6b3a22', '#3d4a5c'];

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

/** A tall wooden bookcase full of books; `dim` darkens far ones. */
function bookcase(c: Ctx, x: number, top: number, w: number, h: number, seed: number, dim: number): void {
  c.save();
  c.globalAlpha = dim;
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
        // A gap with one book leaning into it.
        c.save();
        c.translate(bx + 4, base);
        c.rotate(-0.28);
        rect(c, 0, -40, 8, 40, BOOKS[Math.floor(hash(k + 4) * BOOKS.length)]!);
        c.restore();
        bx += 18;
        continue;
      }
      book(c, bx, base, bw, 34 + Math.floor(hash(k + 7) * 10) * 2, BOOKS[Math.floor(hash(k + 5) * BOOKS.length)]!, k);
      bx += bw;
    }
    rect(c, x, base, w, 6, '#4a3020');
    rect(c, x, base, w, 2, '#7a5536');
    // Shadow under the shelf above.
    rect(c, x, base - shelfH + 6, w, 4, '#00000066');
  }
  c.restore();
}

/** A rolling library ladder leaning on a case. */
function ladder(c: Ctx, x: number, top: number, h: number): void {
  for (const rx of [x, x + 30]) {
    c.save();
    c.translate(rx, top);
    c.rotate(0.12);
    rect(c, 0, 0, 4, h, '#6b4a30');
    rect(c, 0, 0, 2, h, '#8a6440');
    c.restore();
  }
  for (let y = 24; y < h - 10; y += 34) {
    const off = Math.round(y * 0.12);
    rect(c, x + off, top + y, 34, 4, '#7a5536');
  }
}

/** A steel filing cabinet; drawers may hang open with folder tabs. */
function cabinet(c: Ctx, x: number, top: number, w: number, drawers: number, seed: number, dim: number): void {
  c.save();
  c.globalAlpha = dim;
  const dh = 56, h = drawers * dh + 8;
  rect(c, x, top, w, h, '#1c2b3a');
  rect(c, x, top, w, 2, '#4a6178');
  rect(c, x, top, 2, h, '#3a5066');
  rect(c, x + w - 2, top, 2, h, '#0c141e');
  for (let d = 0; d < drawers; d++) {
    const dy = top + 4 + d * dh, k = seed * 17 + d;
    const open = hash(k) > 0.82;
    if (open) {
      rect(c, x + 4, dy, w - 8, dh - 6, '#0a121b');
      for (let f = 0; f < 6; f++) {
        const fx = x + 10 + f * ((w - 24) / 6);
        rect(c, fx, dy - 10 - (f % 2) * 4, (w - 24) / 6 - 4, 18, ['#c9a85a', '#d8cfb4', '#8fb3c9', '#c98a8a'][f % 4]!);
      }
      rect(c, x + 2, dy + dh - 14, w - 4, 10, '#2a3d50');
      continue;
    }
    rect(c, x + 4, dy, w - 8, dh - 6, '#253a4e');
    rect(c, x + 4, dy, w - 8, 2, '#3f5a73');
    rect(c, x + 4, dy + dh - 8, w - 8, 2, '#111c27');
    const lx = x + w / 2 - 14;
    rect(c, lx, dy + 10, 28, 14, '#0e1620');
    rect(c, lx + 2, dy + 12, 24, 10, hash(k + 2) > 0.7 ? '#d8cfb4' : '#a89f86');
    rect(c, lx + 6, dy + 16, 14, 2, '#5a5244');
    rect(c, x + w / 2 - 12, dy + 32, 24, 6, '#7f93a8');
    rect(c, x + w / 2 - 12, dy + 36, 24, 2, '#3a4a5a');
  }
  c.restore();
}

/** One evidence tub or archive box. */
function tub(c: Ctx, x: number, base: number, w: number, kind: number, seed: number, glowColor: string | null): void {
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
  void seed;
}

function tubStack(c: Ctx, x: number, base: number, count: number, seed: number): void {
  let y = base;
  for (let i = 0; i < count; i++) {
    const k = seed * 13 + i;
    const w = 76 + Math.floor(hash(k) * 4) * 8;
    const off = Math.floor((hash(k + 1) - 0.5) * 6) * 2;
    const g = hash(k + 2);
    tub(c, x + off, y, w, Math.floor(hash(k + 3) * 3), k, g > 0.86 ? '#ffd166cc' : g > 0.7 ? '#47ced9cc' : g > 0.62 ? '#ed4a8bcc' : null);
    y -= 54;
  }
}

/** Darken a whole tile, so the scenery stays behind the game. */
function tint(c: Ctx, w: number, color: string, alpha: number): void {
  c.save();
  c.globalAlpha = alpha;
  c.fillStyle = color;
  c.fillRect(0, 0, w, TILE_H);
  c.restore();
}

/** Free band widths on each side for a given screen width. */
function bands(w: number): { left: number; right: number; mid: number } {
  const mid = Math.min(w, Math.max(560, Math.min(760, w * 0.42)));
  const side = Math.max(0, (w - mid) / 2);
  return { left: side, right: w - side, mid };
}

function paintStacks(c: Ctx, w: number): void {
  const { left, right } = bands(w);
  // Far row behind the middle.
  for (let x = -40; x < w; x += 150) bookcase(c, x, 120, 128, TILE_H - 160, 900 + x, 0.18);
  for (const [from, to, dir] of [[-20, left - 20, 1], [right + 20, w + 20, -1]] as const) {
    if (to - from < 120) continue;
    for (let x = dir > 0 ? from : to - 180; dir > 0 ? x < to - 60 : x > from - 60; x += dir * 196) {
      const k = Math.floor(x);
      bookcase(c, x, 60 + snap(hash(k) * 60), 176, TILE_H - 120, k, 1);
      if (hash(k + 9) > 0.6) ladder(c, x + 40 + snap(hash(k + 4) * 80), 200 + snap(hash(k + 5) * 200), 520);
    }
  }
  for (let y = 180; y < TILE_H; y += 460) {
    if (left > 120) glow(c, left * 0.5, y, 220, '#ffd1661c');
    if (w - right > 120) glow(c, right + (w - right) * 0.5, y + 230, 220, '#ffd1661c');
  }
  tint(c, w, '#0e0a1a', 0.32);
  // Dust in the lamplight.
  for (let i = 0; i < 90; i++) rect(c, hash(i + 3) * w, hash(i + 77) * TILE_H, 2, 2, '#f4ecd822');
}

function paintFiles(c: Ctx, w: number): void {
  const { left, right } = bands(w);
  for (let x = -20; x < w; x += 120) cabinet(c, x, 0, 100, Math.floor(TILE_H / 56), 500 + x, 0.16);
  for (const [from, to] of [[-10, left - 10], [right + 10, w + 10]] as const) {
    for (let x = from; x + 110 < to + 40; x += 124) {
      const k = Math.floor(x) + 3;
      cabinet(c, x, 0, 112, Math.floor(TILE_H / 56), k, 1);
    }
  }
  for (let y = 300; y < TILE_H; y += 520) {
    glow(c, left * 0.5, y, 180, '#47ced91c');
    glow(c, right + (w - right) * 0.5, y + 260, 180, '#47ced91c');
  }
  // Loose pages drifting.
  for (let i = 0; i < 40; i++) {
    const x = hash(i + 11) * w, y = hash(i + 41) * TILE_H;
    rect(c, x, y, 12, 8, '#d8cfb41a');
  }
  tint(c, w, '#050b14', 0.3);
}

function paintVault(c: Ctx, w: number): void {
  const { left, right } = bands(w);
  for (let x = -30; x < w; x += 110) tubStack(c, x, TILE_H - 10, 22, 700 + x);
  c.fillStyle = '#02060ecc';
  c.fillRect(0, 0, w, TILE_H);
  for (const [from, to] of [[-20, left], [right, w + 20]] as const) {
    for (let x = from; x + 70 < to + 30; x += 104) {
      const k = Math.floor(x) + 7;
      for (let col = 0; col < 2; col++) tubStack(c, x, TILE_H - col * 702, 13, k + col * 51);
    }
  }
  for (let i = 0; i < 26; i++) rect(c, hash(i + 5) * w, hash(i + 55) * TILE_H, 2, 2, i % 3 ? '#ffd16640' : '#47ced940');
  tint(c, w, '#02060e', 0.3);
}

export class Archive {
  private tiles: HTMLCanvasElement[] = [];
  private width = 0;

  private build(w: number): void {
    this.width = w;
    this.tiles = [];
    for (const paint of [paintStacks, paintFiles, paintVault]) {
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
      paint(c, w);
      this.tiles.push(canvas);
    }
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
