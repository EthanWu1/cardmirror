/**
 * The Debatillion backdrop: the night train. A small night planet sits low
 * in the middle of the screen (after Krillion Geography's little world) and
 * a steam train rides along its top. Every point of score carries the train
 * further right: 10 units of "distance" per point, as the game counts it,
 * past a station every 100 points, from HOME to NATIONALS at 600 and the
 * end of the line at 700. The scenery changes by region: the home town,
 * farmland, forest, snowy mountains, desert, the city, and the great
 * terminal hall at Nationals.
 *
 * Painted on one half-resolution canvas so every shape lands on a 2 px
 * grid. The DOM overlays (title, prompt card, landing card, tier posts,
 * buddy) are passed in and pinned to the scene here.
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
/** Snap to the 2 px pixel grid. */
const px = (v: number): number => Math.round(v / 2) * 2;
type Ctx = CanvasRenderingContext2D;
type RGB = [number, number, number];
const rgba = (c: RGB, a: number): string => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

/** Screen px per unit of distance (10 units to a point). */
const K = 3.2;
/** Screen px to units of distance. */
const u = (pxs: number): number => pxs / K;
/** The stations, one every 100 points. */
export const STOPS: [number, string][] = [
  [0, 'HOME'], [1000, 'LOCALS'], [2000, 'INVITATIONAL'], [3000, 'REGIONALS'], [4000, 'STATE'], [5000, 'TOC'], [6000, 'NATIONALS'],
];
export const NATIONALS = 6000;
export const LINE_END = 7000;

/** The last station a score has reached: "HOME", "LOCALS" … "NATIONALS". */
export function stationFor(points: number): string {
  let name = STOPS[0]![1];
  for (const [s, n] of STOPS) if (points * 10 >= s) name = n;
  return name;
}

interface Region { rim: string; lit: string; glow: RGB; far: string; mid: string; amp: number; shape: 'hills' | 'pines' | 'peaks' | 'mesa' | 'towers' }
const REGIONS: Region[] = [
  { rim: '#0e1628', lit: '#24365a', glow: [64, 110, 200], far: '#132038', mid: '#0e1628', amp: 60, shape: 'hills' },
  { rim: '#141a2c', lit: '#8a4e22', glow: [210, 140, 70], far: '#16182a', mid: '#0e1220', amp: 40, shape: 'hills' },
  { rim: '#0a1220', lit: '#1a2a48', glow: [50, 90, 170], far: '#0e1a2c', mid: '#0a1220', amp: 80, shape: 'pines' },
  { rim: '#30466e', lit: '#b0c4e0', glow: [120, 160, 230], far: '#24365a', mid: '#132038', amp: 270, shape: 'peaks' },
  { rim: '#2a1e18', lit: '#b0682c', glow: [230, 140, 60], far: '#2a1e18', mid: '#1a120e', amp: 140, shape: 'mesa' },
  { rim: '#0e1628', lit: '#30466e', glow: [220, 150, 80], far: '#132038', mid: '#0e1628', amp: 190, shape: 'towers' },
  { rim: '#1a1410', lit: '#8a4e22', glow: [235, 175, 90], far: '#1a1a2a', mid: '#0e1220', amp: 50, shape: 'hills' },
];
const regionAt = (s: number): number => clamp(Math.floor(s / 1000), 0, REGIONS.length - 1);
/** Region glow blended across the borders. */
function glowAt(s: number): RGB {
  const r = regionAt(s), into = s - r * 1000;
  const a = REGIONS[r]!.glow;
  if (into > 780 && r < REGIONS.length - 1) {
    const b = REGIONS[r + 1]!.glow, t = (into - 780) / 220;
    return a.map((v, i) => Math.round(mix(v, b[i]!, t))) as RGB;
  }
  return a;
}

type Kind = 'house' | 'tree' | 'lamp' | 'fence' | 'barn' | 'hay' | 'windmill' | 'pine' | 'snowpine' | 'rock' | 'cactus' | 'tower' | 'billboard';
interface Prop { s: number; kind: Kind; v: number }
const PROPS: Prop[] = [];
{
  const pick = (r: number, v: number): Kind => {
    const table: Kind[][] = [
      ['house', 'house', 'tree', 'tree', 'lamp'],
      ['fence', 'fence', 'hay', 'tree', 'barn', 'windmill'],
      ['pine', 'pine', 'pine', 'tree'],
      ['snowpine', 'snowpine', 'rock'],
      ['cactus', 'cactus', 'rock', 'rock'],
      ['tower', 'tower', 'lamp', 'billboard'],
      ['lamp', 'tower'],
    ];
    const row = table[r]!;
    return row[Math.floor(v * row.length)]!;
  };
  let s = -u(1900), i = 0;
  while (s < LINE_END + 600) {
    const near = STOPS.some(([st]) => Math.abs(s - st) < u(380)) || (s > NATIONALS - u(420) && s < NATIONALS + u(780));
    const r = regionAt(Math.max(0, s));
    if (!near) PROPS.push({ s, kind: pick(r, seed(i * 7 + 1)), v: seed(i * 13 + 5) });
    s += u((r === 2 ? 22 : r === 5 ? 44 : r === 4 ? 70 : 40) + seed(i * 3 + 2) * 50);
    i++;
  }
}

export interface SceneOverlays {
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

interface Particle { x: number; y: number; vx: number; vy: number; life: number; color: string; kind?: 'puff' | 'spark' | 'confetti'; r?: number }
interface CameraJob { from: number; to: number; start: number; duration: number; ease: (t: number) => number }

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const FONT = '"Debatillion VT"';

export class Train {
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
  private cards: HTMLCanvasElement[] = [];
  /** Planet geometry for this frame. */
  private R = 800;
  private cx = 0;
  private cy = 0;
  private hy = 0;
  private camS = 0;
  private prevCamS = 0;
  private speed = 0;
  private introAmt = 1;
  private puffClock = 0;
  private chimney = { x: 0, y: 0 };
  /** When the train first reached Nationals this game (0: not yet). */
  private arrivedAt = 0;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly o: SceneOverlays, sprites: Record<string, string>) {
    let ctx: Ctx | null = null;
    try {
      ctx = canvas.getContext('2d', { alpha: false });
    } catch {
      ctx = null;
    }
    this.ctx = ctx;
    this.reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (ctx) {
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

  /** Where the planet's top sits on screen. */
  private horizonTarget(): number {
    const l = this.layout();
    if (this.phase === 'intro') {
      const introTop = this.o.intro.offsetTop || l.height - 190;
      return Math.max(l.height * 0.5, introTop - 64);
    }
    return l.height - (l.mobile ? 118 : 140);
  }

  /** The height the answer chip rides at, above the train. */
  chipY(): number {
    return (this.hy || this.horizonTarget()) - 150;
  }

  private anchor(): number {
    const l = this.layout(), cardHeight = this.o.promptCard.offsetHeight || 180;
    return Math.max(8, Math.min(l.mobile ? 150 : 190, (this.horizonTarget() - 100 - cardHeight) / 2));
  }

  resize(): void {
    this.w = this.canvas.clientWidth || (typeof innerWidth === 'number' ? innerWidth : 1024);
    this.h = this.canvas.clientHeight || (typeof innerHeight === 'number' ? innerHeight : 768);
    if (this.ctx) {
      this.canvas.width = Math.ceil(this.w / 2);
      this.canvas.height = Math.ceil(this.h / 2);
      this.ctx.setTransform(0.5, 0, 0, 0.5, 0, 0);
      this.ctx.imageSmoothingEnabled = false;
    }
    this.hy = 0;
    this.draw();
  }

  moveCamera(to: number, duration = 2200, ease = easeInOut): void {
    this.cameraTarget = to;
    this.cameraJob = { from: this.cameraDepth, to, start: now(), duration: this.reduced ? 1 : duration, ease };
  }

  setPhase(phase: Phase): void {
    this.phase = phase;
    if (phase === 'intro') {
      // Back at the home platform: a long ride back is a cut, not a rewind.
      if (Math.abs(this.cameraDepth + 45) > 600) {
        this.cameraDepth = this.cameraTarget = -45;
        this.cameraJob = null;
      } else this.moveCamera(-45, 700);
      this.arrivedAt = 0;
    }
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
    this.moveCamera(depth + 30, 1600);
  }

  drop(oldDepth: number, tier: string | null, score: number, progress: number): void {
    this.cameraJob = null;
    this.fx = { tier, progress, startDepth: oldDepth };
    const eased = tier === 'common' ? (1 - Math.cos(Math.PI * progress)) / 2 : easeInOut(progress);
    const to = oldDepth + score * 10;
    this.depth = mix(oldDepth, to, eased);
    this.cameraDepth = this.depth + 30;
    this.cameraTarget = to + 30;
    this.target = to;
    this.draw();
  }

  typeAt(x: number, y: number, count = 2): void {
    if (this.reduced || !this.ctx) return;
    for (let i = 0; i < count; i++) this.particles.push({ x: x + (Math.random() - 0.5) * 8, y: y + Math.random() * 10, vx: (Math.random() - 0.5) * 10, vy: -40 - Math.random() * 20, life: 1, color: Math.random() < 0.5 ? '#fff3d4' : '#8aa2c8', kind: 'spark' });
  }

  burst(color = '#526c9a', count = 30): void {
    if (this.reduced || !this.ctx) return;
    const l = this.layout();
    for (let i = 0; i < (this.lowPower ? count / 3 : count); i++) this.particles.push({ x: l.center, y: this.chipY(), vx: (Math.random() - 0.5) * 240, vy: (Math.random() - 0.5) * 240 - 60, life: 1, color });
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
        if (p.kind === 'puff') {
          p.r = (p.r ?? 4) + dt * 7;
          p.vy *= 1 - dt * 0.8;
          p.life -= dt * 0.9;
        } else if (p.kind === 'confetti') {
          p.x += Math.sin(this.time * 4 + p.life * 20) * 0.6;
          p.life -= dt * 0.2;
        } else {
          if (p.kind !== 'spark') p.vy += 110 * dt;
          p.life -= dt * 0.65;
        }
      }
      this.particles = this.particles.filter((p) => p.life > 0);
      this.steam(dt);
      this.draw();
    }
    this.frame = requestAnimationFrame((x) => this.tick(x));
  }

