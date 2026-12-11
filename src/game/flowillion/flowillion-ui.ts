/**
 * The Flowillion game screen. One index card on a dark desk: the game
 * sits on the card, and the archive around it is quiet silhouette lit
 * only by the card (archive-scene.ts). A title screen, a short how-to on
 * first play, then seven timed prompts, then the results.
 *
 * Each answer gets one orchestrated reveal: a highlighter stroke across
 * the answer at the tier's strength, the tier name stamped under it, the
 * score counting up, and the archive dropping a little deeper. Under
 * reduced motion all of it is an instant change of state.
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
import { buildArchiveScene, buildLightPool, POOL_H, POOL_W, SCENE_H, SCENE_W } from './archive-scene.js';
import './flowillion.css';

export const TIME_LIMIT_MS = 25_000;

/** Blocks in the timer fuse; it burns down one block at a time. */
const TIMER_BLOCKS = 20;
/** Dust specks drifting in the light. */
const MOTES = 4;
/** Sparks in the Vault Find burst. */
const SPARKS = 6;

/** The reveal's beats, in ms from the moment an answer is scored. */
const BEAT_STAMP = 300;
const BEAT_DROP = 450;
const DROP_MS = 600;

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

/** A button: `main` is the one highlighter-yellow action on a screen,
 *  `link` a quiet text action; the default is a plain outlined one. */
