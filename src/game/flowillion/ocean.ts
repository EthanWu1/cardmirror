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
  [0, [29, 85, 128]], [150, [18, 58, 94]], [350, [11, 21, 38]], [800, [8, 16, 32]],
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

/** Debate-flavoured depth markers, at the same depths as the original's. */
const LANDMARKS: [number, string, 'L' | 'R'][] = [
  [60, 'the stock answers fade', 'L'], [200, 'most of the room stops here', 'R'],
  [332, 'past the first-year files', 'R'], [385, 'the coaches prep below here', 'L'],
  [535, 'backfiles from three seasons ago', 'R'], [660, 'cross-ex pressure: 67x', 'L'],
  [800, 'the backfile drift zone', 'R'], [1040, 'THE CASELIST ZONE', 'L'],
  [1240, 'kritik territory', 'R'], [1550, 'theory debaters duel here', 'L'],
  [1850, 'deep cut territory', 'R'], [2150, 'cards nobody has highlighted', 'L'],
  [2500, 'the tubs are cold and utterly dark', 'R'], [3000, 'THE ARCHIVE ZONE', 'L'],
  [3800, 'a lost 1AC rests here', 'R'], [4400, 'old judges patrol the plain', 'L'],
  [4900, 'the evidence plain stretches out', 'R'], [5500, 'deeper than most prep survives', 'L'],
  [6000, 'THE VAULT', 'R'], [6500, 'named for the final round. fitting.', 'L'],
  [7000, 'the vault floor: a perfect round ends here', 'R'],
];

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
function plant(c: Ctx, x: number, base: number, height: number, phase: number, color: string): void {
  const count = Math.floor(height / 12);
  c.fillStyle = color;
  for (let i = 0; i < count; i++) {
    const y = base - i * 12;
    const xx = x + Math.round(Math.sin(i * 0.36 + phase) * 3) * 2;
    c.fillRect(xx - 2, y - 12, 4, 16);
    if (i < 2) continue;
    const leaf = (1 - i / count) * 11 + 9;
    for (const dir of [-1, 1]) {
      poly(c, [[xx, y], [xx + dir * leaf * 0.3, y - 5], [xx + dir * leaf * 0.7, y - 6], [xx + dir * (leaf + 2), y - 17], [xx + dir * leaf, y - 20], [xx + dir * leaf * 0.45, y - 12], [xx, y - 5]], color);
    }
  }
}
function tendril(c: Ctx, x: number, y: number, height: number, phase: number, color: string): void {
  c.fillStyle = color;
  for (let j = 0; j < height; j += 4) {
    const xx = x + Math.sin(j * 0.038 + phase) * 8 + Math.sin(j * 0.1) * 2;
    c.fillRect(step(xx), y - j, 3, 6);
    if (j % 28 === 0) c.fillRect(step(xx) + 2, y - j - 4, 3, 7);
  }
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
  g.addColorStop(0, '#081728'); g.addColorStop(0.12, '#2379a9'); g.addColorStop(0.54, '#194f70'); g.addColorStop(1, '#071322');
  c.fillStyle = g; c.fillRect(0, 0, 384, 688);
  for (const [x, dx] of [[145, -125], [170, -88], [250, 95]] as const) poly(c, [[x, 40], [x + 8, 40], [x + dx + 24, 430], [x + dx, 430]], '#8dcade17');
  grain(c, 384, 688, 1, 1);
  for (const [x, y, h, p] of [[45, 608, 400, 1], [365, 610, 430, 2], [70, 595, 260, 4], [327, 625, 250, 8]] as const) plant(c, x, y, h, p, '#0b2c43');
  poly(c, [[0, 365], [38, 397], [52, 474], [92, 482], [80, 541], [109, 548], [90, 601], [116, 610], [121, 688], [0, 688]], '#081a2c');
  poly(c, [[384, 340], [363, 330], [348, 370], [322, 375], [328, 403], [304, 412], [316, 435], [353, 446], [338, 490], [370, 521], [334, 560], [327, 688], [384, 688]], '#081a2c');
  for (const [x, y, h, p] of [[21, 605, 452, 1], [8, 625, 280, 5], [58, 624, 242, 7], [287, 620, 260, 9], [355, 602, 190, 3]] as const) plant(c, x, y, h, p, '#041323');
  for (let j = 0; j < 6; j++) tendril(c, 70 + j * 7, 612, 38 + n(j) * 80, j, '#041323');
  poly(c, [[0, 620], [51, 616], [85, 630], [143, 637], [174, 642], [231, 641], [273, 635], [317, 623], [384, 616], [384, 688], [0, 688]], '#050f1c');
  for (let i = 0; i < 45; i++) {
    const x = 22 + n(i + 11) * 340;
    const y = 220 + n(i + 28) * 380;
    c.fillStyle = '#74bad638'; c.fillRect(step(x), step(y), 2, 2);
    if (i % 5 === 0) { c.strokeStyle = '#81bed74d'; c.lineWidth = 1; c.strokeRect(step(x), step(y), 4, 4); }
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
  const shapes: [number[][], string][] = [
    [[[0, 410], [25, 447], [28, 497], [47, 552], [56, 640], [77, 688], [0, 688]], '#020a13'],
    [[[36, 610], [48, 418], [61, 331], [71, 342], [79, 422], [89, 480], [101, 688]], '#061322'],
    [[[276, 688], [278, 431], [290, 358], [308, 352], [317, 452], [326, 502], [329, 688]], '#061322'],
    [[[384, 359], [367, 382], [359, 430], [350, 474], [348, 529], [339, 577], [334, 688], [384, 688]], '#020a13'],
  ];
  for (const [pts, col] of shapes) poly(c, pts, col);
  for (const [x, y, h, ph] of [[12, 455, 242, 1], [32, 553, 200, 3], [346, 428, 255, 4], [362, 491, 210, 8], [100, 684, 88, 9], [284, 688, 122, 10]] as const) tendril(c, x, y, h, ph, '#03101b');
}
function paintTrench(c: Ctx): void {
  const g = c.createLinearGradient(0, 0, 0, 688);
  g.addColorStop(0, '#102334'); g.addColorStop(0.36, '#081522'); g.addColorStop(1, '#02060e');
  c.fillStyle = g; c.fillRect(0, 0, 384, 688); grain(c, 384, 688, 8, 1.7);
  for (let side = 0; side < 2; side++) for (let row = -1; row < 13; row++) for (let col = 0; col < 3; col++) {
    const k = row * 7 + col + side * 97;
    const x = col * 27 - 22 + n(k + 8) * 12, y = row * 58 + n(k + 91) * 18, w = 29 + n(k + 14) * 25, h = 39 + n(k + 65) * 35;
    const pts = [[x, y + 8], [x + w * 0.45, y], [x + w, y + 8], [x + w + 4, y + h * 0.64], [x + w * 0.68, y + h], [x + 4, y + h - 2], [x - 5, y + h * 0.52]];
    const tf = (arr: number[][]): number[][] => arr.map(([a, b]) => [side ? 384 - a! : a!, b!]);
    poly(c, tf(pts), '#01060d');
    poly(c, tf(pts.map(([a, b]) => [a! + 2, b! + 2])), '#0b1927');
    poly(c, tf([[x + 4, y + 11], [x + w * 0.45, y + 3], [x + w - 3, y + 11], [x + w * 0.63, y + 17], [x + w * 0.55, y + h * 0.5], [x + 7, y + h - 8], [x + 8, y + h * 0.53], [x - 1, y + h * 0.42]]), '#172b3c');
    poly(c, tf([[x + 8, y + h * 0.54], [x + w * 0.44, y + h * 0.44], [x + w * 0.55, y + h * 0.64], [x + w - 3, y + h * 0.76], [x + w * 0.65, y + h - 2], [x + 9, y + h - 4]]), '#0b1c2b');
    if (n(k + 12) > 0.65) for (let j = 0; j < 3; j++) {
      c.fillStyle = n(k + 14) > 0.5 ? '#47ced9aa' : '#ed4a8ba0';
      const xx = x + w * 0.42 + n(j + k) * 8;
      c.fillRect(step(side ? 384 - xx : xx), step(y + h * 0.3 + j * 4), 2, 2);
    }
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
    for (const [index, start, end, alpha] of [[0, 40, 470, 0.45], [1, 480, 2620, 0.5], [2, 2950, 7060, 0.55]] as const) {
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

  private cloud(x: number, y: number, s: number): void {
    const c = this.ctx!;
    c.fillStyle = '#eaf6fa';
    for (const [a, b, w, h] of [[0, 4, 5, 2], [2, 3, 7, 3], [4, 1, 5, 5], [6, 0, 4, 5], [9, 2, 4, 4], [12, 3, 5, 2], [15, 4, 5, 1], [1, 5, 6, 1], [8, 5, 5, 1]] as const) c.fillRect(Math.round(x + a * s), Math.round(y + b * s), w * s, h * s);
    c.fillStyle = '#c8e0e8';
    for (const [a, b, w, h] of [[1, 5, 4, 1], [5, 4, 2, 1], [8, 5, 4, 1], [13, 4, 3, 1]] as const) c.fillRect(x + a * s, y + b * s, w * s, h * s);
  }

  /** The boat, with a debate-podium flag instead of a sail. */
  private boat(x: number, y: number, s: number): void {
    const c = this.ctx!;
    c.save();
    c.translate(Math.round(x), Math.round(y));
    c.scale(s, s);
    c.fillStyle = '#061e2c';
    for (const [a, b, w, h] of [[0, -5, 2, 3], [1, -6, 3, 5], [3, -4, 23, 3], [4, -1, 20, 1], [5, 0, 18, 1], [23, -5, 4, 2], [26, -7, 4, 1], [25, -6, 3, 2], [10, -10, 10, 1], [11, -9, 2, 5], [17, -9, 2, 5], [14, -20, 1, 11]] as const) c.fillRect(a, b, w, h);
    c.fillStyle = '#ff5682';
    for (const [a, b, w, h] of [[9, -17, 5, 3], [10, -19, 4, 2], [8, -16, 6, 2], [7, -15, 3, 1]] as const) c.fillRect(a, b, w, h);
    c.fillStyle = '#e6386a';
    c.fillRect(8, -15, 6, 1);
    c.fillStyle = '#9cc9d8';
    c.fillRect(13, -9, 1, 3);
    c.fillRect(16, -9, 1, 3);
    c.restore();
  }

  private fish(x: number, y: number, s: number, dir = 1, glow = false): void {
    const c = this.ctx!;
    c.save();
    c.translate(x, y);
    c.scale(dir * s, s);
    c.fillStyle = glow ? '#0b515e' : '#031522';
    c.beginPath();
    c.ellipse(0, 0, 8, 3.5, 0, 0, Math.PI * 2);
    c.fill();
    c.beginPath();
    c.moveTo(-7, 0);
    c.lineTo(-14, -4);
    c.lineTo(-14, 4);
    c.closePath();
    c.fill();
    if (glow) {
      c.fillStyle = '#52cdd6';
      c.fillRect(4, -1, 1, 1);
    }
    c.restore();
  }

  private bubble(x: number, y: number, r: number, alpha = 0.5): void {
    const c = this.ctx!;
    c.strokeStyle = `rgba(173,218,238,${alpha})`;
    c.lineWidth = 1;
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.stroke();
    if (r > 4) {
      c.strokeStyle = `rgba(224,247,255,${alpha * 0.7})`;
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
      const sky = c.createLinearGradient(0, sea - 620, 0, sea);
      sky.addColorStop(0, '#81cbe8'); sky.addColorStop(0.6, '#a8dcef'); sky.addColorStop(1, '#f1f9ff');
      c.fillStyle = sky;
      c.fillRect(0, 0, w, sea + 8);
      if (l.mobile) {
        const sunX = w * 0.79, sunY = sea - 151;
        c.fillStyle = '#ffdf85'; c.fillRect(sunX, sunY, 38, 38);
        c.fillStyle = '#ffeaa7'; c.fillRect(sunX - 4, sunY + 8, 46, 22);
        this.cloud(40, sea - 147, 6.5); this.cloud(210, sea - 140, 3.5); this.cloud(142, sea - 105, 4); this.cloud(-25, sea - 100, 3); this.cloud(335, sea - 110, 5);
      } else {
        const sy = sea - 600, sunX = w * 0.84, sunY = sy + 80;
        c.fillStyle = '#ffdf85'; c.fillRect(sunX, sunY, 128, 128);
        c.fillStyle = '#ffeaa7'; c.fillRect(sunX - 8, sunY + 12, 144, 104);
        this.cloud(w * 0.1, sy + 20, 24); this.cloud(w * 0.54, sy + 40, 13); this.cloud(w * 0.36, sy + 205, 17); this.cloud(-120, sy + 215, 12); this.cloud(w * 0.85, sy + 230, 16);
      }
      this.boat(w * 0.25, sea + 3, w / 288);
    }
    for (let y = Math.max(0, Math.floor(sea) - 3); y < h; y += 6) {
      const d = Math.max(0, this.cameraDepth + (y - l.height / 2) / 2);
      c.fillStyle = `rgb(${colorAt(d).join(',')})`;
      c.fillRect(0, y, w, 7);
    }
    if (sea > -10 && sea < h + 10) {
      c.fillStyle = '#1d5580';
      c.beginPath();
      c.moveTo(0, sea + 8);
      for (let x = 0; x <= w + 12; x += 12) c.lineTo(x, sea + Math.sin(x * 0.011 + t * 0.7) * 3 + Math.sin(x * 0.024 - t * 0.3) * 2);
      c.lineTo(w, sea + 14);
      c.lineTo(0, sea + 14);
      c.fill();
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
      c.fillStyle = '#040912df';
      c.fillRect(-108, -8, 137, 22);
      c.beginPath();
      c.moveTo(-108, -8);
      c.lineTo(-132, 14);
      c.lineTo(-108, 14);
      c.fill();
      for (let i = 0; i < 3; i++) c.fillRect(-92 + i * 34, -22, 8, 14);
      c.fillRect(58, -4, 60, 18);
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
    const school = this.sprites.schooler;
    if (tier === 'uncommon' && school?.complete) {
      for (const [dx, dy] of [[-64, -26], [-88, 10], [64, -18], [88, 18], [-40, 34], [44, 38]] as const) {
        c.save();
        c.translate(x + dx, y + dy + Math.sin(t * 4 + dx) * 6);
        c.scale(dx > 0 ? -1 : 1, 1);
        c.drawImage(school, -16, -16, 32, 32);
        c.restore();
      }
    }
    const krill = this.sprites.krill;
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
