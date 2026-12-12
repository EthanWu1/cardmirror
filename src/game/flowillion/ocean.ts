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

import { Archive } from './archive.js';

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
  [520, 'THE FILES', 'R'], [1040, 'cards still in their sleeves', 'L'],
  [1240, 'kritik territory', 'R'], [1550, 'CX pressure: 12x', 'L'],
  [1850, 'deep cut territory', 'R'], [2150, 'cards nobody has highlighted', 'L'],
  [2500, 'the tubs are cold and utterly dark', 'R'], [1420, 'THE VAULT', 'L'],
  [3800, 'a lost 1AC rests here', 'R'], [4400, 'CX pressure: 40x', 'L'],
  [4900, 'the oldest caselist wiki', 'R'], [5500, 'deeper than most prep survives', 'L'],
  [6000, 'THE INNER VAULT', 'R'], [6500, 'only one card is filed here', 'L'],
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

// ---- cached scenery (seascape.mjs)
const n = (i: number): number => {
  const v = Math.sin(i * 91.37 + 18.9) * 43758.54;
  return v - Math.floor(v);
};
const step = (v: number): number => Math.round(v / 2) * 2;
type Ctx = CanvasRenderingContext2D;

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
  private scenery: Archive | null = null;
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
      this.scenery = new Archive();
      for (const [name, src] of Object.entries(sprites)) {
        const img = new Image();
        img.src = src;
        this.sprites[name] = img;
      }
    }
    // The cached room has text in the pixel font: repaint it once that loads.
    void document.fonts?.load('20px "Debatillion VT"').then(() => (this.roomCache = null), () => {});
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
    // About 33 fps at rest (the scene drifts slowly); full rate while an
    // answer plunges; 20 fps in low-power mode.
    const gap = this.lowPower ? 50 : this.phase === 'plunge' || this.cameraJob ? 0 : 30;
    if (!document.hidden && t - this.last >= gap) {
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

  /** Above the floor: a night reading room. Arched windows with moonlight
   *  falling in, panelled walls, a wall of books, hanging lamps, a clock
   *  that keeps real time, a SILENCE sign, a rug and the reading desk. */
  private roomCache: { w: number; mobile: boolean; canvas: HTMLCanvasElement } | null = null;

  /** The reading room. Its still parts are painted once per width into a
   *  cached canvas (they cost hundreds of draw calls); only the clock and
   *  the swinging lamps are drawn every frame. */
  private readingRoom(w: number, sea: number, mobile: boolean): void {
    const c = this.ctx!;
    const H = 720, base = 700;
    if (!this.roomCache || this.roomCache.w !== w || this.roomCache.mobile !== mobile) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(w / 2);
      canvas.height = H / 2;
      const cc = canvas.getContext('2d');
      if (cc) {
        cc.imageSmoothingEnabled = false;
        cc.scale(0.5, 0.5);
        const real = this.ctx;
        this.ctx = cc;
        this.roomPart(w, base, mobile, false);
        this.ctx = real;
      }
      this.roomCache = { w, mobile, canvas };
    }
    if (sea - base > 0) {
      c.fillStyle = '#171127';
      c.fillRect(0, 0, w, sea - base + 1);
    }
    c.drawImage(this.roomCache.canvas, 0, sea - base, w, H);
    this.roomPart(w, sea, mobile, true);
  }

  private roomPart(w: number, sea: number, mobile: boolean, live: boolean): void {
    const c = this.ctx!, t = this.time;
    const s = mobile ? 0.5 : 1;
    const wins = Math.max(3, Math.round(w / 480));
    if (!live) {
    const wall = c.createLinearGradient(0, sea - 640, 0, sea);
    wall.addColorStop(0, '#171127'); wall.addColorStop(0.55, '#2a1f3c'); wall.addColorStop(1, '#3b2c4a');
    c.fillStyle = wall;
    c.fillRect(0, 0, w, sea + 8);
    // Wallpaper stripes and a moulding.
    for (let x = 0; x < w; x += 36) {
      c.fillStyle = '#ffffff03';
      c.fillRect(x, 0, 14, sea - 250 * s);
    }
    c.fillStyle = '#4a3326';
    c.fillRect(0, sea - 262 * s, w, 6 * s);
    c.fillStyle = '#6b4a35';
    c.fillRect(0, sea - 262 * s, w, 2 * s);

    // Arched windows with a moon, stars and light falling in.
    for (let i = 0; i < wins; i++) {
      const fx = (i + 0.5) / wins;
      const ww = 110 * s, wh = 230 * s, wx = w * fx - ww / 2, wy = sea - 580 * s;
      const beam = c.createLinearGradient(0, wy, 0, sea);
      beam.addColorStop(0, '#9ec8ff1a'); beam.addColorStop(1, '#9ec8ff00');
      c.fillStyle = beam;
      c.beginPath();
      c.moveTo(wx, wy + wh);
      c.lineTo(wx + ww, wy + wh);
      c.lineTo(wx + ww + 160 * s, sea);
      c.lineTo(wx + 60 * s, sea);
      c.closePath();
      c.fill();
      c.fillStyle = '#120d1c';
      c.beginPath();
      c.arc(wx + ww / 2, wy, ww / 2 + 8 * s, Math.PI, 0);
      c.fill();
      c.fillRect(wx - 8 * s, wy, ww + 16 * s, wh + 8 * s);
      const sky = c.createLinearGradient(0, wy - ww / 2, 0, wy + wh);
      sky.addColorStop(0, '#0f1f3d'); sky.addColorStop(1, '#2a4d7a');
      c.fillStyle = sky;
      c.beginPath();
      c.arc(wx + ww / 2, wy, ww / 2, Math.PI, 0);
      c.fill();
      c.fillRect(wx, wy, ww, wh);
      for (let k = 0; k < 8; k++) {
        const twinkle = 0.4 + 0.6 * Math.abs(Math.sin(t * 1.5 + k * 1.3 + i));
        c.fillStyle = `rgba(255,255,255,${0.7 * twinkle})`;
        c.fillRect(wx + seed(k + i * 9) * ww, wy - ww / 3 + seed(k + 50 + i) * wh * 0.6, 2, 2);
      }
      if (i === wins - 1) {
        c.fillStyle = '#ffeaa7';
        c.beginPath();
        c.arc(wx + ww * 0.65, wy - 10 * s, 18 * s, 0, Math.PI * 2);
        c.fill();
        c.fillStyle = '#0f1f3d';
        c.beginPath();
        c.arc(wx + ww * 0.65 + 8 * s, wy - 14 * s, 15 * s, 0, Math.PI * 2);
        c.fill();
      }
      c.fillStyle = '#120d1c';
      c.fillRect(wx + ww / 2 - 2 * s, wy - ww / 2, 4 * s, wh + ww / 2);
      c.fillRect(wx, wy + wh / 3, ww, 4 * s);
      c.fillRect(wx, wy + (wh * 2) / 3, ww, 4 * s);
      c.fillStyle = '#5a3d28';
      c.fillRect(wx - 12 * s, wy + wh + 4 * s, ww + 24 * s, 6 * s);
    }

    }
    if (live) {
    // The clock, between the first two windows, with real hands.
    if (wins >= 2) {
      const cx = w * (1 / wins), cy = sea - 470 * s, r = 30 * s;
      c.fillStyle = '#3a2618';
      c.beginPath();
      c.arc(cx, cy, r + 6 * s, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = '#efe4c6';
      c.beginPath();
      c.arc(cx, cy, r, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = '#3a2618';
      for (let k = 0; k < 12; k++) c.fillRect(cx + Math.sin((k / 6) * Math.PI) * (r - 5 * s) - 1, cy - Math.cos((k / 6) * Math.PI) * (r - 5 * s) - 1, 3, 3);
      const d = new Date();
      const hand = (a: number, len: number, width: number, col: string): void => {
        c.strokeStyle = col;
        c.lineWidth = width;
        c.beginPath();
        c.moveTo(cx, cy);
        c.lineTo(cx + Math.sin(a) * len, cy - Math.cos(a) * len);
        c.stroke();
      };
      hand(((d.getHours() % 12) + d.getMinutes() / 60) * (Math.PI / 6), r * 0.5, 3 * s, '#1a1020');
      hand((d.getMinutes() + d.getSeconds() / 60) * (Math.PI / 30), r * 0.75, 2 * s, '#1a1020');
      hand(d.getSeconds() * (Math.PI / 30), r * 0.8, 1, '#c43a6a');
    }
    }
    if (!live) {
    // SILENCE sign between the next two windows.
    if (wins >= 3) {
      const sx = w * (2 / wins), sy = sea - 480 * s;
      c.fillStyle = '#1a1020';
      c.fillRect(sx - 56 * s, sy - 16 * s, 112 * s, 32 * s);
      c.fillStyle = '#c9a85a';
      c.fillRect(sx - 52 * s, sy - 12 * s, 104 * s, 24 * s);
      c.fillStyle = '#1a1020';
      c.font = `${Math.round(20 * s)}px "Debatillion VT"`;
      c.textAlign = 'center';
      c.fillText('SILENCE', sx, sy + 6 * s);
      c.textAlign = 'left';
    }

    // The long bookshelf along the wall.
    bookcase(c, 0, sea - 250 * s, w, 250 * s, 7, 0.5);
    }
    if (live) {
    // Hanging lamps, swinging a little.
    for (const fx of [0.25, 0.5, 0.75]) {
      const lx = w * fx + Math.sin(t * 0.8 + fx * 9) * 4;
      const ly = sea - 470 * s;
      c.strokeStyle = '#120d1c';
      c.lineWidth = 2;
      c.beginPath();
      c.moveTo(w * fx, 0);
      c.lineTo(lx, ly);
      c.stroke();
      const flicker = 0.85 + 0.15 * Math.sin(t * 11 + fx * 20) * Math.sin(t * 2.3);
      const glow = c.createRadialGradient(lx, ly + 20, 4, lx, ly + 20, 180 * s);
      glow.addColorStop(0, `rgba(255,209,102,${0.28 * flicker})`); glow.addColorStop(1, 'rgba(255,209,102,0)');
      c.fillStyle = glow;
      c.fillRect(lx - 180 * s, ly - 160 * s, 360 * s, 360 * s);
      c.fillStyle = '#c43a6a';
      c.beginPath();
      c.moveTo(lx - 22 * s, ly + 14 * s);
      c.lineTo(lx - 10 * s, ly);
      c.lineTo(lx + 10 * s, ly);
      c.lineTo(lx + 22 * s, ly + 14 * s);
      c.closePath();
      c.fill();
      c.fillStyle = '#ff5d8f';
      c.fillRect(lx - 10 * s, ly, 20 * s, 4 * s);
      c.fillStyle = `rgba(255,233,168,${flicker})`;
      c.fillRect(lx - 6 * s, ly + 14 * s, 12 * s, 4 * s);
    }
    }
    if (!live) {
    // A rug before the stairwell.
    c.fillStyle = '#5a1f2e';
    c.fillRect(w * 0.5 - 150, sea - 8, 300, 8);
    c.fillStyle = '#c9a85a';
    for (let x = w * 0.5 - 146; x < w * 0.5 + 146; x += 12) c.fillRect(x, sea - 6, 6, 2);
    this.desk(w * 0.22, sea - 1, w / 288);
    }
  }

  /** The reading desk: lamp, a stack of cards, a highlighter, an open tub. */
  private desk(x: number, y: number, s: number): void {
    const c = this.ctx!, t = this.time;
    c.save();
    c.translate(Math.round(x), Math.round(y));
    c.scale(s, s);
    const glow = c.createRadialGradient(22, -14, 1, 22, -14, 26);
    glow.addColorStop(0, `rgba(255,209,102,${0.35 + 0.05 * Math.sin(t * 9)})`); glow.addColorStop(1, 'rgba(255,209,102,0)');
    c.fillStyle = glow;
    c.fillRect(-6, -40, 56, 50);
    c.fillStyle = '#6b4a35';
    for (const [a, b, w, h] of [[0, -9, 34, 2], [1, -7, 2, 7], [31, -7, 2, 7], [3, -7, 28, 1], [22, -6, 8, 5]] as const) c.fillRect(a, b, w, h);
    c.fillStyle = '#8a6440';
    c.fillRect(0, -9, 34, 1);
    c.fillStyle = '#c9a85a';
    c.fillRect(25, -4, 2, 1);
    c.fillStyle = '#f4ecd8';
    c.fillRect(4, -11, 9, 2);
    c.fillRect(5, -12, 8, 1);
    c.fillStyle = '#a89f86';
    c.fillRect(5, -11, 7, 1);
    c.fillStyle = '#2b5f73';
    c.fillRect(-10, -6, 9, 6);
    c.fillStyle = '#e8dcc0';
    c.fillRect(-9, -8, 2, 3);
    c.fillRect(-6, -9, 2, 4);
    c.fillStyle = '#1a1020';
    c.fillRect(24, -18, 1, 9);
    c.fillRect(22, -10, 5, 1);
    c.fillStyle = '#ff5682';
    c.fillRect(21, -21, 7, 3);
    c.fillRect(22, -22, 5, 1);
    c.fillStyle = '#ffe14d';
    c.fillRect(15, -11, 4, 2);
    c.fillStyle = '#ff5d8f';
    c.fillRect(15, -11, 1, 2);
    c.restore();
  }

  /** A loose index card: it flips as it drifts, lines on one side,
   *  and the `glow` ones have a highlighted line. */
  private fish(x: number, y: number, s: number, dir = 1, glow = false): void {
    const c = this.ctx!;
    const flip = Math.cos(this.time * 2.2 + x * 0.03);
    c.save();
    c.globalAlpha = 0.65;
    c.translate(x, y + Math.sin(this.time * 1.6 + x * 0.02) * 4);
    c.rotate(Math.sin(this.time * 1.3 + x * 0.05) * 0.3 * dir);
    c.scale(s * 1.4, s * 1.4 * Math.max(0.15, Math.abs(flip)));
    const front = flip > 0;
    c.fillStyle = front ? '#3a4152' : '#2a303e';
    c.fillRect(-8, -5, 16, 10);
    c.fillStyle = front ? '#8a8676' : '#5a5a5e';
    c.fillRect(-7, -4, 14, 8);
    if (front) {
      c.fillStyle = '#b0414c';
      c.fillRect(-7, -4, 14, 1);
      c.fillStyle = glow ? '#ffe14d' : '#5e5a50';
      c.fillRect(-5, -1, 10, 1);
      c.fillStyle = '#5e5a50';
      c.fillRect(-5, 1, 7, 1);
    }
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
    for (let i = 0; i < (l.mobile ? 6 : 11); i++) {
      const d = i < (l.mobile ? 2 : 4) ? 75 + seed(i + 7) * 45 : this.cameraDepth + (seed(i + 7) - 0.5) * 400;
      const yy = worldY(d);
      if (yy < sea + 20 || yy < -20 || yy > h + 20) continue;
      const direction = i % 2 ? 1 : -1;
      const x = ((((seed(i + 32) * w + t * (4 + seed(i + 40) * 13) * direction) % (w + 60)) + w + 60) % (w + 60)) - 30;
      this.fish(x, yy, 0.6 + seed(i + 9) * 0.8, direction, this.cameraDepth > 600 && i % 7 === 0);
    }
    this.seaLife(worldY);
    if (!this.lowPower) this.ambient(worldY);
    if (this.cameraDepth > 3200) this.vaultFloor(worldY(7000));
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
    hero.style.opacity = this.phase === 'intro' ? '1' : this.phase === 'done' ? '0' : this.phase === 'preview' ? String(clamp((sea - 175) / 360, 0, 1)) : '0';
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
    const size = gold ? (l.mobile ? 64 : 96) : 64;
    mascot.style.width = `${size}px`;
    mascot.style.height = `${size}px`;
    mascot.style.left = `${this.mx * w - size / 2}px`;
    mascot.style.top = `${this.my * h - size / 2}px`;
  }

  /** The vault floor at 7,000 m: stone tiles and a round vault door that
   *  swings open (gold light behind it) on a One in a Debatillion. */
  private vaultFloor(floorY: number): void {
    const c = this.ctx!, w = this.w, h = this.h;
    if (floorY > h + 200) return;
    c.fillStyle = '#0a1220';
    c.fillRect(0, floorY, w, h - floorY + 400);
    for (let x = 0; x < w; x += 64) {
      for (let row = 0; row < 6; row++) {
        c.fillStyle = (x / 64 + row) % 2 ? '#0e1a2c' : '#0b1626';
        c.fillRect(x + (row % 2) * 32, floorY + row * 24, 62, 22);
      }
    }
    c.fillStyle = '#c9a85a55';
    c.fillRect(0, floorY, w, 2);
    // The door, set into the back wall just above the floor.
    this.vaultDoor(w / 2, floorY - 150, 0);
  }

  /** A round vault door; open from 0 (shut) to 1 (swung aside, gold light behind). */
  private vaultDoor(cx: number, cy: number, open: number): void {
    const c = this.ctx!, r = 130;
    c.fillStyle = '#05080f';
    c.beginPath();
    c.arc(cx, cy, r + 24, 0, Math.PI * 2);
    c.fill();
    if (open > 0) {
      const g = c.createRadialGradient(cx, cy, 10, cx, cy, r + 200 * open);
      g.addColorStop(0, `rgba(255,232,150,${0.95 * open})`);
      g.addColorStop(0.4, `rgba(255,209,102,${0.5 * open})`);
      g.addColorStop(1, 'rgba(255,209,102,0)');
      c.fillStyle = g;
      c.fillRect(cx - r - 260, cy - r - 260, (r + 260) * 2, (r + 260) * 2);
    }
    c.save();
    c.translate(cx - r * open * 0.9, cy);
    c.scale(1 - open * 0.75, 1);
    c.fillStyle = '#3a4656';
    c.beginPath();
    c.arc(0, 0, r, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = '#4f5d70';
    c.beginPath();
    c.arc(0, 0, r - 14, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = '#2a3442';
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2;
      c.fillRect(Math.cos(a) * (r - 7) - 3, Math.sin(a) * (r - 7) - 3, 6, 6);
    }
    // The wheel turns as the door unlocks.
    const spin = this.time * 0.2 + open * Math.PI * 2;
    c.strokeStyle = '#c9a85a';
    c.lineWidth = 6;
    for (let k = 0; k < 3; k++) {
      const a = spin + (k / 3) * Math.PI;
      c.beginPath();
      c.moveTo(Math.cos(a) * -48, Math.sin(a) * -48);
      c.lineTo(Math.cos(a) * 48, Math.sin(a) * 48);
      c.stroke();
    }
    c.fillStyle = '#c9a85a';
    c.beginPath();
    c.arc(0, 0, 14, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = '#1a1020';
    c.font = '15px "Debatillion VT"';
    c.textAlign = 'center';
    c.fillText('THE VAULT', 0, r - 26);
    c.textAlign = 'left';
    c.restore();
  }

  /** Moving light and life on top of the cached archive. */
  private ambient(worldY: (d: number) => number): void {
    const c = this.ctx!, t = this.time, w = this.w, h = this.h;
    const mid = Math.min(w, Math.max(560, Math.min(760, w * 0.42)));
    const left = (w - mid) / 2, right = w - left;
    const visible = (d0: number, d1: number): boolean => worldY(d1) > 0 && worldY(d0) < h;

    // The stacks: hanging lamps swing, their light cones sweep the shelves.
    if (visible(0, 520) && left > 100) {
      for (let i = 0; i < 4; i++) {
        const side = i % 2 ? right + (w - right) / 2 : left / 2;
        const top = worldY(120 + Math.floor(i / 2) * 330);
        if (top < -400 || top > h + 50) continue;
        const swing = Math.sin(t * 0.9 + i * 1.7) * 0.12;
        const lx = side + Math.sin(swing) * 60, ly = top + Math.cos(swing) * 60;
        c.strokeStyle = '#0d0910';
        c.lineWidth = 2;
        c.beginPath();
        c.moveTo(side, top - 200);
        c.lineTo(lx, ly);
        c.stroke();
        const flicker = 0.8 + 0.2 * Math.sin(t * 13 + i * 5) * Math.sin(t * 3.1 + i);
        c.save();
        c.translate(lx, ly);
        c.rotate(swing);
        const g = c.createLinearGradient(0, 0, 0, 360);
        g.addColorStop(0, `rgba(255,209,102,${0.22 * flicker})`);
        g.addColorStop(1, 'rgba(255,209,102,0)');
        c.fillStyle = g;
        c.beginPath();
        c.moveTo(-14, 6);
        c.lineTo(14, 6);
        c.lineTo(110, 360);
        c.lineTo(-110, 360);
        c.closePath();
        c.fill();
        c.fillStyle = '#ff5d8f';
        c.fillRect(-16, -2, 32, 8);
        c.fillStyle = `rgba(255,233,168,${flicker})`;
        c.fillRect(-6, 6, 12, 4);
        c.restore();
        // Dust turning in the beam.
        for (let k = 0; k < 14; k++) {
          const p = (t * 0.05 + seed(k + i * 31)) % 1;
          const dx = (seed(k + 7 + i) - 0.5) * 160 * p, dy = 20 + p * 320;
          c.fillStyle = `rgba(255,236,190,${0.5 * (1 - p) * flicker})`;
          c.fillRect(lx + dx + Math.sin(t + k) * 6, ly + dy, 2, 2);
        }
      }
    }

    // The files: a librarian's torch sweeps along the cabinets.
    if (visible(500, 1420)) {
      for (const [i, band0, band1] of [[0, 0, left], [1, right, w]] as const) {
        if (band1 - band0 < 100) continue;
        const x = band0 + (band1 - band0) * (0.5 + 0.45 * Math.sin(t * 0.25 + i * 2));
        const y = h * (0.35 + 0.2 * Math.sin(t * 0.17 + i));
        const g = c.createRadialGradient(x, y, 4, x, y, 140);
        g.addColorStop(0, 'rgba(160,230,255,0.18)');
        g.addColorStop(1, 'rgba(160,230,255,0)');
        c.fillStyle = g;
        c.fillRect(x - 140, y - 140, 280, 280);
      }
    }

    // The vault: tub labels breathe in and out.
    if (visible(1400, 7100)) {
      for (let i = 0; i < 18; i++) {
        const side = i % 2 ? right + seed(i + 3) * (w - right) : seed(i + 3) * left;
        const y = ((seed(i + 9) * h + t * 4) % h);
        const a = Math.max(0, Math.sin(t * (0.6 + seed(i) * 0.8) + i * 2));
        if (a < 0.05) continue;
        const col = i % 3 === 0 ? '255,209,102' : i % 3 === 1 ? '71,206,217' : '237,74,139';
        const g = c.createRadialGradient(side, y, 0, side, y, 46);
        g.addColorStop(0, `rgba(${col},${0.35 * a})`);
        g.addColorStop(1, `rgba(${col},0)`);
        c.fillStyle = g;
        c.fillRect(side - 46, y - 46, 92, 92);
      }
    }

    // Now and then a paper plane made from a flow sheet glides across.
    const cycle = 14, p = (t % cycle) / 5;
    if (p < 1 && !this.reduced) {
      const dir = Math.floor(t / cycle) % 2 ? 1 : -1;
      const x = dir > 0 ? -40 + p * (w + 80) : w + 40 - p * (w + 80);
      const y = h * 0.22 + Math.sin(p * Math.PI * 2) * 30 + p * 60;
      c.save();
      c.translate(x, y);
      c.scale(dir, 1);
      c.rotate(Math.cos(p * Math.PI * 2) * 0.15);
      c.fillStyle = '#e8dcc0';
      c.beginPath();
      c.moveTo(16, 0);
      c.lineTo(-12, -8);
      c.lineTo(-6, 0);
      c.lineTo(-12, 6);
      c.closePath();
      c.fill();
      c.fillStyle = '#a89f86';
      c.beginPath();
      c.moveTo(16, 0);
      c.lineTo(-6, 0);
      c.lineTo(-12, 6);
      c.closePath();
      c.fill();
      c.restore();
    }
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
    // One in a Debatillion: the vault door swings open behind the answer.
    if (tier === 'vault' && landed) {
      c.save();
      c.globalAlpha = 0.85;
      this.vaultDoor(x + 24, y + 20, clamp((now() - (this.goldLandAt || now())) / 1600, 0, 1));
      c.restore();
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