/**
 * The Flowillion game screen. One pixel panel over an evidence archive:
 * a dark header bar with the score, then the game. The archive behind
 * is four rooms (archive-scene.ts), and the camera snaps a floor deeper
 * as the score rises, from the reading room down to the vault.
 *
 * Each answer gets one orchestrated reveal: the answer on a pixel card
 * with its tier's colour, the tier name popping in under it, "+N" counting
 * up under that while a copy flies to the header score. Rare and rarer
 * add a ring flash and square sparks; a Vault Find also shakes the panel.
 * Under reduced motion all of it is an instant change of state, and the
 * end state is the same either way.
 *
 * Today's game is saved after every answer (store.ts), so it can be
 * played once. Practice rounds draw from days already aired and are
 * never saved.
 */

import { pushOverlay, popOverlay } from '../../editor/overlay-stack.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from '../../editor/text-prompt.js';
import { writeClipboardText, CLIPBOARD_BUSY_MESSAGE } from '../../editor/clipboard-write.js';
import { showToast } from '../../editor/toast.js';
import { BANK } from './bank.js';
import { dailySet, practiceSet } from './daily.js';
import { answersByRarity, bankRarity, maxPoints, scoreAnswer, shareText, totalPoints, type RarityProvider } from './scoring.js';
import { FlowStore } from './store.js';
import { EVENT_LABELS, RARITIES, RARITY_INFO, type Prompt, type PromptResult, type Rarity } from './types.js';
import { buildRoom, CROSS, FLOOR_NAMES, FLOOR_TAGS, FLOORS, glyph, ROOM_H, ROOM_W } from './archive-scene.js';
import './flowillion.css';

export const TIME_LIMIT_MS = 25_000;

/** Segments in the timer bar; it drops one at a time. */
const TIMER_BLOCKS = 20;
/** Square sparks off the answer card, for Rare and rarer. */
const SPARKS = 8;
const SPARK_TIERS: readonly Rarity[] = ['rare', 'deep', 'vault'];

/** The reveal's beats, in ms from the moment an answer is scored. */
const BEAT_POP = 300;
const BEAT_FLY = 700;
const FLY_MS = 360;
const BEAT_LAND = BEAT_FLY + FLY_MS;

export interface FlowillionDeps {
  bank?: readonly Prompt[];
  store?: FlowStore;
  now?: () => Date;
  provider?: RarityProvider;
  timeLimitMs?: number;
  /** Practice picks (tests pass a seeded one). */
  random?: () => number;
  copy?: (text: string) => Promise<boolean>;
}

type Mode = { kind: 'daily'; day: number } | { kind: 'practice' };

