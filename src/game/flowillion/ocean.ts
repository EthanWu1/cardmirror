/**
 * The Debatillion backdrop: a pixel ocean drawn on one canvas, ported
 * from OpenKrillion's ocean.mjs and seascape.mjs (MIT, see
 * assets/OPENKRILLION-LICENSE.txt). The sky and boat sit above the
 * surface; every point scored sinks the camera 10 m. The DOM overlays
 * (title, prompt card, landing card, tier lines, buddy) are passed in and
 * pinned to world depths here, as in the original.
 *
 * Works without a canvas context (jsdom): drawing is skipped, the
 * positions of the overlays are still kept.
 */

export type Phase = 'intro' | 'preview' | 'answering' | 'plunge' | 'landed' | 'done';

export const easeInOut = (t: number): number => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
export const easeOut = (t: number): number => 1 - (1 - t) ** 3;

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
const clamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v));
const seed = (n: number): number => {
  const v = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return v - Math.floor(v);
};

type RGB = [number, number, number];
const STOPS: [number, RGB][] = [
  [0, [44, 40, 72]], [150, [30, 30, 58]], [350, [18, 20, 40]], [800, [11, 13, 28]],
  [1400, [5, 10, 20]], [2600, [3, 7, 15]], [5200, [2, 5, 11]],
];
function colorAt(depth: number): RGB {
  const i = STOPS.findIndex(([d]) => d > depth);
  if (i < 0) return STOPS[STOPS.length - 1]![1];
  if (!i) return STOPS[0]![1];
  const [a, c] = STOPS[i - 1]!;
  const [b, k] = STOPS[i]!;
  return c.map((n, j) => Math.round(mix(n, k[j]!, (depth - a) / (b - a)))) as RGB;
}

/** Markers down the archive: where you are, and the cross-ex pressure. */
const LANDMARKS: [number, string, 'L' | 'R'][] = [
  [60, 'the stock answers fade', 'L'], [200, 'most of the room stops here', 'R'],
  [332, 'past the novice tubs', 'R'], [385, 'CX pressure: 2x', 'L'],
  [535, 'backfiles from three seasons ago', 'R'], [660, 'CX pressure: 5x', 'L'],
  [800, 'THE BACKFILES', 'R'], [1040, 'cards still in their sleeves', 'L'],
  [1240, 'kritik territory', 'R'], [1550, 'CX pressure: 12x', 'L'],
  [1850, 'deep cut territory', 'R'], [2150, 'cards nobody has highlighted', 'L'],
  [2500, 'the tubs are cold and utterly dark', 'R'], [3000, 'THE DEEP FILES', 'L'],
  [3800, 'a lost 1AC rests here', 'R'], [4400, 'CX pressure: 40x', 'L'],
  [4900, 'the oldest caselist wiki', 'R'], [5500, 'deeper than most prep survives', 'L'],
  [6000, 'THE VAULT', 'R'], [6500, 'only one card is filed here', 'L'],
  [7000, 'the vault floor: one in a debatillion', 'R'],
];

const SPINES = ['#3b2f4a', '#2c3e57', '#4a2e36', '#24414a', '#3d3a2a', '#33284a'];

/** A tall bookcase: frame, shelves, and book spines of varied size. */
function bookcase(c: Ctx, x: number, top: number, width: number, height: number, s: number, alpha: number): void {
  c.globalAlpha = alpha;
  c.fillStyle = '#120d1c';
  c.fillRect(x, top, width, height);
  for (let shelf = 0; top + 8 + shelf * 56 < top + height - 20; shelf++) {
    const base = top + 8 + shelf * 56 + 48;
    c.fillStyle = '#2a1f2f';
    c.fillRect(x + 2, base, width - 4, 4);
    for (let bx = x + 4; bx < x + width - 8;) {
      const k = s + shelf * 31 + bx;
      const bw = 4 + Math.floor(n(k) * 6), bh = 30 + Math.floor(n(k + 7) * 16);
      if (n(k + 3) < 0.12) {
        bx += bw + 2;
        continue;
      }
      c.fillStyle = SPINES[Math.floor(n(k + 5) * SPINES.length)]!;
      c.fillRect(step(bx), base - bh, bw, bh);
      if (n(k + 9) > 0.6) {
        c.fillStyle = '#8a7a5a55';
        c.fillRect(step(bx), base - bh + 6, bw, 2);
      }
      bx += bw + 1;
    }
  }
  c.globalAlpha = 1;
}

/** A filing cabinet with drawers and pulls. */
function cabinet(c: Ctx, x: number, y: number, w: number, drawers: number, light: string): void {
  const h = drawers * 34 + 6;
  c.fillStyle = '#0a1420';
  c.fillRect(x, y, w, h);
  for (let d = 0; d < drawers; d++) {
    const dy = y + 4 + d * 34;
    c.fillStyle = '#142536';
    c.fillRect(x + 4, dy, w - 8, 30);
    c.fillStyle = light;
    c.fillRect(x + w / 2 - 6, dy + 8, 12, 3);
    c.fillStyle = '#e8dcc033';
    c.fillRect(x + w / 2 - 8, dy + 15, 16, 6);
  }
}

