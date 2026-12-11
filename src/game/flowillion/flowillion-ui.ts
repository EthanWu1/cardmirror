/**
 * The Flowillion game screen: a pixel-art game that fills the window. A
 * title screen, a short how-to on first play, then seven timed prompts,
 * then the results. Behind the panels is a tall pixel cut through an
 * evidence archive (archive-scene.ts); the camera sinks through it as
 * the score rises, from the reading room down to the vault.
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
import { buildArchiveScene, SCENE_H, SCENE_W } from './archive-scene.js';
import { LOGO, pixelSvg, rarityIcon } from './pixel-art.js';
import './flowillion.css';

export const TIME_LIMIT_MS = 25_000;

/** Blocks in the timer bar; it drops one block at a time. */
const TIMER_BLOCKS = 20;
/** Dust motes drifting over the scene. */
const MOTES = 7;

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

function button(label: string, onClick: () => void, primary = false): HTMLButtonElement {
  const b = el('button', primary ? 'pmd-flow-btn pmd-flow-btn-primary' : 'pmd-flow-btn', label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** An answer drawn as a block in its rarity's colour. */
function highlight(text: string, rarity: Rarity | null): HTMLElement {
  return el('mark', `pmd-flow-hl ${rarity ? `pmd-flow-hl-${rarity}` : 'pmd-flow-hl-miss'}`, text);
}

function tierTag(name: string, points: number): HTMLElement {
  const tag = el('span', 'pmd-flow-tier');
  tag.append(el('span', 'pmd-flow-tier-name', name), el('span', 'pmd-flow-tier-pts', `+${points}`));
  return tag;
}

/** One result as a line: the matched answer with its tier icon, a wrong
 *  guess struck through, or a quiet note for a pass or a timeout. */
function resultLine(r: PromptResult | undefined): HTMLElement {
  const line = el('div', 'pmd-flow-answer-line');
  if (r?.answer && r.rarity) {
    line.append(rarityIcon(r.rarity), highlight(r.answer, r.rarity), tierTag(RARITY_INFO[r.rarity].name, r.points));
  } else if (r?.guess) {
    line.append(highlight(r.guess, null), tierTag('Not on the list', 0));
  } else {
    line.append(el('span', 'pmd-flow-empty', r?.timedOut ? 'Time ran out' : 'No answer'), tierTag('Missed', 0));
  }
  return line;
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

  // ---- the archive behind the panels
  const scene = el('div', 'pmd-flow-scene');
  scene.setAttribute('aria-hidden', 'true');
  const camera = el('div', 'pmd-flow-camera');
  camera.append(buildArchiveScene());
  const dust = el('div', 'pmd-flow-dust');
  for (let i = 0; i < MOTES; i++) {
    const mote = el('span', 'pmd-flow-mote');
    mote.style.setProperty('--i', String(i));
    dust.append(mote);
  }
  scene.append(camera, dust);

  // ---- the panels
  const dialog = el('div', 'pmd-flow-dialog');
  const head = el('div', 'pmd-flow-head pmd-flow-panel');
  const brand = el('div', 'pmd-flow-brand');
  brand.append(pixelSvg(LOGO, 'pmd-flow-logo'), el('div', 'pmd-flow-title', 'Flowillion'));
  const dayLabel = el('div', 'pmd-flow-day');
  const scoreLabel = el('div', 'pmd-flow-hud-score');
  const hud = el('div', 'pmd-flow-hud');
  hud.append(dayLabel, scoreLabel);
  head.append(brand, hud);
  const strip = el('ol', 'pmd-flow-strip');
  strip.setAttribute('aria-label', 'Your seven answers');
  const body = el('div', 'pmd-flow-body pmd-flow-panel');
  const foot = el('div', 'pmd-flow-foot');
  dialog.append(head, strip, body, foot);
  screen.append(scene, dialog);

  // ---- the camera: one transform, moved only when the score changes
  let depth = 0;
  let scale = 2;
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
    scene.style.setProperty('--px', `${scale}px`);
    camera.classList.add('pmd-flow-camera-still');
    place();
    // Let the next score change ease again (resizes jump).
    void camera.offsetWidth;
    camera.classList.remove('pmd-flow-camera-still');
  };
  /** Sink to the depth this score reaches, out of the most possible. */
  const sinkTo = (points: number, of: number): void => {
    depth = of > 0 ? Math.min(1, Math.max(0, points / of)) : 0;
    scoreLabel.textContent = `${points} pts`;
    place();
  };
  window.addEventListener('resize', layout);

  let stopTimer = (): void => {};
  /** Set while a prompt of today's game is on screen: closing then
   *  counts it as passed, so reopening cannot buy a fresh timer. */
  let abandon = (): void => {};
  let removeKeys = (): void => {};
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  const close = (): void => {
    if (!open) return;
    abandon();
    open = false;
    stopTimer();
    removeKeys();
    clearTimeout(flashTimer);
    window.removeEventListener('resize', layout);
    popOverlay(overlayToken);
    screen.remove();
    restoreFocus();
  };
  const closeBtn = (): HTMLButtonElement => button('Close', close);

  /** Which screen is up: the title hides the header and the strip. */
  const onScreen = (name: 'title' | 'howto' | 'play' | 'results', practice = false): void => {
    for (const n of ['title', 'howto', 'play', 'results']) dialog.classList.toggle(`pmd-flow-on-${n}`, n === name);
    dialog.classList.toggle('pmd-flow-practice', practice);
  };

  /** The strip of seven blocks: answered ones show their tier. */
  const drawStrip = (count: number, results: readonly PromptResult[], current: number | null, fresh: number | null = null): void => {
    strip.classList.remove('pmd-flow-strip-reveal');
    strip.replaceChildren();
    for (let i = 0; i < count; i++) {
      const r = results[i];
      const cell = el('li', 'pmd-flow-cell');
      cell.style.setProperty('--i', String(i));
      const fill = el('span', 'pmd-flow-cell-fill');
      if (r?.rarity) fill.append(rarityIcon(r.rarity));
      cell.append(fill, el('span', 'pmd-flow-cell-num', String(i + 1)));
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
    const mark = el('div', 'pmd-flow-wordmark');
    mark.append(pixelSvg(LOGO, 'pmd-flow-logo pmd-flow-logo-big'), el('h1', 'pmd-flow-wordmark-text', 'Flowillion'));
    const left = today.prompts.length - today.results.length;
    const status = today.results.length
      ? `Day ${today.day}: ${left} of ${today.prompts.length} prompts left`
      : `Day ${today.day}: seven new prompts`;
    wrap.append(
      mark,
      el('p', 'pmd-flow-tagline', 'Daily debate trivia. The rarer your answer, the deeper into the archive you dig.'),
      el('p', 'pmd-flow-status', status),
    );
    const menu = el('div', 'pmd-flow-menu');
    const playBtn = button('Play today', () => {
      if (store.seenHowTo) startDaily();
      else showHowTo(startDaily, 'Start');
    }, true);
    menu.append(
      playBtn,
      button('Practice', () => startPractice()),
      button('How to play', () => showHowTo(() => showTitle(false), 'Back')),
    );
    wrap.append(menu);
    body.replaceChildren(wrap);
    foot.replaceChildren(closeBtn());
    setTimeout(() => playBtn.focus(), 0);
  };

  // ---- how to play
  const showHowTo = (then: () => void, label: string): void => {
    stopTimer();
    onScreen('howto');
    dayLabel.textContent = 'How to play';
    const intro = el('div', 'pmd-flow-howto');
    intro.append(
      el('h2', 'pmd-flow-heading', 'How to play'),
      el('p', 'pmd-flow-lede', 'Seven debate prompts a day, the same seven for everyone. Type one answer to each.'),
      el('p', 'pmd-flow-text', `Any correct answer scores, but the rarer it is, the more it is worth, and the deeper you sink into the archive. You have ${Math.round(limit / 1000)} seconds a prompt; small typos are fine.`),
    );
    const legend = el('ul', 'pmd-flow-legend');
    for (const r of [...RARITIES].reverse()) {
      const row = el('li', 'pmd-flow-legend-row');
      row.append(rarityIcon(r), highlight(RARITY_INFO[r].name, r), el('span', 'pmd-flow-legend-pts', `${RARITY_INFO[r].points}`), el('span', 'pmd-flow-legend-blurb', RARITY_INFO[r].blurb));
      legend.append(row);
    }
    intro.append(legend, el('p', 'pmd-flow-text pmd-flow-muted', 'One game a day; closing it mid-prompt counts that prompt as a pass. Practice rounds replay earlier prompts and do not count toward your streak.'));
    body.replaceChildren(intro);
    const go = button(label, () => {
      store.markHowToSeen();
      then();
    }, true);
    foot.replaceChildren(closeBtn(), go);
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

    const ask = (index: number): void => {
      if (index >= prompts.length) {
        showResults(prompts, results, mode);
        return;
      }
      onScreen('play', mode.kind === 'practice');
      const prompt = prompts[index]!;
      drawStrip(prompts.length, results, index);
      const card = el('div', 'pmd-flow-card');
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
      const submit = el('button', 'pmd-flow-btn pmd-flow-btn-primary', 'Submit');
      submit.type = 'submit';
      const timer = el('div', 'pmd-flow-timer');
      timer.setAttribute('aria-hidden', 'true');
      const blocks = Array.from({ length: TIMER_BLOCKS }, () => el('span', 'pmd-flow-tblock'));
      timer.append(...blocks);
      const secs = el('div', 'pmd-flow-secs');
      secs.setAttribute('role', 'timer');
      const row = el('div', 'pmd-flow-row');
      row.append(input, submit);
      const clock = el('div', 'pmd-flow-clock');
      clock.append(timer, secs);
      form.append(row, clock);
      card.append(meta, question, form);
      body.replaceChildren(card);
      const pass = button('Pass', () => finish(true, false));
      foot.replaceChildren(closeBtn(), pass);

      let done = false;
      const deadline = Date.now() + limit;
      const still = reducedMotion();
      const tick = (): void => {
        const left = Math.max(0, deadline - Date.now());
        const s = Math.ceil(left / 1000);
        // The bar drops a whole block at a time.
        const lit = Math.ceil((left / limit) * TIMER_BLOCKS);
        blocks.forEach((b, i) => b.classList.toggle('pmd-flow-tblock-off', i >= lit));
        // The number shows only in the last few seconds (or always when
        // motion is reduced).
        secs.textContent = still || s <= 5 ? `${s}s` : '';
        clock.classList.toggle('pmd-flow-low', s <= 5);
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

    const feedback = (index: number, r: PromptResult): void => {
      drawStrip(prompts.length, results, null, index);
      sinkTo(totalPoints(results), max);
      const prompt = prompts[index]!;
      const card = el('div', `pmd-flow-card pmd-flow-verdict${r.rarity ? ` pmd-flow-got-${r.rarity}` : ' pmd-flow-got-miss'}`);
      card.setAttribute('role', 'status');
      card.append(el('div', 'pmd-flow-meta-plain', prompt.text));
      card.append(resultLine(r));
      if (r.answer && normalizeShown(r.guess) !== normalizeShown(r.answer)) {
        card.append(el('div', 'pmd-flow-muted pmd-flow-small', `You typed “${r.guess}”`));
      }
      body.replaceChildren(card);
      // The rarest two tiers flash the panel in their colour.
      if (r.rarity === 'deep' || r.rarity === 'vault') {
        body.classList.remove('pmd-flow-flash-deep', 'pmd-flow-flash-vault');
        void body.offsetWidth;
        body.classList.add(`pmd-flow-flash-${r.rarity}`);
        clearTimeout(flashTimer);
        flashTimer = setTimeout(() => body.classList.remove('pmd-flow-flash-deep', 'pmd-flow-flash-vault'), 900);
      }
      const last = results.length >= prompts.length;
      const next = button(last ? 'See results' : 'Next prompt', () => ask(results.length), true);
      foot.replaceChildren(closeBtn(), next);
      setTimeout(() => next.focus(), 0);
    };

    ask(results.length);
  };

  const normalizeShown = (s: string): string => s.trim().toLowerCase();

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
    strip.classList.remove('pmd-flow-strip-reveal');
    void strip.offsetWidth;
    strip.classList.add('pmd-flow-strip-reveal');
    const today = dailySet(bank, now()).day;
    const streak = store.streak(today);
    const total = totalPoints(results);
    const max = maxPoints(prompts.length);
    sinkTo(total, max);
    const wrap = el('div', 'pmd-flow-results');
    const score = el('div', 'pmd-flow-score');
    score.append(el('span', 'pmd-flow-score-num', String(total)), el('span', 'pmd-flow-score-of', ` of ${max}`));
    const sub = el('div', 'pmd-flow-score-sub', mode.kind === 'daily' ? (streak > 1 ? `${streak}-day streak` : streak === 1 ? 'Streak started' : '') : 'Practice: not saved');
    wrap.append(score, sub);

    const list = el('ol', 'pmd-flow-list');
    prompts.forEach((prompt, i) => {
      const r = results[i];
      const item = el('li', 'pmd-flow-item');
      item.append(el('div', 'pmd-flow-item-prompt', prompt.text));
      item.append(resultLine(r));
      const all = el('details', 'pmd-flow-all');
      all.append(el('summary', 'pmd-flow-all-summary', `All ${prompt.answers.length} answers`));
      for (const group of answersByRarity(prompt)) {
        const g = el('div', 'pmd-flow-all-group');
        g.append(el('div', 'pmd-flow-all-tier', RARITY_INFO[group.rarity].name));
        const words = el('div', 'pmd-flow-all-words');
        for (const a of group.answers) {
          const w = highlight(a.text, group.rarity);
          if (r?.answer === a.text) w.classList.add('pmd-flow-hl-yours');
          words.append(w);
        }
        g.append(words);
        all.append(g);
      }
      item.append(all);
      list.append(item);
    });
    wrap.append(list);
    body.replaceChildren(wrap);

    const buttons: HTMLButtonElement[] = [closeBtn()];
    let focus: HTMLButtonElement;
    if (mode.kind === 'daily') {
      buttons.push(button('Practice round', startPractice));
      focus = button('Copy result', () => {
        void copy(shareText(mode.day, results, streak)).then((ok) => {
          showToast(ok ? 'Result copied. It has no answers in it, so it is safe to post.' : CLIPBOARD_BUSY_MESSAGE);
        });
      }, true);
    } else {
      // Back to the title (or today's results once today is played).
      // Read without settling: a prompt on screen in another window stays live.
      const todayDone = !!store.day(today)?.done;
      buttons.push(button(todayDone ? 'Today’s results' : 'Back to title', () => showTitle(false)));
      focus = button('Another practice round', startPractice, true);
    }
    buttons.push(focus);
    foot.replaceChildren(...buttons);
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