function button(label: string, onClick: () => void, kind: 'main' | 'link' | 'plain' = 'plain'): HTMLButtonElement {
  const b = el('button', `pmd-flow-btn pmd-flow-btn-${kind}`, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** An answer with the highlighter on it: how much highlighter it gets
 *  says how rare it is. A miss is struck through in red pen. */
function highlight(text: string, rarity: Rarity | null): HTMLElement {
  return el('mark', `pmd-flow-hl ${rarity ? `pmd-flow-hl-${rarity}` : 'pmd-flow-hl-miss'}`, text);
}

/** The tier name in pixel type, with the points it scored. */
function tierTag(name: string, points: number | null): HTMLElement {
  const tag = el('span', 'pmd-flow-tier');
  tag.append(el('span', 'pmd-flow-tier-name', name));
  if (points !== null) tag.append(el('span', 'pmd-flow-tier-pts', `+${points}`));
  return tag;
}

/** What a missed prompt came to, in words. */
function missLabel(r: PromptResult | undefined): string {
  if (r?.guess) return 'Not on the list';
  return r?.timedOut ? 'Time ran out' : 'Passed';
}

/** One result as a line: the matched answer highlighted at its tier's
 *  strength, a wrong guess struck through, or a note for a blank. */
function resultLine(r: PromptResult | undefined): HTMLElement {
  const line = el('div', 'pmd-flow-answer-line');
  if (r?.answer && r.rarity) {
    line.append(highlight(r.answer, r.rarity), tierTag(RARITY_INFO[r.rarity].name, r.points));
  } else if (r?.guess) {
    line.append(highlight(r.guess, null), tierTag(missLabel(r), null));
  } else {
    line.append(tierTag(missLabel(r), null));
  }
  return line;
}

/** How deep a score reaches, named for the floor of the archive. */
function depthName(depth: number): string {
  if (depth >= 0.75) return 'Reached the vault';
  if (depth >= 0.5) return 'Reached the files';
  if (depth >= 0.25) return 'Reached the stacks';
  return 'Stayed in the reading room';
}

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

  // ---- the archive, and the pool of light the card throws on it
  const scene = el('div', 'pmd-flow-scene');
  scene.setAttribute('aria-hidden', 'true');
  const camera = el('div', 'pmd-flow-camera');
  camera.append(buildArchiveScene());
  const light = el('div', 'pmd-flow-light');
  light.append(buildLightPool());
  for (let i = 0; i < MOTES; i++) {
    const mote = el('span', 'pmd-flow-mote');
    mote.style.setProperty('--i', String(i));
    light.append(mote);
  }
  scene.append(camera, light);

  // ---- the game: a header on the dark, the pips, and the card
  const dialog = el('div', 'pmd-flow-dialog');
  const column = el('div', 'pmd-flow-column');
  const head = el('div', 'pmd-flow-head');
  const dayLabel = el('span', 'pmd-flow-day');
  const scoreLabel = el('span', 'pmd-flow-hud-score');
  const hud = el('div', 'pmd-flow-hud');
  hud.append(dayLabel, scoreLabel);
  head.append(el('div', 'pmd-flow-title', 'Flowillion'), hud);
  const strip = el('ol', 'pmd-flow-strip');
  strip.setAttribute('aria-label', 'Your seven answers');
  const card = el('div', 'pmd-flow-stock');
  const closeX = el('button', 'pmd-flow-x', 'Close');
  closeX.type = 'button';
  closeX.title = 'Close (Esc)';
  closeX.setAttribute('aria-keyshortcuts', 'Escape');
  const body = el('div', 'pmd-flow-body');
  card.append(body, closeX);
  column.append(head, strip, card);
  dialog.append(column);
  screen.append(scene, dialog);

  // ---- pending beats of a reveal, cleared whenever the screen changes
  let beats: ReturnType<typeof setTimeout>[] = [];
  const later = (ms: number, fn: () => void): void => {
    beats.push(setTimeout(fn, ms));
  };
  const clearBeats = (): void => {
    beats.forEach(clearTimeout);
    beats = [];
  };
  /** Restart a one-shot CSS animation class on a node. */
  const replay = (node: Element, cls: string): void => {
    node.classList.remove(cls);
    void (node as HTMLElement).offsetWidth;
    node.classList.add(cls);
  };

  // ---- the camera: one transform, moved only when the score changes
  let depth = 0;
  let scale = 2;
  let shownScore = 0;
  const place = (): void => {
    const vh = screen.clientHeight || window.innerHeight || 0;
    const travel = Math.max(0, SCENE_H - Math.ceil(vh / scale));
    // Whole scene pixels, so the art never lands between device pixels.
    const y = Math.round(depth * travel) * scale;
    camera.style.transform = `translate3d(0, ${-y}px, 0)`;
  };
  const layout = (): void => {
    const vw = screen.clientWidth || window.innerWidth || SCENE_W * 2;
    const vh = screen.clientHeight || window.innerHeight || 0;
    // Whole-number pixels, wide enough to cover the window and big
    // enough that about one floor of the archive fills its height.
    scale = Math.max(2, Math.ceil(vw / SCENE_W), Math.floor(vh / 190));
    camera.style.width = `${SCENE_W * scale}px`;
    camera.style.height = `${SCENE_H * scale}px`;
    camera.style.left = `${Math.floor((vw - SCENE_W * scale) / 2)}px`;
    light.style.width = `${POOL_W * scale}px`;
    light.style.height = `${POOL_H * scale}px`;
    scene.style.setProperty('--px', `${scale}px`);
    camera.classList.add('pmd-flow-camera-still');
    place();
    // Let the next score change ease again (resizes jump).
    void camera.offsetWidth;
    camera.classList.remove('pmd-flow-camera-still');
  };
  const setScore = (points: number): void => {
    shownScore = points;
    scoreLabel.textContent = String(points);
  };
  /**
   * Sink to the depth this score reaches, out of the most possible.
   * With `reveal`, the score counts up in steps from the stamp beat and
   * the archive drops after it, then the card lands with a thud.
   */
  const sinkTo = (points: number, of: number, reveal = false): void => {
    depth = of > 0 ? Math.min(1, Math.max(0, points / of)) : 0;
    const from = shownScore;
    if (!reveal || reducedMotion() || points === from) {
      setScore(points);
      place();
      return;
    }
    const steps = 6;
    for (let k = 1; k <= steps; k++) {
      later(BEAT_STAMP + k * 50, () => {
        scoreLabel.textContent = String(Math.round(from + ((points - from) * k) / steps));
        if (k === steps) setScore(points);
      });
    }
    later(BEAT_STAMP, () => replay(scoreLabel, 'pmd-flow-bump'));
    later(BEAT_DROP, place);
    later(BEAT_DROP + DROP_MS, () => replay(card, 'pmd-flow-thud'));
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

  /** Which screen is up: the title and the how-to hide the header and the pips. */
  const onScreen = (name: 'title' | 'howto' | 'play' | 'results', practice = false): void => {
    clearBeats();
    for (const n of ['title', 'howto', 'play', 'results']) dialog.classList.toggle(`pmd-flow-on-${n}`, n === name);
    dialog.classList.toggle('pmd-flow-practice', practice);
    card.classList.remove('pmd-flow-thud', 'pmd-flow-flip', 'pmd-flow-shake');
    light.classList.remove('pmd-flow-flare');
    dialog.scrollTop = 0;
  };

  /** The seven pips: answered ones fill with their tier's highlighter. */
  const drawStrip = (count: number, results: readonly PromptResult[], current: number | null, fresh: number | null = null): void => {
    strip.classList.remove('pmd-flow-strip-reveal');
    strip.replaceChildren();
    for (let i = 0; i < count; i++) {
      const r = results[i];
      const cell = el('li', 'pmd-flow-cell', String(i + 1));
      cell.style.setProperty('--i', String(i));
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
      el('p', 'pmd-flow-tagline', 'Seven prompts. The rarer your answer, the deeper you dig.'),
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
    const links = el('div', 'pmd-flow-links');
    links.append(
      button('Practice', () => startPractice(), 'link'),
      button('How to play', () => showHowTo(() => showTitle(false), 'Back'), 'link'),
    );
    const menu = el('div', 'pmd-flow-menu');
    menu.append(playBtn, links);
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
      el('p', 'pmd-flow-lede', 'Seven debate prompts a day, the same seven for everyone. Type one answer to each.'),
      el('p', 'pmd-flow-text', `Any right answer scores. The rarer it is, the more highlighter it gets and the deeper into the archive you dig. You have ${Math.round(limit / 1000)} seconds a prompt; small typos are fine.`),
    );
    const legend = el('ul', 'pmd-flow-legend');
    for (const r of [...RARITIES].reverse()) {
      const row = el('li', 'pmd-flow-legend-row');
      row.append(highlight(RARITY_INFO[r].name, r), el('span', 'pmd-flow-legend-pts', `${RARITY_INFO[r].points}`), el('span', 'pmd-flow-legend-blurb', RARITY_INFO[r].blurb));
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
      const timer = el('div', 'pmd-flow-timer');
      timer.setAttribute('aria-hidden', 'true');
      const blocks = Array.from({ length: TIMER_BLOCKS }, () => el('span', 'pmd-flow-tblock'));
      timer.append(...blocks);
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
      const secs = el('span', 'pmd-flow-secs');
      secs.setAttribute('role', 'timer');
      const submit = el('button', 'pmd-flow-btn pmd-flow-btn-main', 'Answer');
      submit.type = 'submit';
      const actions = el('div', 'pmd-flow-actions');
      actions.append(secs, button('Pass', () => finish(true, false), 'link'), submit);
      form.append(input, actions);
      sheet.append(timer, meta, question, form);
      body.replaceChildren(sheet);
      if (flip && !reducedMotion()) replay(card, 'pmd-flow-flip');

      let done = false;
      const deadline = Date.now() + limit;
      const still = reducedMotion();
      const tick = (): void => {
        const left = Math.max(0, deadline - Date.now());
        const s = Math.ceil(left / 1000);
        // The fuse burns a whole block at a time.
        const lit = Math.ceil((left / limit) * TIMER_BLOCKS);
        blocks.forEach((b, i) => b.classList.toggle('pmd-flow-tblock-off', i >= lit));
        // The number shows only in the last few seconds (or always when
        // motion is reduced, since the fuse then is the only cue).
        secs.textContent = still || s <= 5 ? `${s}s` : '';
        sheet.classList.toggle('pmd-flow-low', s <= 5);
        if (left <= 0) finish(false, true);
      };
      const interval = setInterval(tick, 250);
      stopTimer = () => clearInterval(interval);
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

    /** The reveal: the same card, now showing what the answer came to. */
    const feedback = (index: number, r: PromptResult): void => {
      clearBeats();
      // The flip that brought this prompt in would otherwise outrank the
      // shake and the thud (same specificity, later in the CSS).
      card.classList.remove('pmd-flow-flip', 'pmd-flow-shake', 'pmd-flow-thud');
      drawStrip(prompts.length, results, null, index);
      const prompt = prompts[index]!;
      const sheet = el('div', `pmd-flow-verdict${r.rarity ? ` pmd-flow-got-${r.rarity}` : ' pmd-flow-got-miss'}`);
      sheet.setAttribute('role', 'status');
      const meta = el('div', 'pmd-flow-meta');
      meta.append(el('span', 'pmd-flow-event', EVENT_LABELS[prompt.event]));
      sheet.append(meta, el('p', 'pmd-flow-asked', prompt.text));
      const reveal = el('div', 'pmd-flow-reveal');
      if (r.answer && r.rarity) {
        const mark = highlight(r.answer, r.rarity);
        if (r.rarity === 'vault') {
          const burst = el('span', 'pmd-flow-burst');
          burst.setAttribute('aria-hidden', 'true');
          for (let i = 0; i < SPARKS; i++) {
            const spark = el('span', 'pmd-flow-spark');
            spark.style.setProperty('--k', String(i));
            burst.append(spark);
          }
          mark.append(burst);
        }
        reveal.append(mark, tierTag(RARITY_INFO[r.rarity].name, r.points));
      } else {
        if (r.guess) reveal.append(highlight(r.guess, null));
        reveal.append(tierTag(missLabel(r), null));
      }
      sheet.append(reveal);
      if (r.answer && r.guess.trim().toLowerCase() !== r.answer.trim().toLowerCase()) {
        sheet.append(el('p', 'pmd-flow-typed', `You typed “${r.guess}”`));
      }
      const last = results.length >= prompts.length;
      const next = button(last ? 'See results' : 'Next prompt', () => ask(results.length, true), 'main');
      const actions = el('div', 'pmd-flow-actions');
      actions.append(next);
      sheet.append(actions);
      body.replaceChildren(sheet);

      sinkTo(totalPoints(results), max, true);
      if (!reducedMotion()) {
        if (!r.rarity) replay(card, 'pmd-flow-shake');
        if (r.rarity === 'vault') {
          later(BEAT_STAMP, () => light.classList.add('pmd-flow-flare'));
          later(BEAT_STAMP + 140, () => light.classList.remove('pmd-flow-flare'));
        }
      }
      setTimeout(() => next.focus(), 0);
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
    drawStrip(prompts.length, results, null);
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
    top.append(score, el('p', 'pmd-flow-depth', depthName(depth)));
    const subText = mode.kind === 'daily' ? (streak > 1 ? `${streak}-day streak` : streak === 1 ? 'Streak started' : '') : 'Practice: not saved';
    if (subText) top.append(el('p', 'pmd-flow-score-sub', subText));

    const actions = el('div', 'pmd-flow-actions');
    let focus: HTMLButtonElement;
    if (mode.kind === 'daily') {
      focus = button('Copy result', () => {
        void copy(shareText(mode.day, results, streak)).then((ok) => {
          showToast(ok ? 'Result copied. It has no answers in it, so it is safe to post.' : CLIPBOARD_BUSY_MESSAGE);
        });
      }, 'main');
      actions.append(focus, button('Practice round', startPractice, 'link'));
    } else {
      // Back to the title (or today's results once today is played).
      // Read without settling: a prompt on screen in another window stays live.
      const todayDone = !!store.day(today)?.done;
      focus = button('Another practice round', startPractice, 'main');
      actions.append(focus, button(todayDone ? 'Today’s results' : 'Back to title', () => showTitle(false), 'link'));
    }
    top.append(actions);
    wrap.append(top);

    const list = el('ol', 'pmd-flow-list');
    prompts.forEach((prompt, i) => {
      const r = results[i];
      const item = el('li', 'pmd-flow-item');
      item.append(el('p', 'pmd-flow-item-prompt', prompt.text));
      item.append(resultLine(r));
      const all = el('details', 'pmd-flow-all');
      all.append(el('summary', 'pmd-flow-all-summary', 'All answers'));
      for (const group of answersByRarity(prompt)) {
        const g = el('p', 'pmd-flow-all-group');
        g.append(el('span', 'pmd-flow-all-tier', RARITY_INFO[group.rarity].name));
        group.answers.forEach((a, k) => {
          if (k) g.append(', ');
          g.append(r?.answer === a.text ? highlight(a.text, group.rarity) : a.text);
        });
        all.append(g);
      }
      item.append(all);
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