/** A stack of evidence tubs. */
function tubs(c: Ctx, x: number, y: number, count: number, s: number): void {
  for (let i = 0; i < count; i++) {
    const w = 52 + Math.floor(n(s + i) * 18), h = 30;
    const tx = x + Math.floor((n(s + i * 3) - 0.5) * 10), ty = y - (i + 1) * h;
    c.fillStyle = '#01060d';
    c.fillRect(step(tx), step(ty), w, h);
    c.fillStyle = '#0b1927';
    c.fillRect(step(tx) + 2, step(ty) + 2, w - 4, 6);
    c.fillStyle = '#172b3c';
    c.fillRect(step(tx) + 2, step(ty) + 10, w - 4, h - 12);
    if (n(s + i * 7) > 0.55) {
      c.fillStyle = n(s + i) > 0.5 ? '#47ced9aa' : '#ed4a8ba0';
      c.fillRect(step(tx + w / 2 - 6), step(ty + 16), 12, 4);
    }
  }
}

// ---- cached scenery (seascape.mjs)
const n = (i: number): number => {
  const v = Math.sin(i * 91.37 + 18.9) * 43758.54;
  return v - Math.floor(v);
};
const step = (v: number): number => Math.round(v / 2) * 2;
type Ctx = CanvasRenderingContext2D;
function poly(c: Ctx, points: number[][], color: string): void {
  c.fillStyle = color;
  c.beginPath();
  points.forEach(([x, y], i) => (i ? c.lineTo(step(x!), step(y!)) : c.moveTo(step(x!), step(y!))));
  c.closePath();
  c.fill();
}
function grain(c: Ctx, width: number, height: number, s: number, amount = 1): void {
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = n(x * 13 + y * 57 + s);
    if (p < 0.06) {
      c.fillStyle = `rgba(88,133,164,${(0.012 + p * 0.08) * amount})`;
      c.fillRect(x, y, 1, 1);
    } else if (p > 0.96) {
      c.fillStyle = `rgba(0,5,13,${0.025 * amount})`;
      c.fillRect(x, y, 1, 1);
    }
  }
}
function paintTop(c: Ctx): void {
  const g = c.createLinearGradient(0, 0, 0, 688);
  g.addColorStop(0, '#2c2848'); g.addColorStop(0.3, '#24223f'); g.addColorStop(0.7, '#1a1a33'); g.addColorStop(1, '#121226');
  c.fillStyle = g; c.fillRect(0, 0, 384, 688);
  for (const [x, dx] of [[145, -125], [170, -88], [250, 95]] as const) poly(c, [[x, 40], [x + 8, 40], [x + dx + 24, 430], [x + dx, 430]], '#8dcade17');
  grain(c, 384, 688, 1, 1);
  // The stacks: bookcases down both walls, a nearer row darker.
  bookcase(c, 0, 120, 96, 568, 1, 0.7);
  bookcase(c, 288, 100, 96, 588, 2, 0.7);
  bookcase(c, -30, 300, 70, 388, 3, 1);
  bookcase(c, 344, 280, 70, 408, 4, 1);
  // Loose cards drifting in the lamp light.
  for (let i = 0; i < 30; i++) {
    const x = 100 + n(i + 11) * 184, y = 220 + n(i + 28) * 380;
    c.fillStyle = '#e8dcc026';
    c.fillRect(step(x), step(y), 6, 4);
  }
}
function paintMid(c: Ctx): void {
  const g = c.createLinearGradient(0, 0, 0, 688);
  g.addColorStop(0, '#020b12'); g.addColorStop(0.35, '#071523'); g.addColorStop(0.55, '#0d2139'); g.addColorStop(0.83, '#081726'); g.addColorStop(1, '#030b14');
  c.fillStyle = g; c.fillRect(0, 0, 384, 688); grain(c, 384, 688, 3, 1.4);
  for (let y = 213; y < 584; y += 3) for (let x = 0; x < 384; x += 3) {
    const a = Math.max(0, 1 - Math.abs(y - 245) / 80) + Math.max(0, 1 - Math.abs(y - 510) / 65);
    if (n(x * 19 + y) > 0.42) { c.fillStyle = `rgba(1,8,17,${a * 0.4})`; c.fillRect(x, y, 1, 2); }
  }
  // The files: rows of filing cabinets on both walls.
  for (const [x, y, d, light] of [[4, 330, 10, '#47ced966'], [50, 420, 8, '#ed4a8b55'], [292, 360, 9, '#47ced966'], [334, 300, 11, '#ffd16644']] as const) cabinet(c, x, y, 46, d, light);
  for (const [x, y, d] of [[-14, 230, 4], [354, 190, 4]] as const) cabinet(c, x, y, 40, d, '#e8dcc033');
}
function paintTrench(c: Ctx): void {
  const g = c.createLinearGradient(0, 0, 0, 688);
  g.addColorStop(0, '#102334'); g.addColorStop(0.36, '#081522'); g.addColorStop(1, '#02060e');
  c.fillStyle = g; c.fillRect(0, 0, 384, 688); grain(c, 384, 688, 8, 1.7);
  // The vault: evidence tubs stacked up both walls, labels glowing.
  for (let col = 0; col < 2; col++) for (let row = 0; row < 3; row++) {
    tubs(c, col * 50 - 10, 240 + row * 224, 6, row * 13 + col);
    tubs(c, 330 - col * 50, 230 + row * 224, 6, row * 17 + col + 50);
  }
  for (let y = 50; y < 635; y += 4) for (let x = 80; x < 300; x += 4) {
    if (n(x + y * 21) > 0.7 && Math.sin(y * 0.035) > 0.45) { c.fillStyle = '#1d3d521d'; c.fillRect(x, y, 1, 1); }
  }
}