  /** Smoke from the chimney: a lazy curl at rest, a stream at speed, left behind as the train runs. */
  private steam(dt: number): void {
    if (this.reduced || !this.ctx || !this.chimney.x) return;
    const v = Math.abs(this.speed);
    this.puffClock += dt * (this.lowPower ? 1 : 1.6 + Math.min(18, v / 60));
    while (this.puffClock > 1) {
      this.puffClock -= 1;
      this.particles.push({ x: this.chimney.x, y: this.chimney.y, vx: -this.speed * K * 0.85 - 6 - Math.random() * 6, vy: -30 - Math.random() * 16, life: 1, color: '#b0c4e0', kind: 'puff', r: 4 + Math.random() * 3 });
    }
  }

  draw(): void {
    const l = this.layout();
    this.R = clamp(this.w * 1.35, 900, 2600);
    const target = this.horizonTarget();
    this.hy = this.hy ? mix(this.hy, target, 1 - Math.exp(-6 * this.dt)) : target;
    if (Math.abs(this.hy - target) < 0.5) this.hy = target;
    this.cx = l.center;
    this.cy = this.hy + this.R;
    const c0 = this.cameraDepth;
    // Play: your engine sits a little right of centre. Title (-45): the train waits at the HOME platform.
    this.camS = c0 >= 30 ? c0 - 30 - u(80) : mix(-u(150), -u(80), clamp((c0 + 45) / 75, 0, 1));
    this.speed = this.dt > 0 ? mix(this.speed, (this.camS - this.prevCamS) / this.dt, 0.3) : 0;
    this.prevCamS = this.camS;
    this.introAmt = mix(this.introAmt, this.phase === 'intro' ? 1 : 0, 1 - Math.exp(-5 * this.dt));
    if (this.depth >= NATIONALS && !this.arrivedAt) this.arrive();
    else if (this.depth < NATIONALS - 10) this.arrivedAt = 0;
    const c = this.ctx;
    if (c) this.paint(c, l);
    this.placeOverlays(l);
  }

  /** A point on the planet's surface (lifted by `lift` px), with its tilt. */
  private at(s: number, lift = 0): { x: number; y: number; a: number } {
    const a = ((s - this.camS) * K) / this.R;
    return { x: this.cx + Math.sin(a) * (this.R + lift), y: this.cy - Math.cos(a) * (this.R + lift), a };
  }

  /** Draw something standing on the planet at distance s, in its own upright frame. */
  private place(s: number, draw: (c: Ctx) => void, margin = 220): void {
    const p = this.at(s);
    if (Math.abs(p.a) > 1.45 || p.x < -margin || p.x > this.w + margin || p.y > this.h + margin) return;
    const c = this.ctx!;
    c.save();
    c.translate(px(p.x), px(p.y));
    if (Math.abs(p.a) > 0.003) c.rotate(p.a);
    draw(c);
    c.restore();
  }

  private paint(c: Ctx, l: ReturnType<Train['layout']>): void {
    const w = this.w, h = this.h, glow = glowAt(Math.max(0, this.camS));
    // The sky: near black above, the region's light along the horizon.
    const sky = c.createLinearGradient(0, 0, 0, this.hy + 40);
    sky.addColorStop(0, '#03050c');
    sky.addColorStop(0.55, '#03050c');
    sky.addColorStop(1, rgba([Math.round(glow[0] * 0.26 + 6), Math.round(glow[1] * 0.26 + 8), Math.round(glow[2] * 0.26 + 20)], 1));
    c.fillStyle = sky;
    c.fillRect(0, 0, w, h);
    this.stars(c);
    this.moon(c);
    this.searchlights(c);
    if (this.introAmt > 0.02 && w >= 1100) this.postcards(c);
    // A soft glow around the little world.
    const halo = c.createRadialGradient(this.cx, this.cy, this.R - 10, this.cx, this.cy, this.R + 150);
    halo.addColorStop(0, rgba(glow, 0.32));
    halo.addColorStop(0.25, rgba(glow, 0.12));
    halo.addColorStop(1, rgba(glow, 0));
    c.fillStyle = halo;
    c.fillRect(this.cx - this.R - 160, this.hy - 160, (this.R + 160) * 2, this.R + 320);
    this.ranges(c, 0.45, 1, 'far');
    this.ranges(c, 0.7, 0.55, 'mid');
    this.planet(c);
    this.wires(c);
    for (const p of PROPS) this.place(p.s, (cc) => this.prop(cc, p));
    this.kmPosts(c);
    for (const [s, name] of STOPS) if (s !== NATIONALS) this.station(s, name);
    this.terminal();
    this.bufferStop();
    this.track(c);
    this.signals();
    this.train(c);
    if (this.arrivedAt) this.fireworks(c);
    if (this.fx && (this.phase === 'plunge' || (this.phase === 'landed' && this.fx.tier === 'vault'))) this.drawEffect(l);
    for (const p of this.particles) {
      c.globalAlpha = Math.max(0, p.life) * (p.kind === 'puff' ? 0.28 : 1);
      c.fillStyle = p.color;
      if (p.kind === 'puff') this.disc(c, p.x, p.y, p.r ?? 4);
      else if (p.kind === 'confetti') c.fillRect(px(p.x), px(p.y), 4, Math.abs(Math.sin(this.time * 6 + p.x)) > 0.5 ? 6 : 2);
      else c.fillRect(px(p.x), px(p.y), p.kind === 'spark' ? 2 : 4, p.kind === 'spark' ? 2 : 4);
    }
    c.globalAlpha = 1;
    const introTop = this.o.intro.offsetTop || l.height - 190;
    const fadeTop = this.phase === 'intro' ? introTop + 30 : l.height - 60;
    const fade = c.createLinearGradient(0, fadeTop, 0, fadeTop + 110);
    fade.addColorStop(0, '#03050c00'); fade.addColorStop(0.5, '#03050cd0'); fade.addColorStop(1, '#03050c');
    c.fillStyle = fade;
    c.fillRect(0, fadeTop, w, h - fadeTop);
  }

  /** A filled circle built from 2 px rows, so it stays pixel art. */
  private disc(c: Ctx, x: number, y: number, r: number): void {
    const cx = px(x), cy = px(y), rr = Math.max(2, px(r));
    for (let dy = -rr; dy < rr; dy += 2) {
      const m = dy + 1, half = px(Math.sqrt(Math.max(0, rr * rr - m * m)));
      if (half > 0) c.fillRect(cx - half, cy + dy, half * 2, 2);
    }
  }

  // ---- sky
  private stars(c: Ctx): void {
    const n = this.lowPower ? 70 : 190, t = this.time, W = this.w + 200;
    for (let i = 0; i < n; i++) {
      const x = ((seed(i + 11) * W - this.camS * K * 0.03) % W + W) % W - 100;
      const y = seed(i + 71) * (this.hy - 30);
      const tw = 0.55 + 0.45 * Math.sin(t * (0.8 + seed(i) * 2) + i);
      const a = tw * (0.25 + seed(i + 5) * 0.6) * clamp((this.hy - 20 - y) / 160, 0.15, 1);
      c.fillStyle = `rgba(${seed(i + 2) > 0.85 ? '255,243,212' : seed(i + 2) > 0.65 ? '176,196,224' : '212,224,240'},${a})`;
      c.fillRect(px(x), px(y), 2, 2);
      if (seed(i + 9) > 0.95) {
        c.fillStyle = `rgba(212,224,240,${a * 0.45})`;
        c.fillRect(px(x) - 2, px(y), 6, 2);
        c.fillRect(px(x), px(y) - 2, 2, 6);
      }
    }
    const cycle = 11, p = (t % cycle) / 0.9;
    if (p < 1 && !this.reduced) {
      const k = Math.floor(t / cycle), x0 = seed(k + 5) * this.w * 0.8, y0 = 40 + seed(k + 8) * this.hy * 0.35;
      for (let i = 0; i < 10; i++) {
        c.fillStyle = `rgba(255,243,212,${(1 - i / 10) * (1 - p)})`;
        c.fillRect(px(x0 + p * 240 - i * 8), px(y0 + p * 80 - i * 3), 2, 2);
      }
    }
  }

