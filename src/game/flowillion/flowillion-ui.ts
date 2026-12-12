/**
 * The Debatillion game screen: OpenKrillion's daily dive with debate
 * prompts. Its look, layout, motion and sounds follow OpenKrillion
 * (github.com/VulcanEon/openkrillion.com-service, MIT; licence in
 * assets/OPENKRILLION-LICENSE.txt): a pixel ocean you sink into as you
 * score, a prompt card at your depth, an answer dock with a sonar timer,
 * the answer plunging past the tier lines, a landing card, and a dive
 * log on the results screen.
 *
 * The game rules are CardMirror's own and run locally: the bank and
 * daily set (bank.ts, daily.ts), matching and scoring (match.ts,
 * scoring.ts), and the one-play-a-day store (store.ts). Every point
 * sinks you 10 m; 700 points is the vault floor at 7,000 m.
 *
 * As in OpenKrillion, an answer that is not on the list is rejected and
 * you may try again until the clock runs out; at zero whatever is typed
 * is scored. Closing mid-prompt counts that prompt as a miss.
 */

import { pushOverlay, popOverlay } from '../../editor/overlay-stack.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from '../../editor/text-prompt.js';
import { writeClipboardText, CLIPBOARD_BUSY_MESSAGE } from '../../editor/clipboard-write.js';
import { showToast } from '../../editor/toast.js';
import { BANK } from './bank.js';
import { dailySetFor, EVENT_MODES, practiceSetFor, type EventMode } from './daily.js';
import { answersByRarity, bankRarity, maxPoints, scoreAnswer, shareText, totalPoints, type RarityProvider } from './scoring.js';
import { defaultKeyValue, FlowStore, STORE_KEY } from './store.js';
import { normalizeAnswer } from './match.js';
import { EVENT_LABELS, RARITIES, RARITY_INFO, type Prompt, type PromptResult, type Rarity } from './types.js';
import { easeInOut, easeOut, Ocean, type Phase } from './ocean.js';
import { Sound } from './sound.js';
import { BUDDY, BUDDY_GOLD, DESK, TIER_ICONS } from './pixel-art.js';
import { withReversedTiers } from './bank.js';
import './flowillion.css';

export const TIME_LIMIT_MS = 25_000;
export const PREVIEW_MS = 3_000;
const MUTE_KEY = 'cardmirror.debatillion.muted';

const ICONS = TIER_ICONS;
const KRILL_GOLD = BUDDY_GOLD;

/** What each tier means in Noillitabed practice, where the most common
 *  answers are the best ones. */
const REVERSED_BLURB: Record<Rarity, string> = {
  common: 'Hardly anyone would say that.',
  uncommon: 'A long way from the usual answer.',
  rare: 'Somewhere in the middle of the pack.',
  deep: 'Close to the answer everyone gives.',
  vault: 'The most common answer there is.',
};

/** What the judge says, per tier (one picked per answer). */
const JUDGE: Record<Rarity | 'wrong' | 'timeout' | 'skip', readonly string[]> = {
  skip: ['“Conceded. Moving on.”', '“Skipped. Extend nothing.”'],
  common: ['“Heard it six times today.”', '“Stock. Extend it next time.”', '“On everyone’s flow.”'],
  uncommon: ['“Pulled from last season’s tubs.”', '“Solid prep. Backfile material.”', '“I’ll write that down.”'],
  rare: ['“Most of the room missed that.”', '“Okay, that’s a real card.”', '“Didn’t see that coming.”'],
  deep: ['“Nobody else had that in their tub.”', '“Where did you even cut that?”', '“That’s a deep cut.”'],
  vault: ['“One in a debatillion. 30 speaks.”', '“The best answer on the flow.”', '“Vault floor. Absurd.”'],
  wrong: ['“Never made it onto the flow.”'],
  timeout: ['“Time’s up. Dropped.”'],
};
const judge = (key: keyof typeof JUDGE): string => {
  const lines = JUDGE[key];
  return lines[Math.floor(Math.random() * lines.length)]!;
};

/** Each tier's colour, in OpenKrillion's ramp. */
export const TIER_COLOR: Record<Rarity, string> = {
  common: '#8fa3c4',
  uncommon: '#4de3ff',
  rare: '#ff5252',
  deep: '#9d7bff',
  vault: '#ffd166',
};
const MISS_COLOR = '#7d93b8';

/** How long the answer takes to sink, per tier. */
const DROP_MS: Record<Rarity | 'miss', number> = { common: 3400, uncommon: 3000, rare: 3400, deep: 4300, vault: 4600, miss: 900 };

/** Where a total score lands you. */
const BANDS: { min: number; max: number; tier: Rarity; name: string; text: string }[] = [
  { min: 0, max: 150, tier: 'common', name: 'Stock', text: 'Plenty of tubs left down there.' },
  { min: 151, max: 250, tier: 'uncommon', name: 'Backfile', text: 'Prepping with the pack.' },
  { min: 251, max: 350, tier: 'rare', name: 'Rare', text: 'Below the stock arguments. Nice.' },
  { min: 351, max: 449, tier: 'deep', name: 'Deep cut', text: 'Seriously deep prep.' },
  { min: 450, max: 700, tier: 'vault', name: 'One in a debatillion', text: 'Vault dweller. Absurd.' },
];
const bandFor = (score: number): (typeof BANDS)[number] => [...BANDS].reverse().find((b) => score >= b.min) ?? BANDS[0]!;

/** How far down each tier sits on the results dive log, in %. */
const LOG_DEPTH: Record<Rarity, number> = { common: 8, uncommon: 30, rare: 55, deep: 80, vault: 97 };

/** OpenKrillion's smoothed score curve on a 0-700 axis, with YOU marked
 *  (presentation.mjs). `bins` holds counts per 10 points. */