class Seascape {
  private layers: HTMLCanvasElement[] = [];
  private mirror: HTMLCanvasElement | null = null;
  constructor() {
    for (const paint of [paintTop, paintMid, paintTrench]) {
      const canvas = document.createElement('canvas');
      canvas.width = 384;
      canvas.height = 688;
      const c = canvas.getContext('2d');
      if (!c) return;
      paint(c);
      this.layers.push(canvas);
    }
    this.mirror = document.createElement('canvas');
    this.mirror.width = 384;
    this.mirror.height = 688;
    const c = this.mirror.getContext('2d');
    if (!c) return;
    c.translate(0, 688);
    c.scale(1, -1);
    c.drawImage(this.layers[2]!, 0, 0);
  }
  draw(ctx: Ctx, w: number, h: number, worldY: (d: number) => number): void {
    if (this.layers.length < 3 || !this.mirror) return;
    for (const [index, start, end, alpha] of [[0, 20, 470, 0.8], [1, 480, 2620, 0.75], [2, 2950, 7060, 0.75]] as const) {
      const topY = worldY(start), bottom = worldY(end);
      if (topY > h || bottom < 0) continue;
      const scale = w / 384, tileH = 688 * scale;
      ctx.save();
      for (let y = Math.max(0, topY); y < Math.min(h, bottom);) {
        const sourceY = (((y - topY) % tileH) + tileH) % tileH;
        const strip = Math.min(8, h - y, bottom - y, tileH - sourceY);
        const fade = Math.max(0, Math.min(1, (y + strip / 2 - topY) / 150, (bottom - y - strip / 2) / 150));
        const mirrored = index === 2 && Math.floor((y - topY) / tileH) % 2 === 1;
        ctx.globalAlpha = alpha * fade;
        ctx.drawImage(mirrored ? this.mirror : this.layers[index]!, 0, sourceY / scale, 384, strip / scale, 0, y, w, strip + 0.5);
        y += strip;
      }
      ctx.restore();
    }
  }
}

export interface OceanOverlays {
  hero: HTMLElement;
  intro: HTMLElement;
  promptCard: HTMLElement;
  landing: HTMLElement;
  ladder: HTMLElement;
  mascot: HTMLElement;
}

export interface Effect {
  tier: string | null;
  progress: number;
  startDepth?: number;
}