let open = false;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A pixel button: `main` is the one yellow action on a screen. */
function button(label: string, onClick: () => void, kind: 'main' | 'second' = 'second'): HTMLButtonElement {
  const b = el('button', `pmd-flow-btn pmd-flow-btn-${kind}`, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** A wrong guess, struck through in red pen. */
function struck(text: string): HTMLElement {
  return el('s', 'pmd-flow-struck', text);
}

/** The answer as a pixel card: a dark border, a strip of the tier's
 *  colour on top, a hard drop shadow. A Vault Find's card is inverted,
 *  gold on navy. A miss's card is grey with the guess struck through. */
function answerCard(text: string, rarity: Rarity | null): HTMLElement {
  const card = el('div', `pmd-flow-card pmd-flow-card-${rarity ?? 'miss'}`);
  card.append(el('span', 'pmd-flow-card-text', text));
  return card;
}

/** A tier's name on a chip of its colour. */
function chip(rarity: Rarity | null, label?: string): HTMLElement {
  return el('span', `pmd-flow-chip pmd-flow-chip-${rarity ?? 'miss'}`, label ?? (rarity ? RARITY_INFO[rarity].name : 'Miss'));
}

/** What a missed prompt came to, in words. */
function missLabel(r: PromptResult | undefined): string {
  if (r?.guess) return 'Not on the list';
  return r?.timedOut ? 'Time ran out' : 'Passed';
}

/** How deep a floor is, as a rank. */
const RANKS = ['Stayed in the reading room', 'Reached the stacks', 'Reached the files', 'Reached the vault'];

export function isFlowillionOpen(): boolean {
  return open;
}

export function openFlowillion(deps: FlowillionDeps = {}): void {
  if (open || typeof document === 'undefined') return;
  open = true;
  const bank = deps.bank ?? BANK;
  const store = deps.store ?? new FlowStore();
  const now = deps.now ?? (() => new Date());
  const provider = deps.provider ?? bankRarity;
  const limit = deps.timeLimitMs ?? TIME_LIMIT_MS;
  const copy = deps.copy ?? writeClipboardText;

  const restoreFocus = captureFocusForDialog();
  const overlayToken = pushOverlay();
  const screen = el('div', 'pmd-flow-screen');

  // ---- the archive: four rooms in a column, and a depth meter
  const scene = el('div', 'pmd-flow-scene');
  scene.setAttribute('aria-hidden', 'true');
  const camera = el('div', 'pmd-flow-camera');
  const rooms = Array.from({ length: FLOORS }, (_, f) => {
    const room = el('div', `pmd-flow-room pmd-flow-room-${f}`);
    const art = buildRoom(f);
    room.append(art);
    camera.append(room);
    return { room, art };
  });
  // The depth meter: four cells, no words (the header names the floor).
  const meter = el('div', 'pmd-flow-meter');
  const meterCells = FLOOR_NAMES.map(() => el('span', 'pmd-flow-meter-cell'));
  const meterCol = el('div', 'pmd-flow-meter-col');
  meterCol.append(...meterCells);
  meter.append(meterCol);
  scene.append(camera, meter);

  // ---- the panel: header bar, timer, body
  const dialog = el('div', 'pmd-flow-dialog');
  const column = el('div', 'pmd-flow-column');
  const panel = el('div', 'pmd-flow-panel');
  const bar = el('div', 'pmd-flow-bar');
  const brand = el('div', 'pmd-flow-brand');
  const dayLabel = el('span', 'pmd-flow-day');
  brand.append(el('span', 'pmd-flow-title', 'Flowillion'), dayLabel);
  const floorLabel = el('span', 'pmd-flow-floor');
  const scoreLabel = el('span', 'pmd-flow-hud-score');
  const closeX = el('button', 'pmd-flow-x');
  closeX.type = 'button';
  closeX.title = 'Close (Esc)';
  closeX.setAttribute('aria-keyshortcuts', 'Escape');
  closeX.append(el('span', 'pmd-flow-sr', 'Close'), glyph(CROSS, 'pmd-flow-x-glyph'));
  const hudRight = el('div', 'pmd-flow-hud');
  hudRight.append(floorLabel, scoreLabel, closeX);
  bar.append(brand, hudRight);
  // The timer drains from the right; the seconds left show inside it
  // near the end.
  const timer = el('div', 'pmd-flow-timer');
  const blockRow = el('div', 'pmd-flow-tblocks');
  blockRow.setAttribute('aria-hidden', 'true');
  const blocks = Array.from({ length: TIMER_BLOCKS }, () => el('span', 'pmd-flow-tblock'));
  blockRow.append(...blocks);
  const secs = el('span', 'pmd-flow-secs');
  secs.setAttribute('role', 'timer');
  timer.append(blockRow, secs);
  const body = el('div', 'pmd-flow-body');
  panel.append(bar, timer, body);
  column.append(panel);
  dialog.append(column);
  screen.append(scene, dialog);
  const strip = el('ol', 'pmd-flow-strip');
  strip.setAttribute('aria-label', 'Your seven answers');

  // ---- pending beats of a reveal, cleared whenever the screen changes
  let beats: ReturnType<typeof setTimeout>[] = [];
  let flyer: HTMLElement | null = null;
  const later = (ms: number, fn: () => void): void => {
    beats.push(setTimeout(fn, ms));
  };
  const clearBeats = (): void => {
    beats.forEach(clearTimeout);
    beats = [];
    flyer?.remove();
    flyer = null;
  };
  /** Restart a one-shot CSS animation class on a node. */
  const replay = (node: Element, cls: string): void => {
    node.classList.remove(cls);
    void (node as HTMLElement).offsetWidth;
    node.classList.add(cls);
  };

  // ---- the camera: snaps a whole room at a time
  let floor = 0;
  let roomH = 0;
  const place = (): void => {
    camera.style.transform = `translate3d(0, ${-floor * roomH}px, 0)`;
    meterCells.forEach((c, i) => {
      c.classList.toggle('pmd-flow-meter-here', i === floor);
      c.classList.toggle('pmd-flow-meter-past', i < floor);
    });
    floorLabel.textContent = FLOOR_TAGS[floor]!;
  };
  const layout = (): void => {
    const vw = screen.clientWidth || window.innerWidth || ROOM_W * 2;
    const vh = screen.clientHeight || window.innerHeight || ROOM_H * 2;
    roomH = vh;
    // Whole-number pixels, big enough that one room covers the window.
    const scale = Math.max(2, Math.ceil(vw / ROOM_W), Math.ceil(vh / ROOM_H));
    for (const { room, art } of rooms) {
      room.style.height = `${vh}px`;
      art.style.width = `${ROOM_W * scale}px`;
      art.style.height = `${ROOM_H * scale}px`;
      art.style.left = `${Math.floor((vw - ROOM_W * scale) / 2)}px`;
      art.style.top = `${Math.floor((vh - ROOM_H * scale) / 2)}px`;
    }
    camera.classList.add('pmd-flow-camera-still');
    place();
    void camera.offsetWidth;
    camera.classList.remove('pmd-flow-camera-still');
  };
  const floorOf = (points: number, of: number): number =>
    of > 0 ? Math.min(FLOORS - 1, Math.max(0, Math.floor((points / of) * FLOORS))) : 0;
  const setScore = (points: number): void => {
    scoreLabel.textContent = String(points);
  };
  /** Show this score and the floor it reaches, at once. */
  const sinkTo = (points: number, of: number): void => {
    floor = floorOf(points, of);
    setScore(points);
    place();
  };
  window.addEventListener('resize', layout);

  let stopTimer = (): void => {};
  /** Set while a prompt of today's game is on screen: closing then
   *  counts it as passed, so reopening cannot buy a fresh timer. */
  let abandon = (): void => {};
  let removeKeys = (): void => {};
  const close = (): void => {
    if (!open) return;
    abandon();
    open = false;
    stopTimer();
    removeKeys();
    clearBeats();
    window.removeEventListener('resize', layout);
    popOverlay(overlayToken);
    screen.remove();
    restoreFocus();
  };
  closeX.addEventListener('click', close);

  const onScreen = (name: 'title' | 'howto' | 'play' | 'results', practice = false): void => {
    clearBeats();
    for (const n of ['title', 'howto', 'play', 'results']) dialog.classList.toggle(`pmd-flow-on-${n}`, n === name);
    dialog.classList.toggle('pmd-flow-practice', practice);
    panel.classList.remove('pmd-flow-thud', 'pmd-flow-flip', 'pmd-flow-shake');
    secs.textContent = '';
    body.scrollTop = 0;
    dialog.scrollTop = 0;
  };

  /** The seven pips: answered ones fill with their tier's colour. */
  const drawStrip = (count: number, results: readonly PromptResult[], current: number | null, fresh: number | null = null, big = false): void => {
    strip.classList.remove('pmd-flow-strip-reveal');
    strip.classList.toggle('pmd-flow-strip-big', big);
    strip.replaceChildren();
    for (let i = 0; i < count; i++) {
      const r = results[i];
      const cell = el('li', 'pmd-flow-cell');
      cell.style.setProperty('--i', String(i));
      if (r && !r.rarity) cell.append(glyph(CROSS, 'pmd-flow-cell-x'), el('span', 'pmd-flow-sr', String(i + 1)));
      else cell.textContent = String(i + 1);
      if (r) {
        cell.classList.add(r.rarity ? `pmd-flow-cell-${r.rarity}` : 'pmd-flow-cell-miss');
        cell.title = r.rarity ? RARITY_INFO[r.rarity].name : 'Miss';
      }
      if (i === fresh) cell.classList.add('pmd-flow-cell-new');
      if (i === current) {
        cell.classList.add('pmd-flow-cell-now');
        cell.setAttribute('aria-current', 'step');
      }
      strip.append(cell);
    }
  };

  /** Today's prompts and what is saved for them. With `settle`, a prompt left on screen
   *  by a reload or a quit (or shown in another window) is settled as a miss. */
  const loadDaily = (settle = true): { day: number; prompts: Prompt[]; results: PromptResult[]; done: boolean } => {
    const { day, prompts: todays } = dailySet(bank, now());
    // Keep the prompts already answered even if a bank update has since
    // changed the day's set; fill the rest from today's set.
    const byId = new Map(bank.map((x) => [x.id, x]));
    const answered = (store.day(day)?.results ?? []).map((r) => byId.get(r.promptId)).filter((x): x is Prompt => !!x);
    const prompts = [...answered, ...todays.filter((x) => !answered.includes(x))].slice(0, todays.length);
    const saved = settle ? store.settleShown(day, (i) => scoreAnswer(prompts[i]!, '', { provider, timedOut: true }), prompts.length) : store.day(day);
    return { day, prompts, results: saved?.results ?? [], done: !!saved?.done };
  };

  // ---- title screen
  const showTitle = (settle = true): void => {
    stopTimer();
    onScreen('title');
    const today = loadDaily(settle);
    if (today.done) {
      showResults(today.prompts, today.results, { kind: 'daily', day: today.day });
      return;
    }
    dayLabel.textContent = `Day ${today.day}`;
    sinkTo(totalPoints(today.results), maxPoints(today.prompts.length));
    const wrap = el('div', 'pmd-flow-titlecard');
    wrap.append(
      el('h1', 'pmd-flow-wordmark-text', 'Flowillion'),
      el('p', 'pmd-flow-tagline', 'Seven prompts. Rarer answers dig deeper.'),
    );
    // Only a game already under way needs a word about where it stands.
    if (today.results.length) {
      const left = today.prompts.length - today.results.length;
      wrap.append(el('p', 'pmd-flow-status', `Day ${today.day}: ${left} of ${today.prompts.length} prompts left`));
    }
    const playBtn = button('Play today', () => {
      if (store.seenHowTo) startDaily();
      else showHowTo(startDaily, 'Start');
    }, 'main');
    const menu = el('div', 'pmd-flow-menu');
    menu.append(
      playBtn,
      button('Practice', () => startPractice()),
      button('How to play', () => showHowTo(() => showTitle(false), 'Back')),
    );
    wrap.append(menu);
    body.replaceChildren(wrap);
    setTimeout(() => playBtn.focus(), 0);
  };

  // ---- how to play
  const showHowTo = (then: () => void, label: string): void => {
    stopTimer();
    onScreen('howto');
    const intro = el('div', 'pmd-flow-howto');
    intro.append(
      el('h2', 'pmd-flow-heading', 'How to play'),
      el('p', 'pmd-flow-text', `Seven debate prompts a day, the same for everyone. Type one answer to each; you have ${Math.round(limit / 1000)} seconds, and small typos are fine. Any right answer scores, and the rarer it is, the more it is worth and the deeper into the archive you dig.`),
    );
    const legend = el('ul', 'pmd-flow-legend');
    for (const r of [...RARITIES].reverse()) {
      const row = el('li', 'pmd-flow-legend-row');
      row.append(chip(r), el('span', 'pmd-flow-legend-pts', `+${RARITY_INFO[r].points}`), el('span', 'pmd-flow-legend-blurb', RARITY_INFO[r].blurb));
      legend.append(row);
    }
    intro.append(legend, el('p', 'pmd-flow-text pmd-flow-muted', 'One game a day. Esc closes it; closing mid-prompt counts that prompt as a pass. Practice replays earlier prompts and does not count toward your streak.'));
    const go = button(label, () => {
      store.markHowToSeen();
      then();
    }, 'main');
    const actions = el('div', 'pmd-flow-actions');
    actions.append(go);
    intro.append(actions);
    body.replaceChildren(intro);
    setTimeout(() => go.focus(), 0);
  };

  // ---- one game (today's or practice)
  const play = (prompts: readonly Prompt[], mode: Mode, prior: readonly PromptResult[]): void => {
    const results: PromptResult[] = [...prior];
    const max = maxPoints(prompts.length);
    dayLabel.textContent = mode.kind === 'daily' ? `Day ${mode.day}` : 'Practice round';
    sinkTo(totalPoints(results), max);

    /** Save an answer of today's game and return the answer that stands
     *  for that slot: another window may have saved it first. */
    const save = (index: number, r: PromptResult): PromptResult => {
      if (mode.kind !== 'daily') {
        results.push(r);
        return r;
      }
      const saved = store.record(mode.day, index, r, prompts.length);
      results.splice(0, results.length, ...saved.results);
      return saved.results[index] ?? r;
    };

    const ask = (index: number, flip = false): void => {
      if (index >= prompts.length) {
        showResults(prompts, results, mode);
        return;
      }
      onScreen('play', mode.kind === 'practice');
      sinkTo(totalPoints(results), max);
      const prompt = prompts[index]!;
      drawStrip(prompts.length, results, index);
      const sheet = el('div', 'pmd-flow-ask');
      const meta = el('div', 'pmd-flow-meta');
      meta.append(el('span', 'pmd-flow-event', EVENT_LABELS[prompt.event]), el('span', 'pmd-flow-count', `Prompt ${index + 1} of ${prompts.length}`));
      const question = el('h2', 'pmd-flow-prompt', prompt.text);
      question.id = 'pmd-flow-prompt-text';
      const form = el('form', 'pmd-flow-form');
      const input = el('input', 'pmd-flow-input');
      input.type = 'text';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.setAttribute('aria-labelledby', 'pmd-flow-prompt-text');
      input.placeholder = 'Your answer';
      const submit = el('button', 'pmd-flow-btn pmd-flow-btn-main', 'Answer');
      submit.type = 'submit';
      const actions = el('div', 'pmd-flow-actions');
      actions.append(button('Pass', () => finish(true, false)), submit);
      form.append(input, actions);
      sheet.append(strip, meta, question, form);
      body.replaceChildren(sheet);
      if (flip && !reducedMotion()) replay(panel, 'pmd-flow-flip');

      let done = false;
      const deadline = Date.now() + limit;
      const still = reducedMotion();
      const tick = (): void => {
        const left = Math.max(0, deadline - Date.now());
        const s = Math.ceil(left / 1000);
        // Whole segments go out from the right; the last lit one empties
        // in quarters, so the bar moves from the first second.
        const share = (left / limit) * TIMER_BLOCKS;
        const lit = Math.ceil(share);
        const part = Math.ceil((share - (lit - 1)) * 4) / 4;
        blocks.forEach((b, i) => {
          b.classList.toggle('pmd-flow-tblock-off', i >= lit);
          if (i === lit - 1 && part < 1) b.style.setProperty('--part', String(part));
          else b.style.removeProperty('--part');
        });
        // The number shows only in the last few seconds (or always when
        // motion is reduced, since the bar then does not blink).
        secs.textContent = still || s <= 5 ? `${s}s` : '';
        timer.classList.toggle('pmd-flow-low', s <= 5);
        if (left <= 0) finish(false, true);
      };
      const interval = setInterval(tick, 250);
      stopTimer = () => {
        clearInterval(interval);
        timer.classList.remove('pmd-flow-low');
        secs.textContent = '';
      };
      tick();

      if (mode.kind === 'daily') {
        store.markShown(mode.day, index);
        abandon = () => {
          if (done) return;
          done = true;
          save(index, scoreAnswer(prompt, '', { provider }));
        };
      }

      // A timeout submits whatever is typed by then.
      function finish(passed: boolean, timedOut: boolean): void {
        if (done) return;
        const r = scoreAnswer(prompt, passed ? '' : input.value, { provider, timedOut });
        done = true;
        abandon = () => {};
        stopTimer();
        const standing = save(index, r);
        feedback(index, standing);
      }
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        finish(false, false);
      });
      setTimeout(() => input.focus(), 0);
    };

    /** The reveal: the same panel, now showing what the answer came to. */
    const feedback = (index: number, r: PromptResult): void => {
      clearBeats();
      // The flip that brought this prompt in would otherwise outrank the
      // shake and the thud (same specificity, later in the CSS).
      panel.classList.remove('pmd-flow-flip', 'pmd-flow-shake', 'pmd-flow-thud');
      const still = reducedMotion();
      const before = totalPoints(results) - r.points;
      const beforeFloor = floorOf(before, max);
      drawStrip(prompts.length, results, null, index);
      const prompt = prompts[index]!;
      const sheet = el('div', `pmd-flow-verdict${r.rarity ? ` pmd-flow-got-${r.rarity}` : ' pmd-flow-got-miss'}`);
      sheet.setAttribute('role', 'status');
      sheet.append(strip, el('p', 'pmd-flow-asked', prompt.text));
      // A fixed-height stage: the card, the tier name under it, the points
      // under that. The Next button below never moves as they appear.
      const reveal = el('div', 'pmd-flow-reveal');
      const stamp = el('div', `pmd-flow-stamp pmd-flow-stamp-${r.rarity ?? 'miss'}`, r.rarity ? RARITY_INFO[r.rarity].name : missLabel(r));
      let gain: HTMLElement | null = null;
      let card: HTMLElement | null = null;
      if (r.answer && r.rarity) {
        card = answerCard(r.answer, r.rarity);
        gain = el('div', 'pmd-flow-gain', `+${still ? r.points : 0}`);
        reveal.append(card, stamp, gain);
        if (SPARK_TIERS.includes(r.rarity) && !still) {
          const burst = el('div', 'pmd-flow-burst');
          // Placed at the card's corners and edge midpoints (see the CSS).
          for (let i = 0; i < SPARKS; i++) burst.append(el('span', 'pmd-flow-spark'));
          card.append(burst);
        }
      } else {
        if (r.guess) reveal.append(answerCard(r.guess, null));
        reveal.append(stamp);
      }
      if (r.answer && r.guess.trim().toLowerCase() !== r.answer.trim().toLowerCase()) {
        reveal.append(el('p', 'pmd-flow-typed', `You typed “${r.guess}”`));
      }
      sheet.append(reveal);
      const last = results.length >= prompts.length;
      const next = button(last ? 'See results' : 'Next prompt', () => ask(results.length, true), 'main');
      const actions = el('div', 'pmd-flow-actions');
      actions.append(next);
      sheet.append(actions);
      body.replaceChildren(sheet);
      setTimeout(() => next.focus(), 0);

      const total = totalPoints(results);
      if (still || !gain || !card) {
        // A miss shakes the panel as the red pen strikes through it.
        if (!still && !r.rarity) replay(panel, 'pmd-flow-shake');
        sinkTo(total, max);
        return;
      }
      // Score and floor stay where they were until the points land.
      setScore(before);
      const points = r.points;
      const g = gain;
      const c = card;
      const steps = 6;
      for (let k = 1; k <= steps; k++) later(BEAT_POP + k * 50, () => void (g.textContent = `+${Math.round((points * k) / steps)}`));
      // Rare and rarer: a ring flashes round the card for a few frames;
      // a Vault Find also shakes the panel.
      if (SPARK_TIERS.includes(r.rarity!)) {
        later(BEAT_POP, () => {
          replay(c, 'pmd-flow-ring');
          if (r.rarity === 'vault') replay(panel, 'pmd-flow-shake');
        });
      }
      // A copy of the points flies to the header score. It leaves from
      // under the tier name, runs right past the card's edge, then up, so
      // it never crosses the answer. The "+N" itself stays put.
      later(BEAT_FLY, () => {
        const from = g.getBoundingClientRect();
        const to = scoreLabel.getBoundingClientRect();
        const past = c.getBoundingClientRect();
        const fly = el('span', `pmd-flow-fly${r.rarity === 'common' ? ' pmd-flow-fly-small' : ''}`, g.textContent ?? '');
        fly.setAttribute('aria-hidden', 'true');
        fly.style.left = `${from.left}px`;
        fly.style.top = `${from.top}px`;
        screen.append(fly);
        flyer = fly;
        if (typeof fly.animate !== 'function') return;
        const side = Math.max(to.left, past.right + 8) - from.left;
        const rise = to.top - from.top;
        fly.animate(
          [
            { transform: 'translate(0, 0)' },
            { transform: `translate(${side}px, 0)`, offset: 0.34 },
            { transform: `translate(${side}px, ${rise}px)`, offset: 0.84 },
            { transform: `translate(${to.left - from.left}px, ${rise}px)` },
          ],
          { duration: FLY_MS, easing: 'steps(9, end)', fill: 'forwards' },
        );
      });
      later(BEAT_LAND, () => {
        flyer?.remove();
        flyer = null;
        floor = floorOf(total, max);
        setScore(total);
        replay(scoreLabel, 'pmd-flow-bump');
        if (floor !== beforeFloor) {
          place();
          later(600, () => replay(panel, 'pmd-flow-thud'));
        }
      });
    };

    ask(results.length);
  };

  const startDaily = (): void => {
    const today = loadDaily();
    if (today.done) showResults(today.prompts, today.results, { kind: 'daily', day: today.day });
    else play(today.prompts, { kind: 'daily', day: today.day }, today.results);
  };
  const startPractice = (): void => play(practiceSet(bank, now(), deps.random), { kind: 'practice' }, []);

  // ---- results
  const showResults = (prompts: readonly Prompt[], results: readonly PromptResult[], mode: Mode): void => {
    stopTimer();
    onScreen('results', mode.kind === 'practice');
    if (mode.kind === 'daily') dayLabel.textContent = `Day ${mode.day}`;
    drawStrip(prompts.length, results, null, null, true);
    replay(strip, 'pmd-flow-strip-reveal');
    const today = dailySet(bank, now()).day;
    const streak = store.streak(today);
    const total = totalPoints(results);
    const max = maxPoints(prompts.length);
    sinkTo(total, max);
    const wrap = el('div', 'pmd-flow-results');
    const top = el('div', 'pmd-flow-summary');
    const score = el('div', 'pmd-flow-score');
    score.append(el('span', 'pmd-flow-score-num', String(total)), el('span', 'pmd-flow-score-of', `of ${max}`));
    const subText = mode.kind === 'daily' ? (streak > 1 ? `${streak}-day streak` : '') : 'Practice: not saved';
    if (subText) score.append(el('span', 'pmd-flow-score-sub', subText));
    top.append(score, el('p', 'pmd-flow-depth', RANKS[floor]!), strip);

    const actions = el('div', 'pmd-flow-actions');
    let focus: HTMLButtonElement;
    if (mode.kind === 'daily') {
      focus = button('Copy result', () => {
        void copy(shareText(mode.day, results, streak)).then((ok) => {
          showToast(ok ? 'Result copied. It has no answers in it, so it is safe to post.' : CLIPBOARD_BUSY_MESSAGE);
        });
      }, 'main');
      actions.append(focus, button('Practice round', startPractice));
    } else {
      // Back to the title (or today's results once today is played).
      // Read without settling: a prompt on screen in another window stays live.
      const todayDone = !!store.day(today)?.done;
      focus = button('Another practice round', startPractice, 'main');
      actions.append(focus, button(todayDone ? 'Today’s results' : 'Back to title', () => showTitle(false)));
    }
    top.append(actions);
    wrap.append(top);

    // One compact row per prompt; the prompt and every answer open on tap.
    const list = el('ol', 'pmd-flow-list');
    prompts.forEach((prompt, i) => {
      const r = results[i];
      const item = el('li', 'pmd-flow-item');
      const row = el('details', 'pmd-flow-row');
      const sum = el('summary', 'pmd-flow-row-sum');
      const answer = el('span', 'pmd-flow-row-answer');
      if (r?.answer) answer.textContent = r.answer;
      else if (r?.guess) answer.append(struck(r.guess));
      else answer.append(el('span', 'pmd-flow-muted', missLabel(r)));
      // The tier shows as a stripe of its colour; its name is for screen readers.
      const tierName = r?.rarity ? RARITY_INFO[r.rarity].name : 'Miss';
      const stripe = el('span', `pmd-flow-stripe pmd-flow-stripe-${r?.rarity ?? 'miss'}`);
      stripe.title = tierName;
      stripe.setAttribute('aria-hidden', 'true');
      sum.append(stripe, el('span', 'pmd-flow-sr', `${tierName}: `), answer, el('span', 'pmd-flow-row-pts', `+${r?.points ?? 0}`));
      // Capped in height with its own scroll, so reachable by keyboard.
      const more = el('div', 'pmd-flow-row-more');
      more.tabIndex = 0;
      more.setAttribute('role', 'group');
      more.setAttribute('aria-label', `All answers to prompt ${i + 1}`);
      more.append(el('p', 'pmd-flow-item-prompt', prompt.text));
      for (const group of answersByRarity(prompt)) {
        const g = el('p', 'pmd-flow-all-group');
        g.append(chip(group.rarity), ' ');
        group.answers.forEach((a, k) => {
          if (k) g.append(', ');
          g.append(r?.answer === a.text ? el('strong', 'pmd-flow-yours', a.text) : a.text);
        });
        more.append(g);
      }
      row.append(sum, more);
      item.append(row);
      list.append(item);
    });
    wrap.append(list);
    body.replaceChildren(wrap);
    setTimeout(() => focus.focus(), 0);
  };

  removeKeys = installModalKeys(dialog, overlayToken, (e) => {
    if (e.key === 'Escape') {
      close();
      return true;
    }
    return false;
  });
  document.body.appendChild(screen);
  layout();
  armDialogFocus(dialog, 'dialog', 'Flowillion');
  showTitle();
}

/** Test hook: forget a game left open by a failed test. */
export function _resetFlowillionForTests(): void {
  open = false;
}