function distributionChart(bins: readonly number[], score: number, population: number): string {
  const data = bins.length ? bins : Array<number>(71).fill(0);
  const width = 560, top = 18, baseline = 140;
  const smoothed = data.map((_, i) => data.reduce((s, n, j) => s + n * Math.exp(-0.5 * ((i - j) / 2.2) ** 2), 0));
  const peak = Math.max(1, ...smoothed);
  const points = smoothed.map((n, i): [number, number] => [(i * width) / (data.length - 1), baseline - (n / peak) * (baseline - top)]);
  const path = points.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const x = (Math.min(700, score) / 700) * width;
  const y = points[Math.min(points.length - 1, Math.max(0, Math.round((score / 700) * (points.length - 1))))]![1];
  const ticks = Array.from({ length: 8 }, (_, i) => `<path d="M${i * 80} 140v6" stroke="#7d93b855"/><text x="${i * 80}" y="161" text-anchor="middle" fill="#7d93b8" font-size="12">${i * 100}</text>`).join('');
  const label = population ? `Your score against ${population} earlier dives` : 'Your score on a zero to 700 axis';
  return `<svg viewBox="0 0 560 174" role="img" aria-label="${label}"><path d="${path} L560,140 L0,140 Z" fill="#4de3ff25"/><path d="${path}" fill="none" stroke="#4de3ff" stroke-width="2.4"/><path d="M0 140H560" stroke="#7d93b855"/>${ticks}<path d="M${x} 140V${y}" stroke="#ff5d8f" stroke-width="2"/><circle cx="${x}" cy="${y}" r="4" fill="#ff5d8f"/><text x="${Math.max(12, Math.min(548, x))}" y="173" text-anchor="middle" fill="#ff5d8f" font-size="12" letter-spacing="2">YOU</text></svg>`;
}

export interface FlowillionDeps {
  bank?: readonly Prompt[];
  store?: FlowStore;
  now?: () => Date;
  provider?: RarityProvider;
  timeLimitMs?: number;
  /** The countdown before the clock starts (tests pass 0). */
  previewMs?: number;
  /** Skip the plunge animation (tests). */
  instant?: boolean;
  /** Practice picks (tests pass a seeded one). */
  random?: () => number;
  copy?: (text: string) => Promise<boolean>;
  /** The event to open on (default: the last one chosen). */
  eventMode?: EventMode;
  /** The store for each event's daily game (tests pass in-memory ones). */
  storeFor?: (mode: EventMode) => FlowStore;
}

/** Answers a player says should have counted, kept so they can be sent in
 *  and added to the bank. */