interface Particle { x: number; y: number; vx: number; vy: number; life: number; color: string; bubble?: boolean; r?: number }
interface CameraJob { from: number; to: number; start: number; duration: number; ease: (t: number) => number }

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export class Ocean {
  phase: Phase = 'intro';
  depth = 0;
  target = 0;
  cameraDepth = -45;
  cameraTarget = -45;
  roundBase = 0;
  roundIndex = 0;
  time = 0;
  fx: Effect | null = null;
  goldLandAt = 0;
  lowPower = false;
  readonly reduced: boolean;
  private ctx: Ctx | null;
  private scenery: Seascape | null = null;
  private particles: Particle[] = [];
  private cameraJob: CameraJob | null = null;
  private last = 0;
  private dt = 0.016;
  private mx = 0.72;
  private my = 0.66;
  private w = 0;
  private h = 0;
  private frame = 0;
  private stopped = false;
  private observer: ResizeObserver | null = null;
  private sprites: Record<string, HTMLImageElement> = {};

  constructor(private readonly canvas: HTMLCanvasElement, private readonly o: OceanOverlays, sprites: Record<string, string>) {
    let ctx: Ctx | null = null;
    try {
      ctx = canvas.getContext('2d', { alpha: false });
    } catch {
      ctx = null;
    }
    this.ctx = ctx;
    this.reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (ctx) {
      this.scenery = new Seascape();
      for (const [name, src] of Object.entries(sprites)) {
        const img = new Image();
        img.src = src;
        this.sprites[name] = img;
      }
    }
    this.resize();
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver(() => this.resize());
      this.observer.observe(canvas);
    }
    if (typeof requestAnimationFrame === 'function') this.frame = requestAnimationFrame((t) => this.tick(t));
  }

  destroy(): void {
    this.stopped = true;
    this.observer?.disconnect();
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.frame);
  }

  layout(): { mobile: boolean; rail: number; bottom: number; height: number; left: number; width: number; center: number } {
    const mobile = this.w < 700, rail = this.w >= 1200 ? 180 : 0, bottom = mobile ? 50 : 90;
    return { mobile, rail, bottom, height: this.h - bottom, left: rail, width: this.w - rail * 2, center: this.w / 2 - 24 };
  }

  private anchor(): number {
    const l = this.layout(), dockTop = l.height - 80, cardHeight = this.o.promptCard.offsetHeight || 180;
    return Math.max(8, Math.min(l.mobile ? 175 : 210, (dockTop - cardHeight) / 2));
  }

  resize(): void {
    const ph = this.h, pw = this.w;
    this.w = this.canvas.clientWidth || (typeof innerWidth === 'number' ? innerWidth : 1024);
    this.h = this.canvas.clientHeight || (typeof innerHeight === 'number' ? innerHeight : 768);
    if (this.ctx) {
      this.canvas.width = Math.ceil(this.w / 2);
      this.canvas.height = Math.ceil(this.h / 2);
      this.ctx.setTransform(0.5, 0, 0, 0.5, 0, 0);
      this.ctx.imageSmoothingEnabled = false;
    }
    if (ph && (ph !== this.h || pw !== this.w) && (this.phase === 'preview' || this.phase === 'answering')) {
      const l = this.layout();
      this.cameraDepth = this.cameraTarget = this.roundBase + (l.height / 2 - this.anchor()) / 2;
      this.cameraJob = null;
    }
    this.draw();
  }

  moveCamera(to: number, duration = 2200, ease = easeInOut): void {
    this.cameraTarget = to;
    this.cameraJob = { from: this.cameraDepth, to, start: now(), duration: this.reduced ? 1 : duration, ease };
  }

  setPhase(phase: Phase): void {
    this.phase = phase;
    if (phase === 'intro') this.moveCamera(-45, 700);
  }

  setDepth(value: number): void {
    this.target = value;
    if (this.phase !== 'plunge') {
      this.depth = value;
      if (this.phase === 'landed') this.moveCamera(value + 30, 500);
    }
  }

  round(depth: number): void {
    this.target = depth;
    this.depth = depth;
    this.fx = null;
    this.roundBase = depth;
    const l = this.layout();
    this.moveCamera(depth + (l.height / 2 - this.anchor()) / 2, 2200);
  }

  drop(oldDepth: number, tier: string | null, score: number, progress: number): void {
    this.cameraJob = null;
    this.fx = { tier, progress, startDepth: oldDepth };
    const eased = tier === 'common' ? (1 - Math.cos(Math.PI * progress)) / 2 : easeInOut(progress);
    this.cameraDepth = mix(oldDepth + 120, oldDepth + score * 10 + 30, eased);
    this.cameraTarget = oldDepth + score * 10 + 30;
    this.depth = tier === 'vault' ? oldDepth : mix(oldDepth, oldDepth + score * 10, eased);
    this.target = oldDepth + score * 10;
    this.draw();
  }

  typeAt(x: number, y: number, count = 2): void {
    if (this.reduced || !this.ctx) return;
    for (let i = 0; i < count; i++) this.particles.push({ x: x + (Math.random() - 0.5) * 8, y: y + Math.random() * 10, vx: (Math.random() - 0.5) * 8, vy: -35 - Math.random() * 15, life: 1, color: '#b2dce8', bubble: true, r: 1 + Math.random() * 2 });
  }

  burst(color = '#4de3ff', count = 30): void {
    if (this.reduced || !this.ctx) return;
    const l = this.layout();
    for (let i = 0; i < (this.lowPower ? count / 3 : count); i++) this.particles.push({ x: l.center, y: l.height / 2 - 60, vx: (Math.random() - 0.5) * 220, vy: (Math.random() - 0.5) * 240 - 40, life: 1, color });
  }

  /** Jump every motion to its end (tests and reduced motion). */
  settle(): void {
    this.cameraDepth = this.cameraTarget;
    this.cameraJob = null;
    this.depth = this.target;
    this.draw();
  }

  private tick(t: number): void {
    if (this.stopped) return;
    const dt = Math.min(0.05, (t - this.last) / 1000 || 0.016);
    if (!document.hidden && (!this.lowPower || t - this.last >= 50)) {
      this.dt = dt;
      this.last = t;
      this.time += this.reduced ? 0 : dt;
      if (this.cameraJob) {
        const job = this.cameraJob, p = clamp((t - job.start) / job.duration, 0, 1);
        this.cameraDepth = mix(job.from, job.to, job.ease(p));
        if (p === 1) this.cameraJob = null;
      }
      for (const p of this.particles) {
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        if (!p.bubble) p.vy += 90 * dt;
        p.life -= dt * 0.65;
      }
      this.particles = this.particles.filter((p) => p.life > 0);
      this.draw();
    }
    this.frame = requestAnimationFrame((x) => this.tick(x));
  }

  /** Above the floor: a night reading room with tall windows, a wall of
   *  books, hanging lamps and a desk with a lamp where the boat was. */
  private readingRoom(w: number, sea: number, mobile: boolean): void {
    const c = this.ctx!;
    const wall = c.createLinearGradient(0, sea - 620, 0, sea);
    wall.addColorStop(0, '#1d1630'); wall.addColorStop(0.6, '#2e2340'); wall.addColorStop(1, '#43324f');
    c.fillStyle = wall;
    c.fillRect(0, 0, w, sea + 8);
    const s = mobile ? 0.5 : 1;
    // Windows with a moon.
    for (const fx of [0.12, 0.38, 0.62, 0.86]) {
      const ww = 96 * s, wh = 220 * s, wx = w * fx - ww / 2, wy = sea - 560 * s;
      c.fillStyle = '#120d1c';
      c.fillRect(wx - 6 * s, wy - 6 * s, ww + 12 * s, wh + 12 * s);
      c.fillStyle = '#1b3a5c';
      c.fillRect(wx, wy, ww, wh);
      c.fillStyle = '#244c74';
      c.fillRect(wx, wy + wh * 0.55, ww, wh * 0.45);
      c.fillStyle = '#120d1c';
      c.fillRect(wx + ww / 2 - 2 * s, wy, 4 * s, wh);
      c.fillRect(wx, wy + wh / 3, ww, 4 * s);
    }
    c.fillStyle = '#ffeaa7';
    c.fillRect(w * 0.86 + 8 * s, sea - 540 * s, 30 * s, 30 * s);
    // A long low bookshelf under the windows.
    bookcase(c, 0, sea - 250 * s, w, 250 * s, 7, 0.9);
    // Hanging lamps.
    for (const fx of [0.25, 0.5, 0.75]) {
      const lx = w * fx;
      c.fillStyle = '#120d1c';
      c.fillRect(lx - 1, 0, 2, sea - 470 * s);
      c.fillStyle = '#ff5d8f';
      c.fillRect(lx - 18 * s, sea - 470 * s, 36 * s, 14 * s);
      const glow = c.createRadialGradient(lx, sea - 450 * s, 4, lx, sea - 450 * s, 160 * s);
      glow.addColorStop(0, '#ffd16640'); glow.addColorStop(1, '#ffd16600');
      c.fillStyle = glow;
      c.fillRect(lx - 160 * s, sea - 610 * s, 320 * s, 320 * s);
    }
    this.desk(w * 0.25, sea - 1, w / 288);
  }

  /** The desk with a pink lamp and a stack of cards. */
  private desk(x: number, y: number, s: number): void {
    const c = this.ctx!;
    c.save();
    c.translate(Math.round(x), Math.round(y));
    c.scale(s, s);
    c.fillStyle = '#6b4a35';
    for (const [a, b, w, h] of [[0, -9, 30, 2], [1, -7, 2, 7], [27, -7, 2, 7], [3, -7, 24, 1], [20, -6, 6, 5]] as const) c.fillRect(a, b, w, h);
    c.fillStyle = '#f4ecd8';
    c.fillRect(4, -11, 9, 2);
    c.fillRect(5, -12, 8, 1);
    c.fillStyle = '#1a1020';
    c.fillRect(22, -18, 1, 9);
    c.fillRect(20, -10, 5, 1);
    c.fillStyle = '#ff5682';
    c.fillRect(19, -21, 7, 3);
    c.fillRect(20, -22, 5, 1);
    c.fillStyle = '#ffe14d';
    c.fillRect(15, -11, 4, 2);
    c.restore();
  }

  /** A loose index card, fluttering; `glow` ones have a highlighted line. */
  private fish(x: number, y: number, s: number, dir = 1, glow = false): void {
    const c = this.ctx!;
    c.save();
    c.translate(x, y);
    c.rotate(Math.sin(this.time * 2 + x * 0.05) * 0.25 * dir);
    c.scale(s, s);
    c.fillStyle = '#0c1626';
    c.fillRect(-8, -5, 16, 10);
    c.fillStyle = glow ? '#3a4a5c' : '#1c2a3c';
    c.fillRect(-7, -4, 14, 8);
    c.fillStyle = glow ? '#ffe14d' : '#2a3a4e';
    c.fillRect(-5, -2, 10, 1);
    c.fillStyle = '#2a3a4e';
    c.fillRect(-5, 1, 7, 1);
    c.restore();
  }
  private bubble(x: number, y: number, r: number, alpha = 0.5): void {
    const c = this.ctx!;
    c.strokeStyle = `rgba(232,220,192,${alpha})`;
    c.lineWidth = 1;
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.stroke();
    if (r > 4) {
      c.strokeStyle = `rgba(255,244,214,${alpha * 0.7})`;
      c.beginPath();
      c.arc(x - 1, y - 1, r - 2, Math.PI, Math.PI * 1.5);
      c.stroke();
    }
  }

  draw(): void {
    const w = this.w, h = this.h, t = this.time, l = this.layout();
    const sea = l.height / 2 - this.cameraDepth * 2;
    const worldY = (d: number): number => l.height / 2 + (d - this.cameraDepth) * 2;
    const c = this.ctx;
    if (c) this.paint(c, w, h, t, l, sea, worldY);
    this.placeOverlays(w, h, l, sea, worldY);
  }

  private paint(c: Ctx, w: number, h: number, t: number, l: ReturnType<Ocean['layout']>, sea: number, worldY: (d: number) => number): void {
    c.fillStyle = '#050a14';
    c.fillRect(0, 0, w, h);
    if (sea > 0) {
      this.readingRoom(w, sea, l.mobile);
    }
    for (let y = Math.max(0, Math.floor(sea) - 3); y < h; y += 6) {
      const d = Math.max(0, this.cameraDepth + (y - l.height / 2) / 2);
      c.fillStyle = `rgb(${colorAt(d).join(',')})`;
      c.fillRect(0, y, w, 7);
    }
    if (sea > -10 && sea < h + 10) {
      // The reading-room floor, with the stairwell down through the middle.
      c.fillStyle = '#4a3326';
      c.fillRect(0, sea - 2, w, 14);
      c.fillStyle = '#2e1f18';
      for (let x = 0; x < w; x += 48) c.fillRect(x, sea - 2, 2, 14);
      c.fillStyle = '#6b4a35';
      c.fillRect(0, sea - 2, w, 2);
      c.fillStyle = '#050a14';
      c.fillRect(w * 0.5 - 70, sea - 2, 140, 14);
      c.fillStyle = '#ffd16655';
      c.fillRect(w * 0.5 - 70, sea - 2, 140, 2);
    }
    this.scenery?.draw(c, w, h, worldY);
    for (let i = 0; i < (this.lowPower ? 65 : 220); i++) {
      const x = seed(i + 91) * w;
      const yy = ((((seed(i + 331) * h + t * (1 + seed(i) * 4) + this.cameraDepth * 0.35) % h) + h) % h);
      if (yy < sea) continue;
      const big = seed(i + 20) > 0.8 ? 2 : 1;
      c.fillStyle = `rgba(190,224,248,${0.08 + seed(i + 2) * 0.26})`;
      c.fillRect(x, yy, big, big);
    }
    for (let i = 0; i < (l.mobile ? 14 : 26); i++) {
      const d = i < (l.mobile ? 5 : 10) ? 75 + seed(i + 7) * 45 : this.cameraDepth + (seed(i + 7) - 0.5) * 400;
      const yy = worldY(d);
      if (yy < sea + 20 || yy < -20 || yy > h + 20) continue;
      const direction = i % 2 ? 1 : -1;
      const x = ((((seed(i + 32) * w + t * (4 + seed(i + 40) * 13) * direction) % (w + 60)) + w + 60) % (w + 60)) - 30;
      this.fish(x, yy, 0.6 + seed(i + 9) * 0.8, direction, this.cameraDepth > 600 && i % 7 === 0);
    }
    this.seaLife(worldY);
    if (this.cameraDepth > 3200) {
      const floorY = worldY(7000);
      c.fillStyle = '#09192b';
      c.beginPath();
      c.moveTo(0, floorY);
      for (let x = 0; x <= w + 20; x += 12) c.lineTo(x, floorY + Math.sin(x * 0.014) * 30 + Math.sin(x * 0.045) * 9);
      c.lineTo(w, h);
      c.lineTo(0, h);
      c.fill();
    }
    // The depth ruler.
    const rulerX = w - l.rail - 14;
    c.lineWidth = 1.5;
    c.strokeStyle = '#7d93b88c';
    c.fillStyle = '#7d93b8e6';
    c.font = '13px "Debatillion VT"';
    c.textAlign = 'right';
    c.beginPath();
    c.moveTo(rulerX, Math.max(0, sea));
    c.lineTo(rulerX, l.height);
    c.stroke();
    const minD = Math.max(0, Math.floor((this.cameraDepth - l.height / 4) / 10) * 10), maxD = this.cameraDepth + l.height / 4;
    for (let d = minD; d <= maxD; d += 10) {
      const yy = worldY(d);
      if (yy < 0 || yy > l.height) continue;
      const size = d % 100 === 0 ? 16 : d % 50 === 0 ? 10 : 5;
      c.beginPath();
      c.moveTo(rulerX - size, yy);
      c.lineTo(rulerX, yy);
      c.stroke();
      if (d % 100 === 0 && (!this.roundIndex || Math.abs(yy - worldY(this.target)) > 14)) c.fillText(d === 0 ? '0m' : `-${d.toLocaleString('en-US')}m`, rulerX - size - 5, yy + 4);
    }
    if (this.roundIndex) {
      const yy = worldY(this.target);
      if (yy > 0 && yy < l.height) {
        c.fillStyle = '#ff5d8f';
        c.beginPath();
        c.moveTo(rulerX + 4, yy);
        c.lineTo(rulerX + 12, yy - 5);
        c.lineTo(rulerX + 12, yy + 5);
        c.fill();
        c.strokeStyle = '#ff5d8f';
        c.beginPath();
        c.moveTo(rulerX - 20, yy);
        c.lineTo(rulerX + 4, yy);
        c.stroke();
        c.fillText('YOU', rulerX - 24, yy + 4);
      }
    }
    c.font = `${l.mobile ? 13 : 17}px "Debatillion VT"`;
    c.fillStyle = this.phase === 'plunge' ? '#7d93b8d9' : '#7d93b81a';
    if (this.phase !== 'intro' && this.phase !== 'done') {
      for (const [d, text, side] of LANDMARKS) {
        const yy = worldY(d);
        if (yy < 90 || yy > l.height - 100) continue;
        c.textAlign = side === 'L' ? 'left' : 'right';
        c.fillText(side === 'L' ? `── ${text}` : `${text} ──`, side === 'L' ? l.left + l.width * 0.05 : w - l.rail - 96, yy);
      }
    }
    c.textAlign = 'left';
    if (this.fx && (this.phase === 'plunge' || (this.phase === 'landed' && this.fx.tier === 'vault'))) this.drawEffect(l);
    for (const p of this.particles) {
      c.globalAlpha = Math.max(0, p.life);
      if (p.bubble) this.bubble(p.x, p.y, p.r ?? 2, p.life * 0.65);
      else {
        c.fillStyle = p.color;
        c.fillRect(p.x, p.y, 3, 4);
      }
    }
    c.globalAlpha = 1;
    const introTop = this.o.intro.offsetTop || l.height - 190;
    const fadeTop = this.phase === 'intro' ? introTop - 14 : l.height - 85;
    const fade = c.createLinearGradient(0, fadeTop, 0, this.phase === 'intro' ? fadeTop + 85 : l.height + 40);
    fade.addColorStop(0, '#050a1400'); fade.addColorStop(0.35, '#050a14de'); fade.addColorStop(1, '#050a14');
    c.fillStyle = fade;
    c.fillRect(0, fadeTop, w, h - fadeTop);
    for (let i = 0; i < (this.lowPower ? 3 : 10); i++) {
      const x = seed(i + 741) * w + Math.sin(t * 0.3 + i) * 10, yy = h - ((t * 16 + seed(i + 94) * h) % (h * 0.9));
      if (yy > sea) this.bubble(x, yy, 2 + (i % 3), 0.38);
    }
  }

  private placeOverlays(w: number, h: number, l: ReturnType<Ocean['layout']>, sea: number, worldY: (d: number) => number): void {
    const { hero, promptCard, landing, ladder, mascot } = this.o;
    hero.style.top = `${sea - 336}px`;
    hero.style.opacity = this.phase === 'intro' || this.phase === 'done' ? '1' : this.phase === 'preview' ? String(clamp((sea - 175) / 360, 0, 1)) : '0';
    if (this.phase === 'preview' || this.phase === 'answering' || this.phase === 'plunge') promptCard.style.top = `${worldY(this.roundBase)}px`;
    if (this.phase === 'plunge') {
      for (const line of Array.from(ladder.children) as HTMLElement[]) line.style.top = `${worldY((this.fx?.startDepth ?? 0) + Number(line.dataset.score) * 10)}px`;
    }
    if (this.phase === 'landed') landing.style.top = `${worldY(this.target) - 124}px`;
    const gold = this.phase === 'landed' && this.fx?.tier === 'vault';
    const target =
      this.phase === 'intro' ? { x: l.left + l.width * 0.72, y: sea + 105 }
      : this.phase === 'done' ? { x: l.left + l.width * 0.82, y: l.height * 0.16 }
      : gold ? { x: l.center, y: worldY(this.target) - 80 }
      : this.phase === 'landed' ? { x: l.left + l.width * 0.16, y: l.height * 0.28 }
      : this.phase === 'plunge' ? { x: Math.min(l.center + 95, w - l.rail - 44), y: l.height / 2 - 74 }
      : { x: l.left + 48, y: l.height - 168 };
    const follow = 1 - Math.exp(-2.6 * this.dt);
    this.mx = mix(this.mx * w, target.x, follow) / (w || 1);
    this.my = mix(this.my * h, target.y, follow) / (h || 1);
    const size = gold ? (l.mobile ? 66 : 88) : 64;
    mascot.style.width = `${size}px`;
    mascot.style.height = `${size}px`;
    mascot.style.left = `${this.mx * w - size / 2}px`;
    mascot.style.top = `${this.my * h - size / 2}px`;
  }

  private seaLife(worldY: (d: number) => number): void {
    const c = this.ctx!, t = this.time, w = this.w;
    const y = worldY(800);
    if (y > -100 && y < this.h + 100) for (let i = 0; i < 22; i++) {
      c.fillStyle = `rgba(77,227,255,${0.22 + 0.18 * Math.sin(t * 3 + i)})`;
      c.beginPath();
      c.arc(w * (0.12 + i * 0.034), y + Math.sin(t * 0.7 + i * 0.55) * 22, 2.2, 0, Math.PI * 2);
      c.fill();
    }
    const eyeY = worldY(980);
    if (eyeY > -100 && eyeY < this.h + 100) for (let i = 0; i < 6; i++) {
      const x = ((t * 14 + i * 110) % (w + 200)) - 100, yy = eyeY + Math.sin(t + i * 2) * 20 + i * 8;
      this.fish(x, yy, 0.6, -1);
      c.fillStyle = `rgba(232,241,255,${0.25 + 0.25 * Math.sin(t * 5 + i)})`;
      c.fillRect(x - 1, yy - 1, 2, 2);
    }
    const wreckY = worldY(3800);
    if (wreckY > -160 && wreckY < this.h + 160) {
      c.save();
      c.translate(w * 0.5, wreckY);
      c.rotate(0.06);
      // A lost tub on its side, its cards spilled out.
      c.fillStyle = '#040912df';
      c.fillRect(-70, -30, 90, 50);
      c.fillRect(-76, -34, 102, 8);
      c.fillStyle = '#0b1927df';
      for (let i = 0; i < 7; i++) c.fillRect(28 + i * 14, 8 + (i % 3) * 4, 12, 8);
      c.restore();
    }
    const sparkY = worldY(4400);
    if (sparkY > -80 && sparkY < this.h + 80) for (let i = 0; i < 8; i++) {
      c.fillStyle = `rgba(255,93,143,${0.15 + 0.2 * Math.sin(t * 4 + i * 3)})`;
      c.fillRect(w * (0.05 + i * 0.13) + Math.sin(t * 0.8 + i * 2) * 14, sparkY + Math.sin(t * 1.3 + i) * 18 + (i % 3) * 10, 2, 2);
    }
  }

  private drawEffect(l: ReturnType<Ocean['layout']>): void {
    const c = this.ctx!, t = this.time, fx = this.fx!, p = fx.progress, x = l.center, landed = this.phase === 'landed';
    const y = l.height / 2 - 60, tier = fx.tier;
    const scatter = landed ? clamp((now() - (this.goldLandAt || now()) - 1000) / 1500, 0, 1) : 0;
    if (tier === 'deep') {
      const g = c.createRadialGradient(x, y, 66, x, y, 330);
      g.addColorStop(0, '#02040a00'); g.addColorStop(0.55, '#02040ab8'); g.addColorStop(1, '#02040af5');
      c.fillStyle = g;
      c.fillRect(0, 0, this.w, this.h);
    }
    if (tier === 'rare') for (let i = 0; i < 9; i++) {
      const xx = x + Math.sin(i * 4 + t) * 55, yy = y + Math.cos(i * 3 + t) * 35, r = 30 + seed(i) * 50;
      const g = c.createRadialGradient(xx, yy, 0, xx, yy, r);
      g.addColorStop(0, '#3c040ed0'); g.addColorStop(1, '#14000600');
      c.fillStyle = g;
      c.fillRect(xx - r, yy - r, r * 2, r * 2);
    }
    if (!landed) {
      const glow = c.createRadialGradient(x, y - 32, 6, x, y - 32, 80);
      glow.addColorStop(0, '#4de3ff24'); glow.addColorStop(1, '#4de3ff00');
      c.fillStyle = glow;
      c.fillRect(x - 80, y - 112, 160, 160);
    }
    const school = this.sprites.tub;
    if (tier === 'uncommon' && school?.complete) {
      for (const [dx, dy] of [[-64, -26], [-88, 10], [64, -18], [88, 18], [-40, 34], [44, 38]] as const) {
        c.save();
        c.translate(x + dx, y + dy + Math.sin(t * 4 + dx) * 6);
        c.scale(dx > 0 ? -1 : 1, 1);
        c.drawImage(school, -16, -16, 32, 32);
        c.restore();
      }
    }
    const krill = this.sprites.gold;
    if (tier === 'vault' && krill?.complete) {
      for (let i = 0; i < 18; i++) {
        const angle = t * (i % 2 ? 1 : -1) + i * 2.4;
        const r = (30 + seed(i) * 48) * (landed ? 0.62 : 1) * (1 + scatter * 7);
        const xx = x + Math.cos(angle) * r * 1.12, yy = y + Math.sin(angle) * r * 0.62, size = 15 + seed(i + 3) * 13;
        c.save();
        c.globalAlpha = Math.max(0, 0.92 - scatter * 1.15);
        c.translate(xx, yy);
        c.scale(-Math.sin(angle) * (i % 2 ? 1 : -1) > 0 ? -1 : 1, 1);
        c.drawImage(krill, -size / 2, -size / 2, size, size);
        c.restore();
      }
    }
    void p;
    for (let i = 0; i < (landed ? 24 : 18); i++) {
      const yy = y - ((seed(i + 62) * 180 + t * (landed ? 38 : 24)) % 180), xx = x + Math.sin(i * 3 + t) * 30;
      this.bubble(xx, yy, 1.5 + seed(i) * 3, landed ? 0.35 : 0.5);
    }
  }
}