  private moon(c: Ctx): void {
    const l = this.layout();
    const x = px(this.w - l.rail - Math.min(170, this.w * 0.12) - (l.mobile ? 30 : 0)), y = px(l.mobile ? 150 : Math.max(70, this.hy * 0.16));
    for (const [r, a] of [[70, 0.04], [50, 0.06], [36, 0.09]] as const) {
      c.fillStyle = `rgba(255,243,212,${a})`;
      this.disc(c, x, y, r);
    }
    c.fillStyle = '#fff3d4';
    this.disc(c, x, y, 24);
    c.fillStyle = '#fff3d4';
    this.disc(c, x - 4, y - 4, 18);
    c.fillStyle = '#ffe9b0';
    for (const [dx, dy, r] of [[7, -4, 5], [-8, 7, 4], [4, 10, 3], [-3, -11, 3]] as const) this.disc(c, x + dx, y + dy, r);
  }

  /** Searchlights over Nationals, sweeping the sky as you get close. */
  private searchlights(c: Ctx): void {
    const near = clamp((this.camS - (NATIONALS - 1600)) / 900, 0, 1) * (this.camS < LINE_END + 400 ? 1 : 0);
    if (near <= 0) return;
    const p = this.at(NATIONALS + u(144));
    for (let i = 0; i < 4; i++) {
      const a = Math.sin(this.time * (0.35 + i * 0.07) + i * 1.7) * 0.5 + (i - 1.5) * 0.22 + p.a;
      c.save();
      c.translate(p.x + (i - 1.5) * 90, p.y - 60);
      c.rotate(a);
      const g = c.createLinearGradient(0, 0, 0, -this.h);
      g.addColorStop(0, `rgba(255,243,212,${0.16 * near})`);
      g.addColorStop(1, 'rgba(255,243,212,0)');
      c.fillStyle = g;
      c.beginPath();
      c.moveTo(-6, 0);
      c.lineTo(6, 0);
      c.lineTo(80, -this.h);
      c.lineTo(-80, -this.h);
      c.closePath();
      c.fill();
      c.restore();
    }
  }