const REPORT_KEY = 'cardmirror.debatillion.reports';
interface Report { promptId: string; prompt: string; guess: string }
function readReports(): Report[] {
  try {
    const v = JSON.parse(localStorage.getItem(REPORT_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? (v as Report[]) : [];
  } catch {
    return [];
  }
}
function addReport(r: Report): void {
  try {
    const all = readReports().filter((x) => !(x.promptId === r.promptId && x.guess.toLowerCase() === r.guess.toLowerCase()));
    localStorage.setItem(REPORT_KEY, JSON.stringify([...all, r].slice(-500)));
  } catch {
    // Not saved; nothing else depends on it.
  }
}

const REVERSE_KEY = 'cardmirror.debatillion.noillitabed';
function readReversed(): boolean {
  try {
    return localStorage.getItem(REVERSE_KEY) === '1';
  } catch {
    return false;
  }
}
function writeReversed(on: boolean): void {
  try {
    localStorage.setItem(REVERSE_KEY, on ? '1' : '0');
  } catch {
    // Not remembered; the switch still works for this session.
  }
}

const EVENT_KEY = 'cardmirror.debatillion.event';
function readEventMode(): EventMode {
  try {
    const v = localStorage.getItem(EVENT_KEY);
    return (EVENT_MODES as readonly string[]).includes(v ?? '') ? (v as EventMode) : 'all';
  } catch {
    return 'all';
  }
}
function writeEventMode(mode: EventMode): void {
  try {
    localStorage.setItem(EVENT_KEY, mode);
  } catch {
    // Not remembered; the game still plays.
  }
}

type Mode = { kind: 'daily'; day: number } | { kind: 'practice'; reversed: boolean };

let open = false;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function btn(cls: string, label: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function tierIcon(rarity: Rarity | null, cls = ''): HTMLElement {
  if (!rarity) return el('span', 'dbt-miss-icon');
  const img = el('img', cls);
  img.src = ICONS[rarity];
  img.alt = '';
  img.width = 24;
  img.height = 24;
  return img;
}

function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function readMuted(): boolean {
  try {
    return localStorage.getItem(MUTE_KEY) === '1';
  } catch {
    return false;
  }
}
function writeMuted(value: boolean): void {
  try {
    localStorage.setItem(MUTE_KEY, value ? '1' : '0');
  } catch {
    // Not remembered; the game still plays.
  }
}

const SPEAKER_ON = '<path d="M2 6h3l4-4v12l-4-4H2z"/><path d="M11 6h2v4h-2zm4-3h2v10h-2z"/>';
const SPEAKER_OFF = '<path d="M2 6h3l4-4v12l-4-4H2z"/><path d="m12 5 5 6m0-6-5 6" stroke="currentColor" stroke-width="2"/>';

export function isFlowillionOpen(): boolean {
  return open;
}

export function openFlowillion(deps: FlowillionDeps = {}): void {
  if (open || typeof document === 'undefined') return;
  open = true;
  const bank = deps.bank ?? BANK;
  const storeFor = deps.storeFor ?? ((m: EventMode): FlowStore => (m === 'all' && deps.store ? deps.store : new FlowStore(defaultKeyValue(), m === 'all' ? STORE_KEY : `${STORE_KEY}.${m}`)));
  let eventMode: EventMode = deps.eventMode ?? readEventMode();
  let store = storeFor(eventMode);
  const now = deps.now ?? (() => new Date());
  const provider = deps.provider ?? bankRarity;
  const limit = deps.timeLimitMs ?? TIME_LIMIT_MS;
  const previewMs = deps.previewMs ?? PREVIEW_MS;
  const copy = deps.copy ?? writeClipboardText;
  const still = reducedMotion();
  const instant = deps.instant === true || still || typeof requestAnimationFrame !== 'function';

  const restoreFocus = captureFocusForDialog();
  const overlayToken = pushOverlay();
  const screen = el('div', 'dbt-screen');
  screen.dataset.phase = 'intro';

  // ---- the stage (OpenKrillion's #game)
  const canvas = el('canvas', 'dbt-ocean');
  canvas.setAttribute('aria-hidden', 'true');
  const fxLayers = ['dbt-vignette', 'dbt-danger', 'dbt-crt', 'dbt-flash'].map((c) => {
    const d = el('div', c);
    d.setAttribute('aria-hidden', 'true');
    return d;
  });
  const flash = fxLayers[3]!;

  const closeBtn = btn('dbt-square dbt-close', '×', () => close());
  closeBtn.title = 'Close';
  closeBtn.setAttribute('aria-label', 'Close');
  const muteBtn = el('button', 'dbt-square');
  muteBtn.type = 'button';
  const utility = el('div', 'dbt-utility');
  utility.append(muteBtn);

  // Title
  const hero = el('header', 'dbt-hero');
  const h1 = el('h1');
  h1.setAttribute('aria-label', 'Debatillion');
  const word = el('span', 'dbt-hero-word');
  [...'DEBATILLION'].forEach((ch, i) => {
    const s = el('span', undefined, ch);
    s.style.setProperty('--letter', String(i));
    word.append(s);
  });
  h1.append(el('span', 'dbt-open-label', 'INTO THE EVIDENCE ARCHIVE'), word);
  hero.append(h1, el('p', 'dbt-tagline', 'THE DAILY DIVE'), el('p', 'dbt-subline', `7 prompts · ${Math.round(limit / 1000)} seconds each · rarer answers sink deeper`));

  // HUD
  const hud = el('section', 'dbt-hud');
  hud.setAttribute('aria-label', 'Dive progress');
  const depthPod = el('div', 'dbt-hud-pod dbt-pixel');
  const depthNum = el('strong', 'dbt-depth', '0m');
  depthPod.append(el('span', undefined, 'DEPTH'), depthNum);
  const scorePod = el('div', 'dbt-hud-pod dbt-pixel');
  const scoreNum = el('strong', 'dbt-hud-score', '0');
  scorePod.append(el('span', undefined, 'SCORE'), scoreNum);
  const progress = el('div', 'dbt-round-progress');
  const dots = el('div', 'dbt-round-dots');
  const dotEls = Array.from({ length: 7 }, () => el('i'));
  dots.append(...dotEls);
  const roundLabel = el('span', 'dbt-round-label', 'SURFACE');
  progress.append(dots, roundLabel);
  hud.append(depthPod, progress, scorePod);

  // Buddy
  const mascot = el('button', 'dbt-mascot');
  mascot.type = 'button';
  mascot.setAttribute('aria-label', 'Poke your highlighter');
  const mascotImg = el('img');
  mascotImg.src = BUDDY;
  mascotImg.alt = '';
  mascot.append(mascotImg, el('span', undefined, 'squeak!'));

  // Prompt card
  const promptCard = el('section', 'dbt-prompt-card dbt-pixel');
  promptCard.setAttribute('aria-live', 'polite');
  const promptNumber = el('p', 'dbt-eyebrow dbt-count');
  const promptText = el('h2', 'dbt-prompt');
  promptText.id = 'dbt-prompt-text';
  const promptHint = el('p', 'dbt-hint', '▼ rarer answers sink deeper ▼');
  promptCard.append(promptNumber, promptText, promptHint);
  promptCard.hidden = true;

  // Landing
  const landing = el('section', 'dbt-landing');
  landing.setAttribute('role', 'status');
  landing.hidden = true;

  const falling = el('div', 'dbt-falling');
  falling.hidden = true;
  const ladder = el('div', 'dbt-ladder');
  ladder.setAttribute('aria-hidden', 'true');
  ladder.hidden = true;

  // Intro
  const intro = el('div', 'dbt-intro');
  const howTo = el('details', 'dbt-how-to');
  const howSum = el('summary', undefined, 'HOW TO PLAY');
  const howList = el('ul');
  for (const line of [
    '7 debate prompts a day. same for everyone.',
    `${Math.round(limit / 1000)} seconds to name one answer. small typos are fine.`,
    'not on the list? try again until the clock runs out.',
    'rare answers score big. stock ones stay upstairs.',
    'every point takes you 10 metres deeper into the archive. 700 is the vault floor.',
    'one daily dive. practice whenever you like.',
  ]) howList.append(el('li', undefined, line));
  const legend = el('ul', 'dbt-legend');
  /** Noillitabed (Debatillion backwards) is on: practice dives score with
   *  the points turned upside down. Remembered between sessions. */
  let reversed = readReversed();
  /** What each tier says about itself; Noillitabed practice turns it around. */
  const blurb = (r: Rarity): string => (reversed ? REVERSED_BLURB[r] : RARITY_INFO[r].blurb);
  const drawLegend = (): void => {
    legend.replaceChildren();
    for (const r of [...RARITIES].reverse()) {
      const li = el('li');
      li.style.setProperty('--line-color', TIER_COLOR[r]);
      li.append(tierIcon(r), el('b', undefined, `${RARITY_INFO[r].name.toUpperCase()} · ${RARITY_INFO[r].points}`), el('span', undefined, blurb(r)));
      legend.append(li);
    }
    if (reversed) legend.append(el('li', 'dbt-legend-note', 'Noillitabed practice: common answers sink deeper. The most common answer is the One in a Debatillion; the rarest are Stock.'));
  };
  drawLegend();
  howTo.append(howSum, howList, legend);
  const startBtn = btn('dbt-begin-btn', '▼ ENTER THE STACKS ▼', () => startDaily());
  const meta = el('div', 'dbt-intro-meta');
  const dayLabel = el('span', 'dbt-day');
  const status = el('span', 'dbt-status');
  const metaNav = el('nav');
  metaNav.append(btn('dbt-meta-btn', 'PRACTICE ∞', () => startPractice()));
  const reverseSwitch = el('button', 'dbt-switch');
  reverseSwitch.type = 'button';
  reverseSwitch.setAttribute('role', 'switch');
  reverseSwitch.title = 'Noillitabed: practice with the points backwards, so common answers score the most';
  const drawSwitch = (): void => {
    reverseSwitch.setAttribute('aria-checked', String(reversed));
    reverseSwitch.replaceChildren(el('span', 'dbt-switch-track'), el('span', 'dbt-switch-label', 'NOILLITABED'));
    reverseSwitch.classList.toggle('dbt-switch-on', reversed);
  };
  drawSwitch();
  reverseSwitch.addEventListener('click', () => {
    reversed = !reversed;
    writeReversed(reversed);
    drawSwitch();
    drawLegend();
  });
  metaNav.append(reverseSwitch);
  meta.append(dayLabel, metaNav);
  const picker = el('div', 'dbt-events');
  picker.setAttribute('role', 'group');
  picker.setAttribute('aria-label', 'Event');
  const pickButtons = EVENT_MODES.map((m) => {
    const b = btn('dbt-event-btn', m === 'all' ? 'ALL EVENTS' : EVENT_LABELS[m].toUpperCase(), () => {
      if (eventMode === m) return;
      eventMode = m;
      writeEventMode(m);
      store = storeFor(m);
      showTitle();
    });
    b.dataset.mode = m;
    return b;
  });
  picker.append(...pickButtons);
  intro.append(howTo, picker, startBtn, meta, status);

  // Answer dock
  const dock = el('div', 'dbt-dock');
  dock.hidden = true;
  const answerStatus = el('div', 'dbt-answer-status');
  answerStatus.setAttribute('role', 'status');
  const form = el('form', 'dbt-form');
  form.autocomplete = 'off';
  const timer = el('div', 'dbt-timer');
  timer.setAttribute('aria-label', 'Clock: seconds remaining');
  const timerNum = el('span', 'dbt-secs', String(Math.round(limit / 1000)));
  timerNum.setAttribute('role', 'timer');
  timer.innerHTML = '<svg viewBox="0 0 60 60" aria-hidden="true"><circle cx="30" cy="30" r="25"/><circle class="dbt-timer-ring" cx="30" cy="30" r="25"/></svg>';
  timer.prepend(timerNum);
  const inputWrap = el('div', 'dbt-input-wrap');
  const input = el('input', 'dbt-input');
  input.type = 'text';
  input.maxLength = 256;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = 'type one answer…';
  input.setAttribute('aria-labelledby', 'dbt-prompt-text');
  input.setAttribute('enterkeyhint', 'send');
  inputWrap.append(input, el('div', 'dbt-time-bar'));
  const submitBtn = el('button', 'dbt-submit', 'READ');
  submitBtn.type = 'submit';
  const skipBtn = el('button', 'dbt-skip', 'SKIP');
  skipBtn.type = 'button';
  skipBtn.title = 'Skip this prompt (scores 0)';
  form.append(timer, inputWrap, submitBtn, skipBtn);
  dock.append(answerStatus, form);
  const previewLabel = el('p', 'dbt-preview-label dbt-pixel');
  previewLabel.hidden = true;

  const nextWrap = el('div', 'dbt-next-wrap');
  const nextBtn = el('button', 'dbt-next-btn');
  nextBtn.type = 'button';
  nextWrap.append(nextBtn);
  nextWrap.hidden = true;

  const results = el('section', 'dbt-results');
  results.setAttribute('aria-label', 'Dive results');
  results.tabIndex = -1;
  results.hidden = true;

  const stage = el('div', 'dbt-game');
  const homeBtn = btn('dbt-square dbt-home', '⌂', () => goHome());
  homeBtn.title = 'Back to the title (the prompt on screen counts as a miss)';
  homeBtn.setAttribute('aria-label', 'Back to the title');
  stage.append(canvas, ...fxLayers, closeBtn, homeBtn, utility, hero, hud, mascot, promptCard, landing, falling, ladder, intro, dock, previewLabel, nextWrap, results);
  screen.append(stage);

  const ocean = new Ocean(canvas, { hero, intro, promptCard, landing, ladder, mascot }, { gold: ICONS.vault, tub: ICONS.uncommon, desk: DESK });
  // Reachable from dev tools, to look at any depth of the scenery.
  Object.defineProperty(screen, 'debatillionOcean', { value: ocean });
  const sound = new Sound();
  let muted = readMuted();
  const applyMute = (): void => {
    sound.mute(muted);
    muteBtn.setAttribute('aria-pressed', String(muted));
    muteBtn.setAttribute('aria-label', muted ? 'Turn sound on' : 'Turn sound off');
    muteBtn.innerHTML = `<svg viewBox="0 0 20 16" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true">${muted ? SPEAKER_OFF : SPEAKER_ON}</svg>`;
  };
  applyMute();
  muteBtn.addEventListener('click', () => {
    void sound.init().then(() => {
      muted = !muted;
      writeMuted(muted);
      applyMute();
    });
  });
  const replay = (node: Element, cls: string): void => {
    node.classList.remove(cls);
    void (node as HTMLElement).offsetWidth;
    node.classList.add(cls);
  };
  mascot.addEventListener('click', () => {
    void sound.init().then(() => sound.event('blub'));
    replay(mascot, 'dbt-poked');
  });

  // ---- shared state
  let phase: Phase = 'intro';
  let beats: ReturnType<typeof setTimeout>[] = [];
  const later = (ms: number, fn: () => void): void => void beats.push(setTimeout(fn, ms));
  let frame = 0;
  let scoreAnim = 0;
  let stopTimer = (): void => {};
  /** Set while a prompt of today's game is on screen. */
  let abandon = (): void => {};
  const clearBeats = (): void => {
    beats.forEach(clearTimeout);
    beats = [];
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    if (scoreAnim && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(scoreAnim);
    frame = 0;
    scoreAnim = 0;
  };

  const setPhase = (value: Phase): void => {
    const exiting = value === 'plunge' && !promptCard.hidden && !instant;
    promptCard.classList.toggle('dbt-leaving', exiting);
    if (exiting) later(650, () => { if (phase === 'plunge') promptCard.hidden = true; });
    phase = value;
    if (value !== 'answering') screen.classList.remove('dbt-timer-hot');
    screen.dataset.phase = value;
    ocean.setPhase(value);
    intro.hidden = value !== 'intro';
    promptCard.hidden = !exiting && value !== 'preview' && value !== 'answering';
    dock.hidden = value !== 'answering';
    previewLabel.hidden = value !== 'preview';
    landing.hidden = value !== 'landed';
    nextWrap.hidden = value !== 'landed';
    results.hidden = value !== 'done';
    falling.hidden = value !== 'plunge';
    ladder.hidden = value !== 'plunge';
  };

  const updateHud = (res: readonly PromptResult[], round: number | null, label?: string): void => {
    roundLabel.textContent = label ?? (round === null ? 'SURFACE' : `PROMPT ${Math.min(7, round + 1)} OF 7`);
    dotEls.forEach((dot, i) => {
      const r = res[i];
      dot.className = r ? 'dbt-done' : i === round ? 'dbt-active' : '';
      dot.style.setProperty('--dot-color', r?.rarity ? TIER_COLOR[r.rarity] : r ? '#43556b' : '#26364b');
    });
  };
  const showScore = (points: number): void => {
    scoreNum.textContent = String(Math.round(points));
    depthNum.textContent = `${Math.round(points * 10).toLocaleString('en-US')}m`;
  };
  const animateScore = (from: number, to: number, gold = false): void => {
    if (instant || from === to) {
      showScore(to);
      ocean.depth = to * 10;
      return;
    }
    const started = performance.now(), duration = gold ? 1100 : 700;
    const tick = (t: number): void => {
      const p = Math.min(1, (t - started) / duration), e = 1 - (1 - p) ** 4, v = from + (to - from) * e;
      ocean.depth = v * 10;
      showScore(v);
      if (p < 1) scoreAnim = requestAnimationFrame(tick);
      else {
        scoreAnim = 0;
        if (gold) replay(scoreNum, 'dbt-slam');
      }
    };
    scoreAnim = requestAnimationFrame(tick);
  };

  let removeKeys = (): void => {};
  const onResize = (): void => ocean.resize();
  window.addEventListener('resize', onResize);
  const close = (): void => {
    if (!open) return;
    abandon();
    open = false;
    stopTimer();
    clearBeats();
    removeKeys();
    ocean.destroy();
    sound.dispose();
    window.removeEventListener('resize', onResize);
    popOverlay(overlayToken);
    screen.remove();
    restoreFocus();
  };

  /** Back to the title; a daily prompt on screen counts as a miss, as on close. */
  const goHome = (): void => {
    abandon();
    abandon = () => {};
    stopTimer();
    clearBeats();
    showTitle();
  };

  /** Today's prompts and what is saved for them. With `settle`, a prompt left on
   *  screen by a reload or a quit (or shown in another window) is settled as a miss. */
  const loadDaily = (settle = true): { day: number; prompts: Prompt[]; results: PromptResult[]; done: boolean } => {
    const { day, prompts: todays } = dailySetFor(bank, now(), eventMode);
    const byId = new Map(bank.map((x) => [x.id, x]));
    const answered = (store.day(day)?.results ?? []).map((r) => byId.get(r.promptId)).filter((x): x is Prompt => !!x);
    const prompts = [...answered, ...todays.filter((x) => !answered.includes(x))].slice(0, todays.length);
    const saved = settle ? store.settleShown(day, (i) => scoreAnswer(prompts[i]!, '', { provider, timedOut: true }), prompts.length) : store.day(day);
    return { day, prompts, results: saved?.results ?? [], done: !!saved?.done };
  };

  // ---- title
  /** The title screen. Only when the game first opens does a finished day
   *  jump straight to its results; home and the event picker stay here. */
  const showTitle = (settle = true, jumpToResults = false): void => {
    stopTimer();
    clearBeats();
    const today = loadDaily(settle);
    if (today.done && jumpToResults) {
      showResults(today.prompts, today.results, { kind: 'daily', day: today.day });
      return;
    }
    setPhase('intro');
    ocean.roundIndex = 0;
    ocean.setDepth(0);
    showScore(0);
    updateHud([], null);
    for (const b of pickButtons) b.setAttribute('aria-pressed', String(b.dataset.mode === eventMode));
    dayLabel.textContent = `${eventMode === 'all' ? '' : `${EVENT_LABELS[eventMode].toUpperCase()} `}DIVE #${today.day}`;
    const left = today.prompts.length - today.results.length;
    status.textContent = today.results.length ? `${left} of ${today.prompts.length} prompts left today` : '';
    status.hidden = !today.results.length;
    startBtn.textContent = today.done ? 'TODAY’S DIVE ⟲ SEE RESULTS' : today.results.length ? '▼ BACK TO THE STACKS ▼' : '▼ ENTER THE STACKS ▼';
    if (today.done) status.textContent = '';
    status.hidden = !status.textContent;
    setTimeout(() => startBtn.focus(), 0);
  };

  // ---- one game
  const play = (promptsIn: readonly Prompt[], mode: Mode, prior: readonly PromptResult[]): void => {
    // Noillitabed practice turns every prompt's tiers around (bank.ts).
    const flipped = mode.kind === 'practice' && mode.reversed;
    const prompts = flipped ? promptsIn.map(withReversedTiers) : promptsIn;
    void sound.init();
    store.markHowToSeen();
    const res: PromptResult[] = [...prior];
    const max = maxPoints(prompts.length);
    dayLabel.textContent = mode.kind === 'daily' ? `DIVE #${mode.day}` : 'PRACTICE';
    screen.classList.toggle('dbt-practice', mode.kind === 'practice');
    sound.event('begin');

    const save = (index: number, r: PromptResult): PromptResult => {
      if (mode.kind !== 'daily') {
        res.push(r);
        return r;
      }
      const saved = store.record(mode.day, index, r, prompts.length);
      res.splice(0, res.length, ...saved.results);
      return saved.results[index] ?? r;
    };

    const ask = (index: number): void => {
      clearBeats();
      if (index >= prompts.length) {
        showResults(prompts, res, mode);
        return;
      }
      const total = totalPoints(res);
      const prompt = prompts[index]!;
      setPhase('preview');
      screen.dataset.tier = '';
      showScore(total);
      updateHud(res, index);
      promptNumber.textContent = `PROMPT ${index + 1} OF ${prompts.length} · ${EVENT_LABELS[prompt.event].toUpperCase()}`;
      promptText.textContent = prompt.text;
      promptHint.textContent = flipped ? '▼ common answers sink deeper ▼' : '▼ rarer answers sink deeper ▼';
      answerStatus.className = 'dbt-answer-status';
      answerStatus.textContent = '';
      input.value = '';
      input.disabled = true;
      submitBtn.disabled = true;
      ocean.roundIndex = index;
      ocean.round(total * 10);
      if (instant) ocean.settle();

      let done = false;
      let lastTick = -1;
      const clockStart = Date.now() + previewMs;
      const deadline = clockStart + limit;
      if (mode.kind === 'daily') {
        store.markShown(mode.day, index);
        abandon = () => {
          if (done) return;
          done = true;
          save(index, scoreAnswer(prompt, '', { provider, timedOut: true }));
        };
      }
      const tick = (): void => {
        const t = Date.now();
        if (t < clockStart) {
          const count = Math.max(1, Math.ceil((clockStart - t) / 1000));
          previewLabel.textContent = `heading down · the clock starts in ${count}`;
          timerNum.textContent = String(count);
          screen.style.setProperty('--time', '1');
          return;
        }
        if (phase === 'preview') {
          setPhase('answering');
          input.disabled = false;
          input.focus({ preventScroll: true });
        }
        const remaining = deadline - t;
        const seconds = Math.max(0, Math.ceil(remaining / 1000));
        submitBtn.disabled = !input.value.trim();
        screen.classList.toggle('dbt-timer-hot', remaining <= 3050);
        timerNum.textContent = String(seconds);
        screen.style.setProperty('--time', String(Math.max(0, remaining / limit)));
        screen.style.setProperty('--urgency', seconds <= 3 && !still ? String((1 - seconds / 4) * (0.35 + Math.sin(t * 0.012) * 0.2)) : '0');
        if (seconds > 0 && seconds <= 3 && seconds !== lastTick) {
          sound.event('tick');
          lastTick = seconds;
        }
        if (remaining <= 0) finish(true);
      };
      const interval = setInterval(tick, 80);
      stopTimer = () => {
        clearInterval(interval);
        screen.style.setProperty('--urgency', '0');
      };
      tick();

      function finish(timedOut: boolean): void {
        if (done) return;
        const raw = input.value.trim();
        if (!raw && !timedOut) return;
        const r = scoreAnswer(prompt, raw, { provider, timedOut });
        if (!r.rarity && !timedOut) {
          // Not on the list: OpenKrillion rejects it and the clock keeps running.
          answerStatus.className = 'dbt-answer-status';
          answerStatus.textContent = `“${raw}” isn’t on the list. try another. `;
          const flag = el('button', 'dbt-flag', 'it should count');
          flag.type = 'button';
          flag.addEventListener('click', () => {
            addReport({ promptId: prompt.id, prompt: prompt.text, guess: raw });
            flag.replaceWith(el('span', 'dbt-flag-done', 'noted ✓'));
            input.focus();
          });
          answerStatus.append(flag);
          sound.event('reject');
          replay(input, 'dbt-shake');
          input.value = '';
          submitBtn.disabled = true;
          return;
        }
        // A typo or alias: show what it corrects to first, as OpenKrillion
        // does; submitting the corrected text again scores it.
        if (r.answer && !timedOut && normalizeAnswer(raw) !== normalizeAnswer(r.answer)) {
          answerStatus.className = 'dbt-answer-status dbt-correction';
          const line = el('span', 'dbt-dym');
          line.append(`“${raw}” → `, el('strong', 'dbt-dym-answer', `“${r.answer}”`));
          answerStatus.replaceChildren(line, el('small', undefined, 'submit again to confirm · or edit'));
          input.value = r.answer;
          submitBtn.disabled = false;
          return;
        }
        done = true;
        abandon = () => {};
        stopTimer();
        const before = total;
        const standing = save(index, r);
        sound.event('submit');
        const rect = input.getBoundingClientRect();
        for (let i = 0; i < 12; i++) ocean.typeAt(rect.left + Math.random() * rect.width, rect.top + Math.random() * rect.height, 1);
        plunge(index, standing, before);
      }
      skipBtn.onclick = () => {
        if (done || phase !== 'answering') return;
        done = true;
        abandon = () => {};
        stopTimer();
        const standing = save(index, scoreAnswer(prompt, '', { provider }));
        plunge(index, standing, total);
      };
      form.onsubmit = (e) => {
        e.preventDefault();
        finish(false);
      };
      input.oninput = () => {
        const r = input.getBoundingClientRect();
        ocean.typeAt(r.left + 14 + Math.min(11 * input.value.length, r.width - 28), r.top + 5);
        answerStatus.className = 'dbt-answer-status';
        answerStatus.textContent = '';
        submitBtn.disabled = phase !== 'answering' || !input.value.trim();
      };
    };

    /** The answer sinks past the tier lines to its depth. */
    const plunge = (index: number, r: PromptResult, before: number): void => {
      const tier = r.rarity;
      setPhase('plunge');
      screen.dataset.tier = tier ?? 'miss';
      showScore(before);
      updateHud(res, index);
      const color = tier ? TIER_COLOR[tier] : MISS_COLOR;
      falling.textContent = r.answer ? `“${r.answer.toUpperCase()}”` : r.guess ? `“${r.guess.toUpperCase()}”` : '';
      falling.style.color = color;
      falling.style.setProperty('--chip-color', color);
      ladder.replaceChildren();
      if (tier) {
        for (const id of RARITIES) {
          const line = el('div', 'dbt-tier-line');
          line.dataset.tier = id;
          line.dataset.score = String(RARITY_INFO[id].points);
          line.style.setProperty('--line-color', TIER_COLOR[id]);
          const label = el('span');
          label.append(tierIcon(id), `${RARITY_INFO[id].name.toUpperCase()} · ${RARITY_INFO[id].points}`);
          line.append(label);
          ladder.append(line);
        }
      }
      if (tier) sound.event('sink');
      else {
        sound.event('miss');
        replay(stage, 'dbt-shake');
      }
      const old = before * 10;
      if (instant) {
        ocean.drop(old, tier, r.points, 1);
        ocean.settle();
        land(index, r, before);
        return;
      }
      const duration = DROP_MS[tier ?? 'miss'];
      const began = performance.now();
      let lastPassed = -1;
      const step = (t: number): void => {
        const p = Math.min(1, (t - began) / duration), e = easeInOut(p);
        ocean.drop(old, tier, r.points, p);
        const sway =
          tier === 'common' ? 36 * Math.sin(p * 7) * (1 - 0.25 * p)
          : Math.sin(p * (tier === 'vault' ? 24 : 16)) * (1 - p) * (tier === 'vault' ? 26 : 14);
        falling.style.left = `calc(50% - 24px + ${sway}px)`;
        falling.style.rotate = `${sway * (tier === 'common' ? 0.55 : 0.4)}deg`;
        falling.style.top = `${ocean.layout().height / 2 - 60}px`;
        const travelled = 90 + (r.points * 10 - 90) * e;
        Array.from(ladder.children).forEach((line, i) => {
          const node = line as HTMLElement;
          if (travelled >= Number(node.dataset.score) * 10 - 4 && !node.classList.contains('dbt-active')) {
            node.classList.add('dbt-active');
            if (i > lastPassed) {
              sound.event('tier');
              lastPassed = i;
            }
          }
        });
        if (p < 1) frame = requestAnimationFrame(step);
        else {
          frame = 0;
          ocean.settle();
          land(index, r, before);
        }
      };
      frame = requestAnimationFrame(step);
    };

    /** The landing card: icon, tier, answer, points, quip. */
    const land = (index: number, r: PromptResult, before: number): void => {
      setPhase('landed');
      const tier = r.rarity;
      const color = tier ? TIER_COLOR[tier] : MISS_COLOR;
      screen.dataset.tier = tier ?? 'miss';
      screen.style.setProperty('--tier', color);
      landing.replaceChildren();
      const icon = tierIcon(tier, 'dbt-land-icon');
      if (tier === 'vault') icon.style.visibility = 'hidden';
      const tierName = el('p', `dbt-eyebrow dbt-land-tier dbt-stamp-${tier ?? 'miss'}`, tier ? RARITY_INFO[tier].name.toUpperCase() : 'NOTHING LANDED');
      const ans = el('h2', 'dbt-land-answer', r.answer ? `“${r.answer}”` : r.guess ? `“${r.guess}”` : '—');
      const pts = el('p', 'dbt-land-points');
      pts.append(el('b', 'dbt-gain', `+${r.points} PTS`), r.points ? ` · sink ${(r.points * 10).toLocaleString('en-US')}m` : '');
      const quip = flipped && tier ? REVERSED_BLURB[tier] : judge(tier ?? (r.guess ? 'wrong' : r.timedOut ? 'timeout' : 'skip'));
      landing.append(icon, tierName, ans, pts, el('p', 'dbt-land-quip', quip));
      if (r.answer && r.guess && r.guess.trim().toLowerCase() !== r.answer.trim().toLowerCase()) {
        landing.append(el('p', 'dbt-typed', `you typed “${r.guess}”`));
      }
      const last = res.length >= prompts.length;
      nextBtn.textContent = last ? 'SURFACE ▲' : 'DESCEND ▼';
      nextBtn.onclick = () => {
        if (last) {
          sound.event('surface');
          if (!instant) ocean.moveCamera(-45, Math.min(9000, Math.max(2500, (totalPoints(res) * 10 + 30) * 3)), easeOut);
          showResults(prompts, res, mode);
        } else {
          sound.event('begin');
          ask(res.length);
        }
      };
      if (tier) sound.event(tier);
      const total = totalPoints(res);
      ocean.target = total * 10;
      ocean.roundIndex = index + 1;
      if (!ocean.fx) ocean.fx = { tier, progress: 1 };
      ocean.moveCamera(total * 10 + 30, instant ? 1 : 500);
      updateHud(res, null, last ? 'DIVE COMPLETE' : `PROMPT ${index + 1} OF 7`);
      const gold = tier === 'vault';
      if (gold && !instant) {
        replay(mascot, 'dbt-celebrate');
        ocean.goldLandAt = performance.now();
        showScore(before);
        later(1000, () => {
          mascot.classList.add('dbt-gold');
          mascotImg.src = KRILL_GOLD;
          ocean.burst('#ffd166', 42);
          animateScore(before, total, true);
        });
      } else {
        if (gold) {
          mascot.classList.add('dbt-gold');
          mascotImg.src = KRILL_GOLD;
        }
        animateScore(before, total);
      }
      if (tier === 'rare' || tier === 'deep') replay(stage, 'dbt-shake');
      if (r.points >= 50 && tier) {
        ocean.burst(color, r.points === 100 ? 36 : 22);
        flash.style.background = color;
        replay(flash, 'dbt-on');
      }
      setTimeout(() => nextBtn.focus(), 0);
    };

    ask(res.length);
  };

  const startDaily = (): void => {
    const today = loadDaily();
    if (today.done) showResults(today.prompts, today.results, { kind: 'daily', day: today.day });
    else play(today.prompts, { kind: 'daily', day: today.day }, today.results);
  };
  const startPractice = (): void => play(practiceSetFor(bank, now(), eventMode, deps.random), { kind: 'practice', reversed }, []);

  // ---- results
  const showResults = (prompts: readonly Prompt[], res: readonly PromptResult[], mode: Mode): void => {
    stopTimer();
    clearBeats();
    setPhase('done');
    screen.classList.toggle('dbt-practice', mode.kind === 'practice');
    const total = totalPoints(res);
    const max = maxPoints(prompts.length);
    showScore(total);
    updateHud(res, null, 'DIVE COMPLETE');
    ocean.roundIndex = 0;
    ocean.setDepth(0);
    if (instant) ocean.moveCamera(-45, 1);
    const band = bandFor(total);
    screen.style.setProperty('--tier', TIER_COLOR[band.tier]);
    const todayNum = dailySetFor(bank, now(), eventMode).day;
    const streak = store.streak(todayNum);
    if (res.some((r) => r.rarity === 'vault')) {
      mascot.classList.add('dbt-gold');
      mascotImg.src = KRILL_GOLD;
    }

    const head = el('header', 'dbt-result-header');
    head.append(el('span', 'dbt-result-brand', 'DEBATILLION'), el('span', undefined, mode.kind === 'daily' ? `Dive #${mode.day} complete` : (mode.reversed ? 'Noillitabed practice · not saved' : 'Practice dive · not saved')));
    const score = el('div', 'dbt-result-score');
    score.append(el('strong', 'dbt-score-num', String(total)), el('span', 'dbt-score-of', `-${(total * 10).toLocaleString('en-US')}m`));

    // OpenKrillion compares you with every diver; offline, the comparison is
    // with your own earlier dives in this event.
    const finished = store.finishedDays();
    const past = finished.filter((d) => mode.kind !== 'daily' || d.day !== mode.day).map((d) => totalPoints(d.results));
    const dist = el('div', 'dbt-distribution');
    const bins = Array.from({ length: 71 }, () => 0);
    for (const s of past) bins[Math.min(70, Math.round(s / 10))]!++;
    dist.innerHTML = distributionChart(past.length ? bins : [], total, past.length);
    const beat = past.length ? Math.round((past.filter((s) => s < total).length / past.length) * 100) : null;
    dist.append(el('p', undefined, mode.kind === 'practice' ? 'PRACTICE DIVE · YOUR DAILY SCORE STAYS UNCHANGED' : beat === null ? 'YOUR SCORE · MORE DAILY DIVES NEEDED FOR COMPARISON' : `BETTER THAN ${beat}% OF YOUR ${past.length} EARLIER DIVES`));

    const chart = el('div', 'dbt-dive-chart');
    chart.setAttribute('role', 'img');
    chart.setAttribute('aria-label', 'Seven answer scores, the surface at the top and the vault floor at the bottom');
    for (const g of [0, 25, 50, 75, 100]) {
      const line = el('div', 'dbt-chart-grid');
      line.style.top = `${g}%`;
      line.append(el('span', undefined, g === 0 ? '0m' : `−${g}`));
      chart.append(line);
    }
    const cols = el('div', 'dbt-dive-columns');
    res.forEach((r, i) => {
      const col = el('div', `dbt-dive-column dbt-cell-${r.rarity ?? 'miss'}`);
      col.title = `Prompt ${i + 1}: ${r.answer ?? 'miss'}, ${r.points} points`;
      col.style.setProperty('--drop', `${r.rarity ? LOG_DEPTH[r.rarity] : 3}%`);
      col.style.setProperty('--delay', `${i * 90}ms`);
      col.style.setProperty('--dot-color', r.rarity ? TIER_COLOR[r.rarity] : '#43556b');
      const dot = el('div', 'dbt-dive-dot');
      dot.append(tierIcon(r.rarity));
      col.append(el('div', 'dbt-dive-stem'), dot, el('span', undefined, String(i + 1)));
      cols.append(col);
    });
    chart.append(cols);

    const bands = el('ul', 'dbt-band-list');
    for (const b of BANDS) {
      const li = el('li', b === band ? 'dbt-current' : undefined);
      const range = el('span', 'dbt-band-range', `${b.min}${b.min === 450 ? '+' : `–${b.max}`}`);
      range.style.color = TIER_COLOR[b.tier];
      li.append(tierIcon(b.tier), range, el('span', undefined, `${b.name}. ${b.text}`));
      bands.append(li);
    }

    const share = el('div', 'dbt-share-actions');
    const actions = el('div', 'dbt-actions');
    let focus: HTMLButtonElement;
    if (mode.kind === 'daily') {
      const copyBtn = btn('dbt-quiet', 'Copy result', () => {
        void copy(shareText(mode.day, res, streak, eventMode === 'all' ? undefined : EVENT_LABELS[eventMode])).then((ok) => {
          if (ok) {
            copyBtn.textContent = 'Copied ✓';
            setTimeout(() => (copyBtn.textContent = 'Copy result'), 2200);
          }
          showToast(ok ? 'Result copied. It has no answers in it, so it is safe to post.' : CLIPBOARD_BUSY_MESSAGE);
        });
      });
      focus = copyBtn;
      share.append(copyBtn);
      actions.append(btn('dbt-quiet', 'KEEP DIVING ∞', startPractice), btn('dbt-quiet', 'READING ROOM ⌂', () => showTitle(false)));
    } else {
      const todayDone = !!store.day(todayNum)?.done;
      focus = btn('dbt-quiet', 'KEEP DIVING ∞', startPractice);
      share.append(focus);
      actions.append(btn('dbt-quiet', todayDone ? 'TODAY’S DIVE ⟲' : 'BACK TO THE READING ROOM ▲', () => showTitle(false)));
    }

    // The catch: one row per prompt, opening to every accepted answer.
    const review = el('ul', 'dbt-answer-review');
    prompts.forEach((prompt, i) => {
      const r = res[i];
      const li = el('li', 'dbt-item');
      const toggle = el('button', 'dbt-review-toggle');
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', 'false');
      toggle.style.setProperty('--dot-color', r?.rarity ? TIER_COLOR[r.rarity] : '#43556b');
      const dot = el('i', 'dbt-review-dot');
      const q = el('span', 'dbt-review-question', prompt.text);
      const small = el('small', undefined, r?.answer ?? (r?.guess ? `✕ ${r.guess}` : r?.timedOut ? 'time ran out' : '—'));
      q.append(small);
      const sign = el('span', 'dbt-review-sign', '+');
      toggle.append(el('span', 'dbt-review-number', String(i + 1)), dot, q, el('span', 'dbt-review-points', String(r?.points ?? 0)), sign);
      const box = el('div', 'dbt-review-expanded');
      box.hidden = true;
      // Built on first open: a prompt can have hundreds of answers.
      let built = false;
      const build = (): void => {
        built = true;
      const list = el('ul', 'dbt-review-list');
      for (const group of answersByRarity(prompt)) {
        for (const a of group.answers) {
          const row = el('li');
          row.style.color = TIER_COLOR[group.rarity];
          const name = el('span', undefined, a.text);
          if (r?.answer === a.text) name.append(el('b', 'dbt-you', 'YOU'));
          row.append(name, el('span', undefined, `+${RARITY_INFO[group.rarity].points}`));
          list.append(row);
        }
      }
      const count = list.children.length;
      if (count > 30) {
        const search = el('input', 'dbt-search-answers');
        search.placeholder = `search ${count} answers…`;
        search.setAttribute('aria-label', 'Search accepted answers');
        search.addEventListener('input', () => {
          const text = search.value.toLowerCase();
          for (const li of Array.from(list.children) as HTMLElement[]) li.hidden = !li.textContent!.toLowerCase().includes(text);
        });
        box.append(search);
      }
      box.append(list);
      };
      toggle.addEventListener('click', () => {
        if (!built) build();
        const isOpen = toggle.getAttribute('aria-expanded') === 'true';
        toggle.setAttribute('aria-expanded', String(!isOpen));
        sign.textContent = isOpen ? '+' : '−';
        box.hidden = isOpen;
      });
      li.append(toggle, box);
      review.append(li);
    });

    // The logbook line, the countdown to tomorrow's dive and the footer.
    const scores = finished.map((d) => totalPoints(d.results));
    const logbook = el('p', 'dbt-logbook-line', `streak ${streak} · played ${scores.length} · avg ${scores.length ? Math.round(scores.reduce((s, n) => s + n, 0) / scores.length) : 0} · best ${scores.length ? Math.max(...scores) : 0}`);
    const countdown = el('p', 'dbt-reset-countdown');
    const tickCountdown = (): void => {
      const next = new Date(now());
      next.setHours(24, 0, 0, 0);
      const d = Math.max(0, (next.getTime() - now().getTime()) / 1000);
      countdown.textContent = `next dive in ${Math.floor(d / 3600)}:${String(Math.floor((d % 3600) / 60)).padStart(2, '0')}:${String(Math.floor(d % 60)).padStart(2, '0')}`;
    };
    tickCountdown();
    // Cleared with the other beats when the screen changes.
    beats.push(setInterval(tickCountdown, 1000));
    const footer = el('footer', 'dbt-footer');
    const credit = el('a', undefined, 'OpenKrillion ↗');
    credit.href = 'https://github.com/VulcanEon/openkrillion.com-service';
    credit.target = '_blank';
    credit.rel = 'noopener noreferrer';
    const by = el('p', 'dbt-independent', 'Look and sound adapted from ');
    by.append(credit, ' (MIT).');
    footer.append(el('p', undefined, 'one in a debatillion. Open stacks. Open archive.'), by);
    const reports = readReports();
    if (reports.length) {
      const copyReports = btn('dbt-quiet dbt-reports', `Copy ${reports.length} missing-answer report${reports.length === 1 ? '' : 's'}`, () => {
        const text = reports.map((r) => `${r.promptId}\t${r.prompt}\t${r.guess}`).join('\n');
        void copy(text).then((ok) => showToast(ok ? 'Reports copied. Send them in and they can be added to the answer list.' : CLIPBOARD_BUSY_MESSAGE));
      });
      footer.append(copyReports);
    }

    const rule = (text: string): HTMLElement => el('p', 'dbt-rule', text);
    results.replaceChildren(
      head, score, dist,
      rule('DIVE LOG · DEEPER = RARER'), chart,
      rule('THE BEARING'), bands,
      share, actions,
      rule('THE CATCH · TAP A PROMPT FOR EVERY ANSWER'), review,
      rule('LOGBOOK'), logbook, countdown,
      footer,
    );
    results.scrollTop = 0;
    setTimeout(() => focus.focus(), 0);
  };

  removeKeys = installModalKeys(screen, overlayToken, (e) => {
    // Escape does nothing: a stray press must not end a dive. Close with ×.
    return e.key === 'Escape';
  });
  document.body.appendChild(screen);
  ocean.resize();
  armDialogFocus(screen, 'dialog', 'Debatillion');
  showTitle(true, true);
}

/** Test hook: forget a game left open by a failed test. */
export function _resetFlowillionForTests(): void {
  open = false;
}