/**
 * The Flowillion dialog: a short how-to on first open, then seven timed
 * prompts, then the results. Each answer is drawn as a highlighted word
 * on a card, in the highlighter colour of its rarity, and the seven
 * prompts run across the top as a strip of flow columns that fill in as
 * you go.
 *
 * Today's game is saved after every answer (store.ts), so it can be
 * played once. Practice rounds draw from days already aired and are
 * never saved.
 */

import { pushOverlay, popOverlay } from '../../editor/overlay-stack.js';
import { isBackdropClick } from '../../editor/backdrop-click.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from '../../editor/text-prompt.js';
import { writeClipboardText, CLIPBOARD_BUSY_MESSAGE } from '../../editor/clipboard-write.js';
import { showToast } from '../../editor/toast.js';
import { BANK } from './bank.js';
import { dailySet, practiceSet } from './daily.js';
import { answersByRarity, bankRarity, maxPoints, scoreAnswer, shareText, totalPoints, type RarityProvider } from './scoring.js';
import { FlowStore } from './store.js';
import { EVENT_LABELS, RARITIES, RARITY_INFO, type Prompt, type PromptResult, type Rarity } from './types.js';
import './flowillion.css';

export const TIME_LIMIT_MS = 25_000;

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

let open = false;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(cls: string, label: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** An answer drawn as highlighted card text in its rarity's colour. */
function highlight(text: string, rarity: Rarity | null): HTMLElement {
  return el('mark', `pmd-flow-hl ${rarity ? `pmd-flow-hl-${rarity}` : 'pmd-flow-hl-miss'}`, text);
}

function tierTag(name: string, points: number): HTMLElement {
  const tag = el('span', 'pmd-flow-tier');
  tag.append(el('span', 'pmd-flow-tier-name', name), el('span', 'pmd-flow-tier-pts', `+${points}`));
  return tag;
}

/** One result as a line: the matched answer highlighted, a wrong guess
 *  struck through, or a quiet note for a pass or a timeout. */
function resultLine(r: PromptResult | undefined): HTMLElement {
  const line = el('div', 'pmd-flow-answer-line');
  if (r?.answer && r.rarity) {
    line.append(highlight(r.answer, r.rarity), tierTag(RARITY_INFO[r.rarity].name, r.points));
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
  const overlay = el('div', 'pmd-route-overlay');
  const dialog = el('div', 'pmd-route-dialog pmd-flow-dialog');
  const head = el('div', 'pmd-flow-head');
  const title = el('div', 'pmd-route-header pmd-flow-title', 'Flowillion');
  const dayLabel = el('div', 'pmd-flow-day');
  head.append(title, dayLabel);
  const strip = el('ol', 'pmd-flow-strip');
  strip.setAttribute('aria-label', 'Your seven answers');
  const body = el('div', 'pmd-flow-body');
  const foot = el('div', 'pmd-text-prompt-buttons pmd-flow-foot');
  dialog.append(head, strip, body, foot);
  overlay.append(dialog);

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
    popOverlay(overlayToken);
    overlay.remove();
    restoreFocus();
  };
  const closeBtn = (): HTMLButtonElement => button('pmd-route-cancel', 'Close', close);

  /** The strip of seven flow columns: filled ones show their rarity. */
  const drawStrip = (count: number, results: readonly PromptResult[], current: number | null): void => {
    strip.replaceChildren();
    for (let i = 0; i < count; i++) {
      const r = results[i];
      const cell = el('li', 'pmd-flow-cell');
      cell.textContent = String(i + 1);
      if (r) {
        cell.classList.add(r.rarity ? `pmd-flow-cell-${r.rarity}` : 'pmd-flow-cell-miss');
        cell.title = r.rarity ? RARITY_INFO[r.rarity].name : 'Miss';
      }
      if (i === current) {
        cell.classList.add('pmd-flow-cell-now');
        cell.setAttribute('aria-current', 'step');
      }
      strip.append(cell);
    }
  };

  // ---- how to play
  const showHowTo = (then: () => void): void => {
    stopTimer();
    dayLabel.textContent = 'How to play';
    strip.hidden = true;
    const intro = el('div', 'pmd-flow-howto');
    intro.append(
      el('p', 'pmd-flow-lede', 'Seven debate prompts a day, the same seven for everyone. Type one answer to each.'),
      el('p', 'pmd-flow-text', `Any correct answer scores, but the rarer it is, the more it is worth. You have ${Math.round(limit / 1000)} seconds a prompt; small typos are fine.`),
    );
    const legend = el('ul', 'pmd-flow-legend');
    for (const r of [...RARITIES].reverse()) {
      const row = el('li', 'pmd-flow-legend-row');
      row.append(highlight(RARITY_INFO[r].name, r), el('span', 'pmd-flow-legend-pts', `${RARITY_INFO[r].points}`), el('span', 'pmd-flow-legend-blurb', RARITY_INFO[r].blurb));
      legend.append(row);
    }
    intro.append(legend, el('p', 'pmd-flow-text pmd-flow-muted', 'One game a day; closing it mid-prompt counts that prompt as a pass. Practice rounds replay earlier prompts and do not count toward your streak.'));
    body.replaceChildren(intro);
    const start = button('pmd-text-prompt-ok', 'Start', () => {
      store.markHowToSeen();
      strip.hidden = false;
      then();
    });
    foot.replaceChildren(closeBtn(), start);
    setTimeout(() => start.focus(), 0);
  };

  // ---- one game (today's or practice)
  const play = (prompts: readonly Prompt[], mode: { kind: 'daily'; day: number } | { kind: 'practice' }, prior: readonly PromptResult[]): void => {
    const results: PromptResult[] = [...prior];
    dayLabel.textContent = mode.kind === 'daily' ? `Day ${mode.day}` : 'Practice round';
    dialog.classList.toggle('pmd-flow-practice', mode.kind === 'practice');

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
      const prompt = prompts[index]!;
      drawStrip(prompts.length, results, index);
      const card = el('div', 'pmd-flow-card');
      const meta = el('div', 'pmd-flow-meta');
      meta.append(el('span', 'pmd-flow-event', EVENT_LABELS[prompt.event]), el('span', 'pmd-flow-count', `Prompt ${index + 1} of ${prompts.length}`));
      const question = el('h2', 'pmd-flow-prompt', prompt.text);
      question.id = 'pmd-flow-prompt-text';
      const form = el('form', 'pmd-flow-form');
      const input = el('input', 'pmd-text-prompt-input pmd-flow-input');
      input.type = 'text';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.setAttribute('aria-labelledby', 'pmd-flow-prompt-text');
      input.placeholder = 'Your answer';
      const submit = el('button', 'pmd-text-prompt-ok', 'Submit');
      submit.type = 'submit';
      const timer = el('div', 'pmd-flow-timer');
      timer.setAttribute('aria-hidden', 'true');
      const fill = el('div', 'pmd-flow-timer-fill');
      timer.append(fill);
      const secs = el('div', 'pmd-flow-secs');
      secs.setAttribute('role', 'timer');
      const row = el('div', 'pmd-flow-row');
      row.append(input, submit);
      form.append(row, timer);
      card.append(meta, question, form, secs);
      body.replaceChildren(card);
      const pass = button('pmd-route-cancel', 'Pass', () => finish(true, false));
      foot.replaceChildren(closeBtn(), pass);

      let done = false;
      const deadline = Date.now() + limit;
      const still = reducedMotion();
      dialog.classList.toggle('pmd-flow-still', still);
      const tick = (): void => {
        const left = Math.max(0, deadline - Date.now());
        const s = Math.ceil(left / 1000);
        // Shown only in the last few seconds (or always, as a number,
        // when motion is reduced and the bar does not move).
        secs.textContent = still || s <= 5 ? `${s}s` : '';
        secs.classList.toggle('pmd-flow-secs-low', s <= 5);
        if (still) fill.style.transform = `scaleX(${left / limit})`;
        if (left <= 0) finish(false, true);
      };
      if (!still) {
        // One linear transition drains the bar over the whole limit.
        fill.style.transform = 'scaleX(1)';
        fill.style.transitionDuration = `${limit}ms`;
        // Two frames, so the full bar is painted before it starts to drain.
        const drain = (): void => void (fill.style.transform = 'scaleX(0)');
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => requestAnimationFrame(drain));
        else setTimeout(drain, 0);
      }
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
      drawStrip(prompts.length, results, null);
      const prompt = prompts[index]!;
      const card = el('div', 'pmd-flow-card pmd-flow-verdict');
      card.setAttribute('role', 'status');
      card.append(el('div', 'pmd-flow-meta-plain', prompt.text));
      card.append(resultLine(r));
      if (r.answer && normalizeShown(r.guess) !== normalizeShown(r.answer)) {
        card.append(el('div', 'pmd-flow-muted pmd-flow-small', `You typed “${r.guess}”`));
      }
      body.replaceChildren(card);
      const last = results.length >= prompts.length;
      const next = button('pmd-text-prompt-ok', last ? 'See results' : 'Next prompt', () => ask(results.length));
      foot.replaceChildren(closeBtn(), next);
      setTimeout(() => next.focus(), 0);
    };

    ask(results.length);
  };

  const normalizeShown = (s: string): string => s.trim().toLowerCase();

  // ---- results
  const showResults = (prompts: readonly Prompt[], results: readonly PromptResult[], mode: { kind: 'daily'; day: number } | { kind: 'practice' }): void => {
    stopTimer();
    drawStrip(prompts.length, results, null);
    const today = dailySet(bank, now()).day;
    const streak = store.streak(today);
    const total = totalPoints(results);
    const wrap = el('div', 'pmd-flow-results');
    const score = el('div', 'pmd-flow-score');
    score.append(el('span', 'pmd-flow-score-num', String(total)), el('span', 'pmd-flow-score-of', ` of ${maxPoints(prompts.length)}`));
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
    const practiceBtn = button('pmd-route-cancel', 'Practice round', () => {
      play(practiceSet(bank, now(), deps.random), { kind: 'practice' }, []);
    });
    buttons.push(practiceBtn);
    if (mode.kind === 'daily') {
      const share = button('pmd-text-prompt-ok', 'Copy result', () => {
        void copy(shareText(mode.day, results, streak)).then((ok) => {
          showToast(ok ? 'Result copied. It has no answers in it, so it is safe to post.' : CLIPBOARD_BUSY_MESSAGE);
        });
      });
      buttons.push(share);
      setTimeout(() => share.focus(), 0);
    } else {
      const back = button('pmd-text-prompt-ok', 'Another practice round', () => {
        play(practiceSet(bank, now(), deps.random), { kind: 'practice' }, []);
      });
      practiceBtn.remove();
      buttons.splice(1, 1, back);
      setTimeout(() => back.focus(), 0);
    }
    foot.replaceChildren(...buttons);
  };

  // ---- start
  const startDaily = (): void => {
    const { day, prompts: todays } = dailySet(bank, now());
    // Keep the prompts already answered even if a bank update has since
    // changed the day's set; fill the rest from today's set.
    const byId = new Map(bank.map((x) => [x.id, x]));
    const answered = (store.day(day)?.results ?? []).map((r) => byId.get(r.promptId)).filter((x): x is Prompt => !!x);
    const prompts = [...answered, ...todays.filter((x) => !answered.includes(x))].slice(0, todays.length);
    // A prompt left on screen by a reload or a quit counts as a miss.
    const saved = store.settleShown(day, (i) => scoreAnswer(prompts[i]!, '', { provider, timedOut: true }), prompts.length);
    if (saved?.done) {
      dayLabel.textContent = `Day ${day}`;
      showResults(prompts, saved.results, { kind: 'daily', day });
    } else {
      play(prompts, { kind: 'daily', day }, saved?.results ?? []);
    }
  };

  overlay.addEventListener('click', (e) => {
    if (isBackdropClick(e, overlay)) close();
  });
  removeKeys = installModalKeys(dialog, overlayToken, (e) => {
    if (e.key === 'Escape') {
      close();
      return true;
    }
    return false;
  });
  document.body.appendChild(overlay);
  armDialogFocus(dialog, 'dialog', 'Flowillion');
  if (store.seenHowTo) startDaily();
  else showHowTo(startDaily);
}

/** Test hook: forget a dialog left open by a failed test. */
export function _resetFlowillionForTests(): void {
  open = false;
}