  /** Mountain ranges standing behind the little world, moving slower than it. */
  private ranges(c: Ctx, p: number, amp: number, layer: 'far' | 'mid'): void {
    const R = this.R, steps = 260, span = Math.min(1.5, Math.asin(Math.min(1, (this.w / 2 + 80) / R)) + 0.15);
    const pts: { x: number; y: number; hgt: number; reg: Region; q: number }[] = [];
    for (let i = 0; i <= steps; i++) {
      const th = -span + (i / steps) * span * 2;
      const sWorld = this.camS + (th * R) / K;
      const q = ((this.camS * p + (th * R) / K) * K) / 1.2;
      const reg = REGIONS[regionAt(Math.max(0, sWorld))]!;
      const n1 = Math.sin(q * 0.004) * 0.5 + Math.sin(q * 0.011 + 1.3) * 0.3 + Math.sin(q * 0.031 + 4) * 0.2;
      const A = reg.amp * amp;
      let hgt = A * (0.55 + 0.45 * n1);
      if (reg.shape === 'peaks') hgt = A * (0.3 + 0.7 * Math.abs(Math.sin(q * 0.007 + 0.4)) ** 1.6 * (0.75 + 0.25 * n1));
      if (reg.shape === 'mesa') hgt = (Math.round((0.55 + 0.45 * n1) * 3) / 3) * A * 0.9;
      if (reg.shape === 'pines') hgt = A * (0.45 + 0.25 * n1) + (1 - Math.abs(((q / 9) % 2) - 1)) * A * 0.35;
      if (reg.shape === 'towers') hgt = (seed(Math.floor(q / 22) + (layer === 'far' ? 0 : 500)) * 0.8 + 0.2) * A;
      hgt = Math.round(hgt / 4) * 4 + (layer === 'far' ? 34 : 12);
      pts.push({ x: this.cx + Math.sin(th) * (R + hgt), y: this.cy - Math.cos(th) * (R + hgt), hgt, reg, q });
    }
    c.beginPath();
    c.moveTo(this.cx + Math.sin(-span) * (R - 40), this.cy - Math.cos(-span) * (R - 40));
    for (const pt of pts) c.lineTo(pt.x, pt.y);
    c.lineTo(this.cx + Math.sin(span) * (R - 40), this.cy - Math.cos(span) * (R - 40));
    c.closePath();
    const reg = REGIONS[regionAt(Math.max(0, this.camS))]!;
    c.fillStyle = layer === 'far' ? reg.far : reg.mid;
    c.fill();
    if (layer !== 'far') return;
    // Snow on the high peaks, moonlit mesa tops, lit windows in the city.
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!, b = pts[i]!;
      if (b.reg.shape === 'peaks' && b.hgt > b.reg.amp * amp * 0.62) {
        c.strokeStyle = '#8aa2c8';
        c.lineWidth = 4;
        c.beginPath();
        c.moveTo(a.x, a.y + 2);
        c.lineTo(b.x, b.y + 2);
        c.stroke();
      } else if (b.reg.shape === 'mesa' && Math.abs(a.hgt - b.hgt) < 1) {
        c.fillStyle = '#b0682c88';
        c.fillRect(px(b.x), px(b.y), 4, 2);
      } else if (b.reg.shape === 'towers') {
        for (let k = 0; k < b.hgt / 14; k++) {
          if (seed(b.q * 0.37 + k * 7.1) > 0.55) {
            const f = (k * 14 + 10) / (b.hgt + 1), th = Math.atan2(b.x - this.cx, this.cy - b.y);
            const rr = this.R + b.hgt * (1 - f);
            c.fillStyle = seed(k + b.q) > 0.25 ? '#ffd98a99' : '#b0c4e066';
            c.fillRect(px(this.cx + Math.sin(th) * rr), px(this.cy - Math.cos(th) * rr), 2, 4);
          }
        }
      }
    }
  }

  /** The little world itself: a dark ball with the region's ground along its top. */
  private planet(c: Ctx): void {
    const R = this.R;
    c.fillStyle = '#03050c';
    for (let y = px(this.hy); y < this.h; y += 2) {
      const dy = this.cy - y, half = Math.sqrt(Math.max(0, R * R - dy * dy));
      if (half > 0) c.fillRect(px(this.cx - half), y, px(half * 2), 2);
    }
    const span = Math.min(1.5, Math.asin(Math.min(1, (this.w / 2 + 60) / R)) + 0.1);
    for (let r = 0; r < REGIONS.length; r++) {
      const a0 = ((r * 1000 - this.camS) * K) / R, a1 = (((r + 1) * 1000 - this.camS) * K) / R;
      const lo = r === 0 ? -span : Math.max(-span, a0), hi = r === REGIONS.length - 1 ? span : Math.min(span, a1);
      if (hi <= lo) continue;
      const reg = REGIONS[r]!;
      c.lineWidth = 10;
      c.strokeStyle = reg.rim;
      c.beginPath();
      c.arc(this.cx, this.cy, R - 5, -Math.PI / 2 + lo, -Math.PI / 2 + hi);
      c.stroke();
      c.lineWidth = 2;
      c.strokeStyle = reg.lit;
      c.beginPath();
      c.arc(this.cx, this.cy, R - 1, -Math.PI / 2 + lo, -Math.PI / 2 + hi);
      c.stroke();
    }
    // A thin lit edge down the sides of the ball, like Geography's planet.
    const rim = c.createLinearGradient(0, this.hy, 0, this.hy + 260);
    rim.addColorStop(0, '#526c9a30');
    rim.addColorStop(1, '#526c9a00');
    c.lineWidth = 2;
    c.strokeStyle = rim;
    c.beginPath();
    c.arc(this.cx, this.cy, R + 1, -Math.PI / 2 - span, -Math.PI / 2 + span);
    c.stroke();
  }

  /** Telegraph poles with sagging wires, out in the country. */
  private wires(c: Ctx): void {
    const SP = u(150), first = Math.floor((this.camS - (this.w / K)) / SP), last = Math.ceil((this.camS + this.w / K) / SP);
    let prev: { x: number; y: number }[] | null = null;
    for (let i = first; i <= last; i++) {
      const s = i * SP + u(40);
      const r = regionAt(Math.max(0, s));
      const skip = r >= 5 || STOPS.some(([st]) => Math.abs(s - st) < u(300));
      if (skip) {
        prev = null;
        continue;
      }
      const p = this.at(s), cos = Math.cos(p.a), sin = Math.sin(p.a);
      const tops = [-86, -78].map((dy) => ({ x: p.x - dy * sin, y: p.y + dy * cos }));
      this.place(s, (cc) => {
        cc.fillStyle = '#060a16';
        cc.fillRect(-2, -92, 4, 92);
        cc.fillRect(-12, -88, 24, 3);
        cc.fillStyle = '#ffcc7a';
        cc.fillRect(-11, -90, 2, 2);
        cc.fillRect(9, -90, 2, 2);
      });
      if (prev) {
        c.strokeStyle = '#0e1628';
        c.lineWidth = 1;
        for (let k = 0; k < 2; k++) {
          const a = prev[k]!, b = tops[k]!;
          c.beginPath();
          c.moveTo(a.x, a.y);
          c.quadraticCurveTo((a.x + b.x) / 2, (a.y + b.y) / 2 + 12, b.x, b.y);
          c.stroke();
        }
      }
      prev = tops;
    }
  }

  private prop(c: Ctx, p: Prop): void {
    const v = p.v;
    switch (p.kind) {
      case 'house': {
        const bw = 34 + Math.floor(v * 4) * 8, bh = 26 + Math.floor(seed(v * 9) * 3) * 8;
        const wall = ['#0e1628', '#0e1628', '#0e1628', '#0e1628'][Math.floor(v * 4)]!;
        c.fillStyle = wall;
        c.fillRect(-bw / 2, -bh, bw, bh);
        c.fillStyle = '#060a16';
        c.beginPath();
        c.moveTo(-bw / 2 - 4, -bh);
        c.lineTo(0, -bh - 18);
        c.lineTo(bw / 2 + 4, -bh);
        c.fill();
        c.fillStyle = '#0e1628';
        c.fillRect(bw / 4, -bh - 14, 6, 10);
        for (let i = 0; i < bw / 14 - 1; i++) {
          const lit = seed(v * 31 + i) > 0.3;
          c.fillStyle = lit ? '#fff3d4' : '#060a16';
          c.fillRect(-bw / 2 + 6 + i * 14, -bh + 8, 8, 8);
          if (lit) {
            c.fillStyle = '#fff3d430';
            c.fillRect(-bw / 2 + 2 + i * 14, -bh + 4, 16, 16);
          }
        }
        break;
      }
      case 'tree':
        c.fillStyle = '#060a16';
        c.fillRect(-2, -18, 4, 18);
        c.fillStyle = '#060a16';
        this.disc(c, 0, -26, 12 + v * 6);
        c.fillStyle = '#0a1020';
        this.disc(c, -3, -30, 8 + v * 4);
        break;
      case 'pine':
      case 'snowpine': {
        const ht = 34 + v * 44;
        c.fillStyle = '#060a16';
        c.fillRect(-2, -8, 4, 8);
        for (let i = 0; i < 4; i++) {
          const y = -8 - i * (ht / 4), wd = (ht / 2.6) * (1 - i / 5);
          c.fillStyle = i % 2 ? '#0a1020' : '#060a16';
          c.beginPath();
          c.moveTo(-wd, y);
          c.lineTo(0, y - ht / 3);
          c.lineTo(wd, y);
          c.fill();
          if (p.kind === 'snowpine') {
            c.fillStyle = '#d4e0f0';
            c.fillRect(-4, y - ht / 3 + 2, 8, 2);
          }
        }
        break;
      }
      case 'lamp':
        c.fillStyle = '#060a16';
        c.fillRect(-2, -60, 4, 60);
        c.fillRect(-2, -62, 12, 4);
        c.fillStyle = '#fff3d4';
        c.fillRect(6, -58, 6, 4);
        {
          const g = c.createRadialGradient(9, -54, 2, 9, -40, 50);
          g.addColorStop(0, 'rgba(255,243,212,0.35)');
          g.addColorStop(1, 'rgba(255,243,212,0)');
          c.fillStyle = g;
          c.fillRect(-50, -100, 120, 110);
        }
        break;
      case 'fence':
        c.fillStyle = '#132038';
        for (let i = -20; i <= 20; i += 10) c.fillRect(i, -14, 3, 14);
        c.fillRect(-22, -12, 46, 2);
        c.fillRect(-22, -6, 46, 2);
        break;
      case 'hay':
        c.fillStyle = '#24365a';
        this.disc(c, 0, -8, 9);
        c.fillStyle = '#ffb85c';
        this.disc(c, -2, -10, 5);
        break;
      case 'barn':
        c.fillStyle = '#132038';
        c.fillRect(-24, -30, 48, 30);
        c.fillStyle = '#0a1020';
        c.beginPath();
        c.moveTo(-28, -30);
        c.lineTo(0, -48);
        c.lineTo(28, -30);
        c.fill();
        c.fillStyle = '#fff3d4';
        c.fillRect(-8, -20, 16, 20);
        c.fillStyle = '#132038';
        c.fillRect(-6, -18, 12, 18);
        c.fillStyle = '#fff3d4';
        c.fillRect(-4, -42, 8, 6);
        break;
      case 'windmill': {
        c.fillStyle = '#0a1020';
        c.beginPath();
        c.moveTo(-8, 0);
        c.lineTo(-3, -60);
        c.lineTo(3, -60);
        c.lineTo(8, 0);
        c.fill();
        c.save();
        c.translate(0, -60);
        c.rotate(this.time * 0.8 + v * 6);
        c.fillStyle = '#30466e';
        for (let i = 0; i < 4; i++) {
          c.rotate(Math.PI / 2);
          c.fillRect(-1, 0, 3, 26);
        }
        c.restore();
        break;
      }
      case 'rock':
        c.fillStyle = '#0a1020';
        this.disc(c, 0, -2, 8 + v * 8);
        c.fillStyle = '#0e1628';
        this.disc(c, -3, -6, 4 + v * 4);
        break;
      case 'cactus': {
        const ht = 26 + v * 22;
        c.fillStyle = '#0e1628';
        c.fillRect(-3, -ht, 6, ht);
        c.fillRect(-12, -ht * 0.7, 4, ht * 0.3);
        c.fillRect(-12, -ht * 0.42, 10, 4);
        c.fillRect(8, -ht * 0.8, 4, ht * 0.35);
        c.fillRect(2, -ht * 0.48, 10, 4);
        c.fillStyle = '#1a2a48';
        c.fillRect(-3, -ht, 2, ht);
        break;
      }
      case 'tower': {
        const bw = 30 + Math.floor(v * 3) * 10, bh = 70 + Math.floor(seed(v * 7) * 6) * 22;
        c.fillStyle = v > 0.5 ? '#0a1020' : '#0a1020';
        c.fillRect(-bw / 2, -bh, bw, bh);
        c.fillStyle = '#0e1628';
        c.fillRect(-bw / 2, -bh, bw, 2);
        for (let y = -bh + 8; y < -6; y += 8) {
          for (let x = -bw / 2 + 4; x < bw / 2 - 4; x += 6) {
            if (seed(x * 3.1 + y * 7.7 + v * 99) > 0.6) {
              c.fillStyle = seed(x + y + v) > 0.4 ? '#fff3d4cc' : '#8aa2c899';
              c.fillRect(x, y, 2, 4);
            }
          }
        }
        if (v > 0.7) {
          c.fillStyle = '#0a1020';
          c.fillRect(-1, -bh - 18, 2, 18);
          c.fillStyle = Math.sin(this.time * 3 + v * 9) > 0 ? '#ffe9b0' : '#0e1628';
          c.fillRect(-2, -bh - 20, 4, 4);
        }
        break;
      }
      case 'billboard':
        c.fillStyle = '#060a16';
        c.fillRect(-14, -40, 3, 40);
        c.fillRect(11, -40, 3, 40);
        c.fillStyle = '#ffb85c';
        c.fillRect(-26, -62, 52, 24);
        c.fillStyle = '#fff3d4';
        c.font = `12px ${FONT}`;
        c.textAlign = 'center';
        c.fillText(v > 0.5 ? 'GO AFF' : 'GO NEG', 0, -46);
        c.textAlign = 'left';
        break;
    }
  }

  /** Little posts every 10 points, numbered every 50. */
  private kmPosts(c: Ctx): void {
    void c;
    const first = Math.max(100, Math.floor((this.camS - this.w / K) / 100) * 100), last = this.camS + this.w / K;
    for (let s = first; s <= Math.min(LINE_END, last); s += 100) {
      if (s % 1000 === 0) continue;
      this.place(s + 30, (cc) => {
        cc.fillStyle = '#fff3d4';
        cc.fillRect(-2, -12, 4, 12);
        if (s % 500 === 0) {
          cc.fillStyle = '#fff3d4cc';
          cc.font = `12px ${FONT}`;
          cc.textAlign = 'center';
          cc.fillText(String(s / 10), 0, -16);
          cc.textAlign = 'left';
        }
      });
    }
  }

  /** A country station: platform, canopy, lamp, name board and a bench. */
  private station(s: number, name: string): void {
    const c = this.ctx!;
    const visible = Math.abs((s - this.camS) * K) < this.w + 500;
    if (!visible) return;
    const home = s === 0;
    // The platform in short pieces so it follows the curve.
    for (let d = -276; d <= 84; d += 24) {
      this.place(s + u(d), (cc) => {
        cc.fillStyle = '#0a1020';
        cc.fillRect(-13, -12, 26, 12);
        cc.fillStyle = '#0e1628';
        cc.fillRect(-13, -12, 26, 2);
        cc.fillStyle = '#ffd98a';
        cc.fillRect(-13, -10, 26, 2);
      });
    }
    // A small station house behind, its window lit.
    this.place(s - u(192), (cc) => {
      cc.fillStyle = '#0e1628';
      cc.fillRect(-46, -58, 92, 46);
      cc.fillStyle = '#060a16';
      cc.beginPath();
      cc.moveTo(-52, -58);
      cc.lineTo(0, -80);
      cc.lineTo(52, -58);
      cc.fill();
      cc.fillStyle = '#fff3d4';
      cc.fillRect(-30, -46, 14, 16);
      cc.fillRect(16, -46, 14, 16);
      cc.fillStyle = '#132038';
      cc.fillRect(-4, -40, 10, 28);
      cc.fillStyle = '#fff3d4';
      cc.fillRect(-26, -78, 10, 4);
      // The clock over the door.
      cc.fillStyle = '#fff3d4';
      this.disc(cc, 1, -66, 6);
      cc.fillStyle = '#060a16';
      cc.fillRect(0, -70, 2, 5);
      cc.fillRect(0, -66, 4, 2);
    });
    // The lamp and its pool of light.
    this.place(s - u(84), (cc) => {
      cc.fillStyle = '#060a16';
      cc.fillRect(-2, -86, 4, 74);
      cc.fillRect(-10, -88, 20, 4);
      cc.fillStyle = '#fff3d4';
      cc.fillRect(-6, -84, 12, 4);
      const fl = 0.9 + 0.1 * Math.sin(this.time * 7 + s);
      const g = c.createRadialGradient(0, -80, 2, 0, -40, 110);
      g.addColorStop(0, `rgba(255,243,212,${0.4 * fl})`);
      g.addColorStop(1, 'rgba(255,243,212,0)');
      cc.fillStyle = g;
      cc.fillRect(-110, -170, 220, 170);
    });
    // The name board.
    this.place(s - u(9.6), (cc) => {
      cc.font = `16px ${FONT}`;
      const tw = Math.max(70, cc.measureText(name).width + 24);
      cc.fillStyle = '#060a16';
      cc.fillRect(-tw / 2 + 6, -56, 3, 44);
      cc.fillRect(tw / 2 - 9, -56, 3, 44);
      cc.fillStyle = '#fff3d4';
      cc.fillRect(-tw / 2 - 2, -80, tw + 4, 26);
      cc.fillStyle = home ? '#132038' : '#132038';
      cc.fillRect(-tw / 2, -78, tw, 22);
      cc.fillStyle = '#fff3d4';
      cc.textAlign = 'center';
      cc.fillText(name, 0, -62);
      cc.textAlign = 'left';
    });
    // A bench.
    this.place(s + u(48), (cc) => {
      cc.fillStyle = '#132038';
      cc.fillRect(-14, -22, 28, 3);
      cc.fillRect(-14, -28, 28, 3);
      cc.fillStyle = '#060a16';
      cc.fillRect(-12, -19, 2, 7);
      cc.fillRect(10, -19, 2, 7);
    });
  }

  /** Nationals: a great hall of iron and glass over the line, its banner, flags and lights. */
  private terminal(): void {
    const c = this.ctx!;
    if (Math.abs((NATIONALS - this.camS) * K) > this.w + 1200) return;
    const from = NATIONALS - u(312), to = NATIONALS + u(624), span = to - from;
    const lit = this.arrivedAt ? clamp((now() - this.arrivedAt) / 800, 0, 1) : 0;
    for (let d = from; d <= to; d += u(19.2)) {
      const t = (d - from) / span, top = Math.sin(Math.PI * t) * 200 + 60;
      this.place(d, (cc) => {
        cc.fillStyle = '#060a16';
        cc.fillRect(-9, -top, 18, top - 10);
        cc.fillStyle = `rgba(255,243,212,${0.07 + 0.1 * lit})`;
        cc.fillRect(-9, -top + 8, 18, top - 30);
        cc.fillStyle = '#0e1628';
        cc.fillRect(-9, -top, 18, 4);
        if (Math.round((d - from) / u(19.2)) % 4 === 0) {
          cc.fillStyle = '#132038';
          cc.fillRect(-2, -top, 4, top - 10);
        }
        // The platform under the hall.
        cc.fillStyle = '#0a1020';
        cc.fillRect(-9, -12, 18, 12);
        cc.fillStyle = '#ffd98a';
        cc.fillRect(-9, -10, 18, 2);
      });
    }
    // The banner, flags on the roof, a crowd's warm lights.
    this.place(NATIONALS + u(144), (cc) => {
      cc.fillStyle = '#060a16';
      cc.fillRect(-120, -236, 240, 40);
      cc.fillStyle = '#ffb85c';
      cc.fillRect(-116, -232, 232, 32);
      cc.fillStyle = '#ffe9b0';
      cc.fillRect(-116, -232, 232, 2);
      cc.fillStyle = '#fff3d4';
      cc.font = `26px ${FONT}`;
      cc.textAlign = 'center';
      cc.fillText('NATIONALS', 0, -208);
      cc.textAlign = 'left';
      for (const fx of [-150, -50, 50, 150]) {
        const y = -260 - Math.cos((fx / 300) * Math.PI) * 30;
        cc.fillStyle = '#526c9a';
        cc.fillRect(fx, y - 30, 2, 30);
        cc.fillStyle = fx % 100 === 0 ? '#ffe9b0' : '#526c9a';
        const wave = Math.sin(this.time * 4 + fx) * 2;
        cc.fillRect(fx + 2, y - 30 + wave, 16, 10);
      }
      const g = cc.createRadialGradient(0, -100, 10, 0, -100, 300);
      g.addColorStop(0, `rgba(255,233,176,${0.08 + 0.25 * lit})`);
      g.addColorStop(1, 'rgba(255,233,176,0)');
      cc.fillStyle = g;
      cc.fillRect(-300, -400, 600, 420);
    });
  }

  /** The buffer stop at 700 points, its red lamp blinking. */
  private bufferStop(): void {
    this.place(LINE_END + 40, (cc) => {
      cc.fillStyle = '#0e1628';
      cc.fillRect(-14, -30, 28, 30);
      cc.fillStyle = '#ffb85c';
      cc.fillRect(-18, -24, 36, 8);
      cc.fillStyle = '#fff3d4';
      cc.fillRect(-18, -24, 6, 8);
      cc.fillRect(-6, -24, 6, 8);
      cc.fillRect(6, -24, 6, 8);
      cc.fillStyle = Math.sin(this.time * 4) > 0 ? '#ffd98a' : '#0e1628';
      cc.fillRect(-4, -42, 8, 8);
      cc.font = `12px ${FONT}`;
      cc.fillStyle = '#fff3d4aa';
      cc.textAlign = 'center';
      cc.fillText('END OF THE LINE', 0, -50);
      cc.textAlign = 'left';
    });
  }

  /** Ballast, sleepers and the rail along the top of the world. */
  private track(c: Ctx): void {
    const R = this.R, span = Math.min(1.5, Math.asin(Math.min(1, (this.w / 2 + 60) / R)) + 0.1);
    c.lineWidth = 6;
    c.strokeStyle = '#0a1020';
    c.beginPath();
    c.arc(this.cx, this.cy, R + 3, -Math.PI / 2 - span, -Math.PI / 2 + span);
    c.stroke();
    const SL = u(16), first = Math.floor((this.camS - this.w / K) / SL), last = Math.ceil((this.camS + this.w / K) / SL);
    for (let i = first; i <= last; i++) {
      this.place(i * SL, (cc) => {
        cc.fillStyle = '#0e1628';
        cc.fillRect(-4, -6, 8, 4);
      }, 20);
    }
    c.lineWidth = 2;
    c.strokeStyle = '#526c9a';
    c.beginPath();
    c.arc(this.cx, this.cy, R + 8, -Math.PI / 2 - span, -Math.PI / 2 + span);
    c.stroke();
    c.strokeStyle = '#132038';
    c.beginPath();
    c.arc(this.cx, this.cy, R + 6, -Math.PI / 2 - span, -Math.PI / 2 + span);
    c.stroke();
  }

  /** Signals every 50 points, turning green once the train is past. */
  private signals(): void {
    for (let s = 500; s < LINE_END; s += 1000) {
      const passed = this.depth > s;
      this.place(s, (cc) => {
        cc.fillStyle = '#060a16';
        cc.fillRect(-2, -64, 4, 52);
        cc.fillRect(-6, -76, 12, 20);
        cc.fillStyle = passed ? '#0a1020' : '#ffd98a';
        cc.fillRect(-3, -73, 6, 6);
        cc.fillStyle = passed ? '#ffe9b0' : '#0a1020';
        cc.fillRect(-3, -64, 6, 6);
        if (passed) {
          cc.fillStyle = '#ffe9b033';
          cc.fillRect(-9, -70, 18, 18);
        }
      });
    }
  }

  // ---- the train
  private wheel(c: Ctx, x: number, y: number, r: number, turn: number): void {
    c.fillStyle = '#03050c';
    this.disc(c, x, y, r);
    c.fillStyle = '#1a2a48';
    this.disc(c, x, y, r - 2);
    c.fillStyle = '#060a16';
    this.disc(c, x, y, r - 4);
    c.fillStyle = '#ffcc7a';
    c.fillRect(px(x + Math.cos(turn) * (r - 4)) - 1, px(y + Math.sin(turn) * (r - 4)) - 1, 3, 3);
    c.fillRect(px(x) - 1, px(y) - 1, 3, 3);
  }

  private train(c: Ctx): void {
    const s = this.depth, turn = (s * K) / 10;
    const rail = 8, TS = 0.78;
    const parts: [number, (cc: Ctx) => void][] = [];
    // The engine, facing right, its front at s.
    parts.push([s - 50 * TS / K, (cc) => {
      cc.translate(0, -rail);
      cc.scale(TS, TS);
      // The headlight beam along the line.
      const beam = cc.createLinearGradient(60, 0, 360, 0);
      beam.addColorStop(0, 'rgba(255,243,212,0.28)');
      beam.addColorStop(1, 'rgba(255,243,212,0)');
      cc.fillStyle = beam;
      cc.beginPath();
      cc.moveTo(58, -42);
      cc.lineTo(360, -90);
      cc.lineTo(360, 4);
      cc.closePath();
      cc.fill();
      cc.fillStyle = '#060a16';
      cc.fillRect(-58, -18, 118, 8);
      // Boiler.
      cc.fillStyle = '#0e1628';
      cc.fillRect(-20, -44, 66, 26);
      cc.fillStyle = '#1a2a48';
      cc.fillRect(-20, -44, 66, 4);
      cc.fillStyle = '#ffcc7a';
      for (const bx of [-8, 12, 32]) cc.fillRect(bx, -44, 3, 26);
      cc.fillStyle = '#0a1020';
      cc.fillRect(46, -42, 10, 24);
      // Chimney, dome, bell.
      cc.fillStyle = '#0a1020';
      cc.fillRect(32, -60, 10, 16);
      cc.fillRect(29, -64, 16, 5);
      cc.fillStyle = '#ffcc7a';
      cc.fillRect(10, -52, 12, 8);
      cc.fillRect(12, -54, 8, 2);
      // Headlamp.
      cc.fillStyle = '#fff3d4';
      cc.fillRect(52, -50, 8, 8);
      // Cowcatcher.
      cc.fillStyle = '#0e1628';
      cc.beginPath();
      cc.moveTo(56, -18);
      cc.lineTo(68, -2);
      cc.lineTo(48, -2);
      cc.fill();
      // Cab.
      cc.fillStyle = '#132038';
      cc.fillRect(-58, -64, 40, 46);
      cc.fillStyle = '#1a2a48';
      cc.fillRect(-58, -64, 40, 3);
      cc.fillStyle = '#060a16';
      cc.fillRect(-62, -68, 48, 6);
      cc.fillStyle = '#fff3d4';
      cc.fillRect(-50, -56, 16, 14);
      cc.fillStyle = '#fff3d4';
      cc.fillRect(-58, -30, 40, 2);
      // Wheels and the rod.
      this.wheel(cc, -6, -11, 11, turn);
      this.wheel(cc, 20, -11, 11, turn);
      this.wheel(cc, 46, -7, 7, turn * 1.6);
      this.wheel(cc, -46, -7, 7, turn * 1.6);
      cc.fillStyle = '#526c9a';
      const rx = Math.cos(turn) * 7, ry = Math.sin(turn) * 7;
      cc.fillRect(px(-6 + rx), px(-11 + ry) - 1, 28, 3);
    }]);
    // The tender.
    parts.push([s - 50 * TS / K - 92 * TS / K, (cc) => {
      cc.translate(0, -rail);
      cc.scale(TS, TS);
      cc.fillStyle = '#060a16';
      cc.fillRect(-26, -14, 52, 6);
      cc.fillStyle = '#0e1628';
      cc.fillRect(-24, -40, 48, 26);
      cc.fillStyle = '#ffcc7a';
      cc.fillRect(-24, -40, 48, 2);
      cc.fillStyle = '#03050c';
      cc.fillRect(-20, -46, 40, 6);
      this.wheel(cc, -12, -7, 7, turn * 1.6);
      this.wheel(cc, 12, -7, 7, turn * 1.6);
    }]);
    // Two coaches with lit windows and the odd passenger.
    for (let k = 0; k < 2; k++) {
      parts.push([s - 50 * TS / K - 92 * TS / K - (88 + k * 122) * TS / K, (cc) => {
        cc.translate(0, -rail);
      cc.scale(TS, TS);
        cc.fillStyle = '#060a16';
        cc.fillRect(-58, -14, 116, 6);
        cc.fillStyle = '#132038';
        cc.fillRect(-58, -50, 116, 36);
        cc.fillStyle = '#1a2a48';
        cc.fillRect(-58, -50, 116, 3);
        cc.fillStyle = '#060a16';
        cc.fillRect(-60, -56, 120, 6);
        cc.fillStyle = '#fff3d4';
        cc.fillRect(-58, -22, 116, 3);
        for (let i = 0; i < 6; i++) {
          const wx = -50 + i * 17;
          cc.fillStyle = '#fff3d4';
          cc.fillRect(wx, -44, 12, 14);
          if (seed(k * 10 + i) > 0.45) {
            cc.fillStyle = '#0a1020';
            cc.fillRect(wx + 3, -38, 6, 8);
            cc.fillRect(wx + 4, -41, 4, 3);
          }
        }
        cc.fillStyle = '#fff3d426';
        cc.fillRect(-56, -8, 112, 10);
        this.wheel(cc, -40, -7, 7, turn * 1.6);
        this.wheel(cc, -24, -7, 7, turn * 1.6);
        this.wheel(cc, 24, -7, 7, turn * 1.6);
        this.wheel(cc, 40, -7, 7, turn * 1.6);
      }]);
    }
    for (const [ps, draw] of parts.reverse()) this.place(ps, draw, 300);
    // Where the smoke comes from, in screen px.
    const e = this.at(s - 50 * TS / K), cos = Math.cos(e.a), sin = Math.sin(e.a);
    const lx = 37 * TS, ly = -rail - 66 * TS;
    this.chimney = { x: e.x + lx * cos - ly * sin, y: e.y + lx * sin + ly * cos };
    void c;
  }

  // ---- Nationals
  private arrive(): void {
    this.arrivedAt = now();
    if (this.reduced || !this.ctx) return;
    const colors = ['#ffb85c', '#ffd98a', '#fff3d4', '#8aa2c8', '#e8a04a'];
    for (let i = 0; i < (this.lowPower ? 50 : 140); i++) {
      this.particles.push({ x: Math.random() * this.w, y: -20 - Math.random() * this.h * 0.6, vx: (Math.random() - 0.5) * 30, vy: 50 + Math.random() * 70, life: 1, color: colors[i % colors.length]!, kind: 'confetti' });
    }
  }

  private fireworks(c: Ctx): void {
    const e = (now() - this.arrivedAt) / 1000;
    if (e > 8 || this.reduced) return;
    const p = this.at(NATIONALS + u(144));
    const colors = ['255,184,92', '255,217,138', '176,196,224', '255,243,212'];
    for (let b = 0; b < 10; b++) {
      const at = b * 0.6, q0 = (e - at) / 1.4;
      if (q0 < 0 || q0 > 1) continue;
      const bx = p.x + (seed(b + 1) - 0.5) * 640, by = p.y - 300 - seed(b + 4) * 200;
      const col = colors[b % colors.length]!;
      if (q0 < 0.12) {
        c.fillStyle = `rgba(${col},1)`;
        c.fillRect(px(bx), px(by + 220 * (1 - q0 / 0.12)), 2, 6);
        continue;
      }
      const q = (q0 - 0.12) / 0.88, r = easeOut(q) * (60 + seed(b + 9) * 50);
      for (let i = 0; i < 22; i++) {
        const a = (i / 22) * Math.PI * 2, xx = bx + Math.cos(a) * r, yy = by + Math.sin(a) * r + q * q * 40;
        c.fillStyle = `rgba(${col},${1 - q})`;
        c.fillRect(px(xx), px(yy), 4, 4);
        c.fillStyle = `rgba(255,243,212,${(1 - q) * 0.6})`;
        c.fillRect(px(xx - Math.cos(a) * 8), px(yy - Math.sin(a) * 8), 2, 2);
      }
    }
  }

  // ---- the title panoramas (wide screens), after Geography's
  /** Two big painted scenes standing at the sides of the world, turned
   *  away in perspective and drifting slowly, as if the world turns: the
   *  home town at dusk on the left, Nationals at night on the right. */
  private postcards(c: Ctx): void {
    if (!this.cards.length) this.cards = [this.card(true), this.card(false)];
    const scale = clamp(this.h / 820, 0.8, 1.25);
    if (!this.warped.length || this.warpScale !== scale) {
      this.warpScale = scale;
      this.warped = this.cards.map((card, i) => this.warp(card, i === 0, scale));
    }
    c.save();
    c.globalAlpha = this.introAmt;
    for (const [i, img] of this.warped.entries()) {
      const left = i === 0, drift = Math.sin(this.time * 0.045 + i * 2.6) * 22;
      const x = left ? -img.width * 0.3 + drift : this.w - img.width * 0.7 + drift;
      c.drawImage(img, Math.round(x), Math.round(this.hy - img.height * 0.8));
    }
    c.restore();
  }

  private warped: HTMLCanvasElement[] = [];
  private warpScale = 0;

  /** The painting turned away in perspective (outer edge near and tall,
   *  inner edge far and short), fading into the night at its inner edge
   *  and its foot. */
  private warp(card: HTMLCanvasElement, left: boolean, scale: number): HTMLCanvasElement {
    const cw = Math.round(card.width * scale), ch = Math.round(card.height * scale);
    const out = document.createElement('canvas');
    out.width = cw;
    out.height = ch;
    const c = out.getContext('2d');
    if (!c) return out;
    c.imageSmoothingEnabled = false;
    const cols = card.width / 2;
    for (let k = 0; k < cols; k++) {
      const t = k / cols, near = left ? 1 - t : t;
      const hgt = ch * (0.74 + 0.26 * near), y = (ch - hgt) / 2 + (1 - near) * ch * 0.04;
      c.drawImage(card, k * 2, 0, 2, card.height, Math.floor(t * cw), Math.floor(y), Math.ceil(cw / cols) + 1, Math.ceil(hgt));
    }
    c.globalCompositeOperation = 'destination-out';
    const side = c.createLinearGradient(left ? cw : 0, 0, left ? cw * 0.5 : cw * 0.5, 0);
    side.addColorStop(0, 'rgba(0,0,0,1)');
    side.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = side;
    c.fillRect(0, 0, cw, ch);
    const foot = c.createLinearGradient(0, ch * 0.62, 0, ch);
    foot.addColorStop(0, 'rgba(0,0,0,0)');
    foot.addColorStop(1, 'rgba(0,0,0,1)');
    c.fillStyle = foot;
    c.fillRect(0, 0, cw, ch);
    const top = c.createLinearGradient(0, 0, 0, ch * 0.18);
    top.addColorStop(0, 'rgba(0,0,0,1)');
    top.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = top;
    c.fillRect(0, 0, cw, ch);
    return out;
  }

  /** A tall pixel painting: the home town at dusk, or Nationals at night. */
  private card(home: boolean): HTMLCanvasElement {
    const W = 320, H = 440, cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const c = cv.getContext('2d');
    if (!c) return cv;
    c.imageSmoothingEnabled = false;
    const P = 2;
    const dot = (x: number, y: number, col: string, w = P, h = P): void => {
      c.fillStyle = col;
      c.fillRect(Math.round(x / P) * P, Math.round(y / P) * P, w, h);
    };
    /** Sky in bands, dithered where two bands meet. */
    const sky = (stops: [number, string][], until: number): void => {
      for (let y = 0; y < until; y += P) {
        const t = y / until;
        let i = stops.findIndex(([v]) => v > t);
        if (i < 0) i = stops.length;
        const a = stops[Math.max(0, i - 1)]!, b = stops[Math.min(stops.length - 1, i)]!;
        const into = b[0] === a[0] ? 0 : (t - a[0]) / (b[0] - a[0]);
        for (let x = 0; x < W; x += P) {
          const useB = into > 0.66 || (into > 0.33 && ((x + y) / P) % 2 === 0);
          c.fillStyle = useB ? b[1] : a[1];
          c.fillRect(x, y, P, P);
        }
      }
    };
    const ridge = (base: number, amp: number, f: number, ph: number, col: string, rim?: string): void => {
      for (let x = 0; x < W; x += P) {
        const top = base - amp * (0.5 + 0.3 * Math.sin(x * f + ph) + 0.2 * Math.sin(x * f * 2.7 + ph * 2));
        c.fillStyle = col;
        c.fillRect(x, Math.round(top / P) * P, P, H);
        if (rim) dot(x, top, rim);
      }
    };
    if (home) {
      const horizon = 250;
      sky([[0, '#060a16'], [0.3, '#0a1020'], [0.5, '#0e1628'], [0.66, '#132038'], [0.8, '#e8a04a'], [0.92, '#ffcc7a'], [1, '#ffd98a']], horizon);
      for (let i = 0; i < 46; i++) dot(seed(i + 3) * W, seed(i + 8) * 120, `rgba(212,224,240,${0.3 + seed(i) * 0.6})`);
      // A thin moon.
      c.fillStyle = '#fff3d4';
      this.disc(c, 72, 64, 14);
      c.fillStyle = '#0a1020';
      this.disc(c, 78, 60, 13);
      // Long clouds lit from below.
      for (const [cx, cy, len] of [[210, 120, 90], [60, 160, 70], [250, 180, 60]] as const) {
        c.fillStyle = '#132038';
        c.fillRect(cx - len / 2, cy, len, 6);
        c.fillRect(cx - len / 3, cy - 4, (len * 2) / 3, 4);
        c.fillStyle = '#ffd98a';
        c.fillRect(cx - len / 2 + 4, cy + 6, len - 8, 2);
      }
      // The setting sun behind the far range.
      c.fillStyle = '#fff3d4';
      this.disc(c, 220, horizon - 8, 26);
      c.fillStyle = '#fff3d4';
      this.disc(c, 216, horizon - 12, 16);
      ridge(horizon + 4, 40, 0.022, 1.2, '#0e1628', '#ffe9b0');
      ridge(horizon + 34, 34, 0.031, 3.1, '#0a1020', '#e8a04a');
      // The viaduct and a little train crossing it.
      const vy = horizon + 40;
      c.fillStyle = '#060a16';
      c.fillRect(0, vy, W, 8);
      for (let x = 6; x < W; x += 34) {
        c.fillRect(x, vy + 8, 8, 60);
        for (let k = 0; k < 13; k++) c.fillRect(x + 8 + k * 2, vy + 8, 2, Math.round(10 - Math.sin((k / 13) * Math.PI) * 8));
      }
      c.fillStyle = '#060a16';
      c.fillRect(96, vy - 14, 110, 14);
      c.fillRect(196, vy - 20, 24, 20);
      c.fillRect(212, vy - 28, 6, 10);
      for (let x = 100; x < 192; x += 8) dot(x, vy - 10, '#fff3d4', 4, 4);
      dot(216, vy - 16, '#fff3d4', 4, 4);
      for (const [sx, sy, r] of [[214, vy - 36, 5], [204, vy - 44, 7], [188, vy - 50, 9], [166, vy - 52, 10]] as const) {
        c.fillStyle = 'rgba(255,243,212,0.55)';
        this.disc(c, sx, sy, r);
      }
      // The town on the hill.
      ridge(horizon + 96, 26, 0.018, 0.4, '#060a16');
      for (let i = 0; i < 10; i++) {
        const x = 8 + i * 31 + seed(i) * 6, base = horizon + 90 - Math.sin(x * 0.018 + 0.4) * 8, bh = 18 + seed(i + 3) * 26;
        c.fillStyle = '#0a1020';
        c.fillRect(Math.round(x), Math.round(base - bh), 24, Math.round(bh) + 20);
        c.beginPath();
        c.moveTo(x - 3, base - bh);
        c.lineTo(x + 12, base - bh - 12);
        c.lineTo(x + 27, base - bh);
        c.fill();
        dot(x + 5, base - bh + 6, '#fff3d4', 4, 4);
        if (seed(i + 1) > 0.35) dot(x + 15, base - bh + 6, '#ffe9b0', 4, 4);
        if (bh > 30) dot(x + 5, base - bh + 16, '#fff3d4', 4, 4);
      }
      // The school's clock tower.
      c.fillStyle = '#0a1020';
      c.fillRect(250, horizon + 20, 22, 70);
      c.beginPath();
      c.moveTo(246, horizon + 20);
      c.lineTo(261, horizon + 2);
      c.lineTo(276, horizon + 20);
      c.fill();
      c.fillStyle = '#fff3d4';
      this.disc(c, 261, horizon + 34, 6);
      // Foreground grass, its tips lit orange by the last light.
      c.fillStyle = '#060a16';
      c.fillRect(0, horizon + 120, W, H);
      for (let x = 0; x < W; x += P) {
        const hgt = 18 + seed(x * 0.37) * 34 + Math.sin(x * 0.05) * 8;
        const base = horizon + 132;
        c.fillStyle = '#060a16';
        c.fillRect(x, base - hgt, P, hgt);
        if (seed(x + 9) > 0.35) dot(x, base - hgt, seed(x) > 0.5 ? '#ffd98a' : '#ffb85c');
        if (seed(x + 4) > 0.7) dot(x, base - hgt + 4, '#24365a');
      }
      // A lamp and the HOME sign at the edge of the platform.
      c.fillStyle = '#03050c';
      c.fillRect(40, horizon + 70, 4, 70);
      c.fillRect(34, horizon + 68, 16, 4);
      dot(36, horizon + 72, '#fff3d4', 12, 4);
      const g = c.createRadialGradient(42, horizon + 74, 2, 42, horizon + 90, 70);
      g.addColorStop(0, 'rgba(255,243,212,0.45)');
      g.addColorStop(1, 'rgba(255,243,212,0)');
      c.fillStyle = g;
      c.fillRect(0, horizon + 20, 110, 130);
      c.fillStyle = '#fff3d4';
      c.fillRect(70, horizon + 96, 46, 18);
      c.fillStyle = '#132038';
      c.fillRect(72, horizon + 98, 42, 14);
      c.fillStyle = '#fff3d4';
      c.font = `12px ${FONT}`;
      c.textAlign = 'center';
      c.fillText('HOME', 93, horizon + 109);
      c.textAlign = 'left';
      c.fillStyle = '#03050c';
      c.fillRect(76, horizon + 114, 2, 20);
      c.fillRect(108, horizon + 114, 2, 20);
    } else {
      const horizon = 300;
      sky([[0, '#03050c'], [0.35, '#060a16'], [0.6, '#0a1020'], [0.8, '#0a1020'], [0.93, '#0e1628'], [1, '#132038']], horizon);
      for (let i = 0; i < 60; i++) dot(seed(i + 13) * W, seed(i + 18) * 200, `rgba(212,224,240,${0.25 + seed(i) * 0.6})`);
      // Searchlights.
      for (const [x, a] of [[70, -0.35], [140, -0.08], [200, 0.12], [262, 0.38]] as const) {
        c.save();
        c.translate(x, horizon - 30);
        c.rotate(a);
        const g = c.createLinearGradient(0, 0, 0, -300);
        g.addColorStop(0, 'rgba(255,243,212,0.32)');
        g.addColorStop(1, 'rgba(255,243,212,0)');
        c.fillStyle = g;
        c.beginPath();
        c.moveTo(-4, 0);
        c.lineTo(4, 0);
        c.lineTo(40, -300);
        c.lineTo(-40, -300);
        c.fill();
        c.restore();
      }
      // Fireworks.
      for (const [bx, by, col, r] of [[80, 90, '#ffe9b0', 26], [240, 70, '#ffe9b0', 32], [170, 40, '#526c9a', 20], [40, 170, '#fff3d4', 16]] as const) {
        for (let i = 0; i < 16; i++) {
          const a = (i / 16) * Math.PI * 2;
          for (const f of [0.45, 0.75, 1]) dot(bx + Math.cos(a) * r * f, by + Math.sin(a) * r * f + f * f * 4, col);
        }
        dot(bx, by, '#fff3d4');
      }
      // The skyline.
      let x = 0, i = 0;
      while (x < W) {
        const bw = 16 + seed(i) * 26, bh = 50 + seed(i + 1) * 110;
        c.fillStyle = i % 2 ? '#060a16' : '#0a1020';
        c.fillRect(Math.round(x / P) * P, Math.round((horizon - bh) / P) * P, Math.round(bw / P) * P, Math.round(bh) + 40);
        for (let yy = horizon - bh + 6; yy < horizon - 4; yy += 6) {
          for (let xx = x + 3; xx < x + bw - 3; xx += 5) {
            if (seed(xx * 1.3 + yy * 2.1) > 0.62) dot(xx, yy, seed(xx + yy) > 0.3 ? '#fff3d4cc' : '#8aa2c899', 2, 2);
          }
        }
        if (seed(i + 5) > 0.7) {
          c.fillStyle = '#060a16';
          c.fillRect(Math.round((x + bw / 2) / P) * P, Math.round((horizon - bh - 20) / P) * P, 2, 20);
          dot(x + bw / 2, horizon - bh - 22, '#ffe9b0');
        }
        x += bw + 2;
        i++;
      }
      // The great hall, glowing.
      const hx = 160, hy = horizon + 30;
      const glow = c.createRadialGradient(hx, hy - 30, 10, hx, hy - 30, 150);
      glow.addColorStop(0, 'rgba(255,233,176,0.45)');
      glow.addColorStop(1, 'rgba(255,233,176,0)');
      c.fillStyle = glow;
      c.fillRect(0, hy - 180, W, 220);
      c.fillStyle = '#0a1020';
      c.beginPath();
      c.arc(hx, hy, 84, Math.PI, 0);
      c.fill();
      for (let k = 0; k < 9; k++) {
        const a = Math.PI + (k / 8) * Math.PI;
        c.strokeStyle = '#132038';
        c.lineWidth = 2;
        c.beginPath();
        c.moveTo(hx, hy);
        c.lineTo(hx + Math.cos(a) * 84, hy + Math.sin(a) * 84);
        c.stroke();
      }
      c.fillStyle = 'rgba(255,243,212,0.35)';
      c.beginPath();
      c.arc(hx, hy, 70, Math.PI, 0);
      c.fill();
      c.fillStyle = '#060a16';
      c.fillRect(hx - 64, hy - 60, 128, 24);
      c.fillStyle = '#ffb85c';
      c.fillRect(hx - 62, hy - 58, 124, 20);
      c.fillStyle = '#fff3d4';
      c.font = `16px ${FONT}`;
      c.textAlign = 'center';
      c.fillText('NATIONALS', hx, hy - 43);
      c.textAlign = 'left';
      for (const fx of [-70, -30, 30, 70]) {
        c.fillStyle = '#526c9a';
        c.fillRect(hx + fx, hy - 96 + Math.abs(fx) * 0.5, 2, 18);
        dot(hx + fx + 2, hy - 96 + Math.abs(fx) * 0.5, fx < 0 ? '#ffe9b0' : '#526c9a', 10, 6);
      }
      // The tracks running into the hall, lamps along the platform.
      c.fillStyle = '#03050c';
      c.fillRect(0, hy, W, H);
      for (let k = 0; k < 4; k++) {
        c.strokeStyle = k % 2 ? '#526c9a' : '#24365a';
        c.lineWidth = 2;
        c.beginPath();
        c.moveTo(hx - 20 + k * 13, hy);
        c.lineTo(-60 + k * 150, H);
        c.stroke();
      }
      for (let k = 0; k < 6; k++) {
        const t = k / 5, y = hy + 20 + t * t * 120, lx = 60 - t * 50;
        c.fillStyle = '#03050c';
        c.fillRect(lx, y - 30 - t * 30, 2 + Math.round(t * 2), 30 + t * 30);
        dot(lx - 2, y - 32 - t * 30, '#fff3d4', 6 + Math.round(t * 4), 4);
        const lg = c.createRadialGradient(lx, y - 30, 2, lx, y - 10, 40 + t * 40);
        lg.addColorStop(0, 'rgba(255,243,212,0.35)');
        lg.addColorStop(1, 'rgba(255,243,212,0)');
        c.fillStyle = lg;
        c.fillRect(lx - 80, y - 90, 160, 140);
      }
    }
    return cv;
  }

  // ---- overlays
  private placeOverlays(l: ReturnType<Train['layout']>): void {
    const { hero, promptCard, landing, ladder, mascot } = this.o;
    const w = this.w, h = this.h, chip = this.chipY();
    hero.style.top = `${Math.max(l.mobile ? 50 : 60, this.hy - (l.mobile ? 290 : 340))}px`;
    hero.style.opacity = this.phase === 'intro' ? '1' : '0';
    if (this.phase === 'preview' || this.phase === 'answering' || this.phase === 'plunge') {
      promptCard.style.top = `${this.anchor()}px`;
      // The card stays at its station while the train pulls away.
      const away = this.phase === 'plunge' ? Math.max(0, (this.cameraDepth - this.roundBase - 30) * K) : 0;
      promptCard.style.transform = away ? `translateX(${-away}px)` : '';
      promptCard.style.opacity = this.phase === 'plunge' ? String(clamp(1 - away / 500, 0, 1)) : '';
    }
    if (this.phase === 'plunge') {
      for (const line of Array.from(ladder.children) as HTMLElement[]) {
        const s = (this.fx?.startDepth ?? 0) + Number(line.dataset.score) * 10 - u(80);
        const p = this.at(s);
        line.style.left = `${p.x}px`;
        line.style.top = `${p.y - 210}px`;
        line.style.height = '190px';
      }
    }
    if (this.phase === 'landed') landing.style.top = `${Math.max(l.mobile ? 40 : 56, chip - 300)}px`;
    const gold = this.phase === 'landed' && this.fx?.tier === 'vault';
    const target =
      this.phase === 'intro' ? { x: this.cx - 160, y: this.hy - 44 }
      : this.phase === 'done' ? { x: l.left + l.width * 0.82, y: l.height * 0.16 }
      : gold ? { x: this.cx - 170, y: this.hy - 96 }
      : this.phase === 'landed' ? { x: l.left + l.width * 0.16, y: l.height * 0.28 }
      : this.phase === 'plunge' ? { x: this.cx - 150, y: this.hy - 96 }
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

  // ---- landing effects, by tier
  private drawEffect(l: ReturnType<Train['layout']>): void {
    const c = this.ctx!, t = this.time, fx = this.fx!, x = l.center, landed = this.phase === 'landed';
    const y = this.chipY(), tier = fx.tier;
    const scatter = landed ? clamp((now() - (this.goldLandAt || now()) - 1000) / 1500, 0, 1) : 0;
    if (tier === 'deep') {
      const g = c.createRadialGradient(x, y, 66, x, y, 360);
      g.addColorStop(0, '#03050c00'); g.addColorStop(0.55, '#03050cb0'); g.addColorStop(1, '#03050cf0');
      c.fillStyle = g;
      c.fillRect(0, 0, this.w, this.h);
    }
    if (tier === 'rare') for (let i = 0; i < 9; i++) {
      const xx = x + Math.sin(i * 4 + t) * 55, yy = y + Math.cos(i * 3 + t) * 35, r = 30 + seed(i) * 50;
      const g = c.createRadialGradient(xx, yy, 0, xx, yy, r);
      g.addColorStop(0, '#0e1628d0'); g.addColorStop(1, '#060a1600');
      c.fillStyle = g;
      c.fillRect(xx - r, yy - r, r * 2, r * 2);
    }
    const tub = this.sprites.tub;
    if (tier === 'uncommon' && tub?.complete) {
      for (const [dx, dy] of [[-64, -26], [-88, 10], [64, -18], [88, 18], [-40, 34], [44, 38]] as const) {
        c.save();
        c.translate(x + dx, y + dy + Math.sin(t * 4 + dx) * 6);
        c.scale(dx > 0 ? -1 : 1, 1);
        c.drawImage(tub, -16, -16, 32, 32);
        c.restore();
      }
    }
    if (tier === 'vault' && landed) {
      const open = clamp((now() - (this.goldLandAt || now())) / 1600, 0, 1);
      c.save();
      c.translate(x, y);
      c.rotate(t * 0.3);
      for (let i = 0; i < 12; i++) {
        c.rotate(Math.PI / 6);
        c.fillStyle = `rgba(255,233,176,${0.16 * open})`;
        c.beginPath();
        c.moveTo(0, 0);
        c.lineTo(-26, -320);
        c.lineTo(26, -320);
        c.closePath();
        c.fill();
      }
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
        c.drawImage(krill, -size / 2, -size / 2, size, size);
        c.restore();
      }
    }
    // Sparks streaming back off the answer as the train runs.
    for (let i = 0; i < (landed ? 16 : 22); i++) {
      const xx = x - ((seed(i + 62) * 200 + t * (landed ? 30 : 160)) % 200), yy = y + Math.sin(i * 3 + t * 2) * 18;
      c.fillStyle = `rgba(255,${200 + Math.floor(seed(i) * 50)},150,${landed ? 0.35 : 0.6})`;
      c.fillRect(px(xx), px(yy), 2, 2);
    }
  }
}
