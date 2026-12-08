/**
 * Argument suggestions in a Flow: when the selected entry is a common
 * argument (flow-arg-match.ts), a small chip hangs off the cell's lower
 * right edge ("Reasonability · 6 answers"). Clicking it or Ctrl+Space
 * opens a list of analytic answers:
 *
 *   Up / Down      choose
 *   Enter          add it as an answer in the next speech and close
 *   Space, 1-9     add it (or answer N) and stay open, to add several
 *   Esc / Tab      close
 *
 * Enter closes because the common move while flowing is one answer and
 * back to the sheet; adding several stays one key away (Space). The
 * cursor stays on the argument either way, so Down goes on to the next.
 *
 * Quiet by design: matching runs only for the selected entry, after the
 * cursor rests for HINT_DELAY_MS, never while editing, and the chip never
 * takes focus. Module config (like flow-assist) is set by the app from
 * Settings; the Flow ⋯ menu toggles it through setArgHintsPersist.
 */
import './flow-arg-hints.css';
import { ARG_LIBRARY } from './arg-library/index.js';
import type { ArgAnswer, ArgFamily, ArgPattern } from './arg-library/types.js';
import {
  ARG_GHOST_THRESHOLD,
  buildArgIndex,
  matchArguments,
  sheetFamilyCounts,
  type ArgIndex,
  type ArgMatch,
  type ArgMatchSide,
} from './flow-arg-match.js';
import type { FlowStore } from './flow-store.js';
import { ArgMeaning, type ArgEmbedSource } from './flow-arg-meaning.js';

// ── config ─────────────────────────────────────────────────────────────

export interface ArgHintsConfig {
  enabled: boolean;
  /** Insert the full answer text instead of the short form. */
  fullText: boolean;
}

let config: ArgHintsConfig = { enabled: true, fullText: false };
const configListeners = new Set<() => void>();
let persist: ((next: ArgHintsConfig) => void) | null = null;

export function argHintsConfig(): ArgHintsConfig {
  return config;
}

export function configureArgHints(next: Partial<ArgHintsConfig>): void {
  const merged = { ...config, ...next };
  if (merged.enabled === config.enabled && merged.fullText === config.fullText) return;
  config = merged;
  for (const listener of configListeners) listener();
}

/** Where a toggle from the Flow menu is saved (the app's Settings). */
export function setArgHintsPersist(fn: ((next: ArgHintsConfig) => void) | null): void {
  persist = fn;
}

/** Flip a setting from the Flow menu: applies now and saves. */
export function toggleArgHints(key: keyof ArgHintsConfig): void {
  configureArgHints({ [key]: !config[key] });
  persist?.(config);
}

export function onArgHintsConfig(listener: () => void): () => void {
  configListeners.add(listener);
  return () => configListeners.delete(listener);
}

let sharedIndex: ArgIndex | null = null;
/** The library index, built on first use. */
export function argIndex(): ArgIndex {
  if (!sharedIndex) sharedIndex = buildArgIndex(ARG_LIBRARY);
  return sharedIndex;
}

/** Match against another library (tests); null goes back to ARG_LIBRARY. */
export function useArgLibrary(patterns: readonly ArgPattern[] | null): void {
  sharedIndex = patterns ? buildArgIndex(patterns) : null;
  sharedMeaning = null;
}

// Recognition by meaning (flow-arg-meaning.ts): set by the app when the
// evidence service can embed; absent or failing = keywords only.
let meaningSource: (() => Promise<ArgEmbedSource | null> | ArgEmbedSource | null) | null = null;
let sharedMeaning: ArgMeaning | null = null;

export function setArgMeaningSource(fn: (() => Promise<ArgEmbedSource | null> | ArgEmbedSource | null) | null): void {
  meaningSource = fn;
  sharedMeaning = null;
}

function argMeaning(): ArgMeaning | null {
  if (!meaningSource) return null;
  sharedMeaning ??= new ArgMeaning(argIndex(), meaningSource);
  return sharedMeaning;
}

// ── pure helpers ───────────────────────────────────────────────────────

/** The key that opens the answer list: Ctrl+Space (Ctrl+/ on keyboards
 *  where Ctrl+Space switches input source). */
export function isArgHintKey(event: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean }): boolean {
  if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false;
  return event.key === ' ' || event.key === 'Spacebar' || event.key === '/';
}

export function answerInsertText(answer: ArgAnswer, fullText: boolean): string {
  return fullText || !answer.short ? answer.text : answer.short;
}

/** Ghost text for an answer being typed: the rest of the first answer
 *  (short form, then full text) the typed text starts, skipping answers
 *  already on the flow. Needs 2+ typed characters. */
export function answerCompletion(value: string, answers: readonly ArgAnswer[], used: readonly string[] = []): string | null {
  const typed = String(value ?? '').replace(/^\s+/, '');
  if (typed.length < 2 || typed.includes('\n')) return null;
  const lower = typed.toLowerCase();
  const taken = new Set(used.map((text) => text.trim().toLowerCase()));
  for (const answer of answers) {
    for (const option of [answer.short, answer.text]) {
      if (!option || taken.has(option.toLowerCase())) continue;
      if (option.length > typed.length && option.toLowerCase().startsWith(lower)) return option.slice(typed.length);
    }
  }
  return null;
}

// ── the hint UI ────────────────────────────────────────────────────────

export const HINT_DELAY_MS = 140;

export interface ArgHintsHost {
  store: FlowStore;
  /** Layer that scrolls with the cells (cell boxes are relative to it). */
  layer: HTMLElement;
  /** Who gives the speech in this column of this sheet. */
  speechSide(flowId: string, col: number): ArgMatchSide;
  /** Hand the keyboard back to the sheet. */
  focusSheet(): void;
  /** The active cell's box now (when the last update had none yet). */
  locate?(): Pick<ArgHintTarget, 'box' | 'cell'> | null;
}

export interface ArgHintTarget {
  flowId: string;
  entryId: string | null;
  editing: boolean;
  /** The active cell, for placing the chip (layer coordinates). */
  box: { x: number; y: number; w: number; h: number } | null;
  cell: HTMLElement | null;
}

interface Shown {
  flowId: string;
  entryId: string;
  match: ArgMatch;
}

export class ArgHints {
  private readonly host: ArgHintsHost;
  private readonly chip: HTMLButtonElement;
  private target: ArgHintTarget | null = null;
  private shown: Shown | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly cache = new Map<string, ArgMatch | null>();
  private familyCache: { key: string; counts: Map<ArgFamily, number> } | null = null;
  private popover: { element: HTMLElement; list: HTMLElement; items: HTMLElement[]; index: number; shown: Shown } | null = null;
  private readonly offConfig: () => void;
  private destroyed = false;
  /** Bumps per meaning request: only the latest one may repaint. */
  private meaningToken = 0;
  /** Overridable in tests. */
  delayMs = HINT_DELAY_MS;

  constructor(host: ArgHintsHost) {
    this.host = host;
    this.chip = document.createElement('button');
    this.chip.type = 'button';
    this.chip.className = 'cm-flow-arghint';
    this.chip.tabIndex = -1;
    this.chip.hidden = true;
    // Clicking the chip must not steal focus from the sheet first.
    this.chip.addEventListener('mousedown', (event) => event.preventDefault());
    this.chip.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.open();
    });
    this.offConfig = onArgHintsConfig(() => {
      if (!config.enabled) this.hide();
      else if (this.target) this.update(this.target);
    });
  }

  /** The current match for the selected entry (or null). */
  get current(): ArgMatch | null {
    return this.shown?.match ?? null;
  }

  isOpen(): boolean {
    return Boolean(this.popover);
  }

  /** Called by the view whenever the cursor, edit state or ring moves. */
  update(target: ArgHintTarget): void {
    if (this.destroyed) return;
    const prev = this.target;
    this.target = target;
    const pop = this.popover;
    if (pop && (target.flowId !== pop.shown.flowId || target.entryId !== pop.shown.entryId || target.editing)) {
      this.close(false);
    }
    if (!config.enabled || target.editing || !target.entryId) {
      this.hide();
      return;
    }
    const same = prev && prev.flowId === target.flowId && prev.entryId === target.entryId && !prev.editing;
    if (same && this.shown && this.shown.entryId === target.entryId) {
      this.placeChip();
      return;
    }
    if (same && this.timer) return;
    this.hideChip();
    this.schedule();
  }

  /** Text or structure changed: rematch the selected entry. */
  invalidate(): void {
    if (this.destroyed) return;
    this.familyCache = null;
    if (this.target && !this.target.editing && this.target.entryId && config.enabled) {
      const shownId = this.shown?.entryId;
      this.schedule();
      if (shownId !== this.target.entryId) this.hideChip();
    }
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh();
    }, this.delayMs);
  }

  /** Match now (tests and the open key use this). */
  refresh(): ArgMatch | null {
    if (this.destroyed) return null;
    const target = this.target;
    if (!target || !target.entryId || target.editing || !config.enabled) {
      this.hide();
      return null;
    }
    const match = this.matchEntry(target.flowId, target.entryId);
    this.refineByMeaning(target.flowId, target.entryId);
    if (!match) {
      this.hide();
      return null;
    }
    this.shown = { flowId: target.flowId, entryId: target.entryId, match };
    this.paintChip();
    return match;
  }

  /** Ask for the entry's meaning scores (async); when they arrive and the
   *  same entry is still selected, unchanged and not being edited, match
   *  again with them. A stale answer is dropped. */
  private refineByMeaning(flowId: string, entryId: string): void {
    const meaning = argMeaning();
    const text = this.host.store.entry(flowId, entryId)?.text;
    if (!meaning || !text || meaning.peek(text) !== undefined) return;
    const token = ++this.meaningToken;
    void meaning.scores(text).then((scores) => {
      if (!scores || this.destroyed || token !== this.meaningToken || !config.enabled) return;
      const t = this.target;
      if (!t || t.flowId !== flowId || t.entryId !== entryId || t.editing || this.timer) return;
      if (this.host.store.entry(flowId, entryId)?.text !== text) return;
      if (this.popover) return; // never reshuffle an open list
      this.refresh();
    });
  }

  /** Best match for an entry, or null (needs a next speech to answer in). */
  matchEntry(flowId: string, entryId: string): ArgMatch | null {
    const store = this.host.store;
    const sheet = store.sheet(flowId);
    const entry = store.entry(flowId, entryId);
    if (!sheet || !entry || !/\S/.test(entry.text)) return null;
    if (entry.speech + 1 >= sheet.columns.length) return null;
    const parents: string[] = [];
    let parentId = entry.parentId;
    for (let guard = 0; parentId && guard < 8; guard += 1) {
      const parent = store.entry(flowId, parentId);
      if (!parent) break;
      parents.push(parent.text);
      parentId = parent.parentId;
    }
    const side = this.host.speechSide(flowId, entry.speech);
    const meaning = argMeaning()?.peek(entry.text) ?? undefined;
    const key = `${flowId}\u0001${sheet.title}\u0001${side}\u0001${entry.text}\u0001${parents.join('\u0002')}${meaning ? '\u0003m' : ''}`;
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    const [best] = matchArguments(
      argIndex(),
      {
        text: entry.text,
        sheetName: sheet.title,
        side,
        parents,
        sheetFamilies: this.sheetFamilies(flowId),
      },
      meaning ? { meaning } : {},
    );
    if (this.cache.size > 400) this.cache.clear();
    this.cache.set(key, best ?? null);
    return best ?? null;
  }

  private sheetFamilies(flowId: string): Map<ArgFamily, number> {
    const store = this.host.store;
    const key = `${flowId}:${store.version}`;
    if (this.familyCache?.key === key) return this.familyCache.counts;
    const texts: string[] = [];
    for (const id of store.layout(flowId).order) {
      const text = store.entry(flowId, id)?.text;
      if (text) texts.push(text);
      if (texts.length >= 120) break;
    }
    const counts = sheetFamilyCounts(argIndex(), texts);
    this.familyCache = { key, counts };
    return counts;
  }

  /** Ghost text while typing an answer to a recognised argument. */
  ghostFor(flowId: string, entryId: string | null, parentHint: string | null, value: string): string | null {
    if (!config.enabled) return null;
    const store = this.host.store;
    const entry = entryId ? store.entry(flowId, entryId) : undefined;
    const parentId = entry?.parentId ?? parentHint;
    if (!parentId) return null;
    const match = this.matchEntry(flowId, parentId);
    if (!match || match.confidence < ARG_GHOST_THRESHOLD) return null;
    const used = store
      .children(flowId, parentId)
      .filter((id) => id !== entryId)
      .map((id) => store.entry(flowId, id)?.text ?? '');
    return answerCompletion(value, match.pattern.answers, used);
  }

  // ── chip ─────────────────────────────────────────────────────────────

  private paintChip(): void {
    const shown = this.shown;
    if (!shown) return;
    const { pattern } = shown.match;
    const count = pattern.answers.length;
    const answerSide = this.host.speechSide(shown.flowId, (this.host.store.entry(shown.flowId, shown.entryId)?.speech ?? 0) + 1);
    const name = document.createElement('span');
    name.className = 'cm-flow-arghint-name';
    name.textContent = pattern.name;
    const meta = document.createElement('span');
    meta.className = 'cm-flow-arghint-count';
    meta.textContent = `${count} answer${count === 1 ? '' : 's'}`;
    this.chip.replaceChildren(name, meta);
    this.chip.dataset.side = answerSide;
    this.chip.title = `${pattern.summary}\nClick or Ctrl+Space for answers`;
    this.chip.setAttribute('aria-label', `${pattern.name}: ${count} suggested answers. Ctrl+Space to open.`);
    if (this.chip.parentElement !== this.host.layer) this.host.layer.appendChild(this.chip);
    const wasHidden = this.chip.hidden;
    this.chip.hidden = false;
    this.placeChip();
    if (wasHidden) {
      this.chip.classList.remove('is-in');
      void this.chip.offsetWidth;
      this.chip.classList.add('is-in');
    }
  }

  private placeChip(): void {
    const target = this.target;
    if (target && (!target.box || !target.cell?.isConnected)) {
      const found = this.host.locate?.();
      if (found) Object.assign(target, found);
    }
    const box = target?.box;
    const shown = this.shown;
    if (!box || !shown || this.chip.hidden) return;
    // Unanswered: the chip sits in the empty answer slot (next speech, same
    // row), where its answers would land. Answered: it hangs under the cell.
    const slot = this.host.store.children(shown.flowId, shown.entryId).length === 0;
    this.chip.classList.toggle('is-slot', slot);
    this.chip.style.maxWidth = `${Math.max(120, Math.round(box.w - 16))}px`;
    this.chip.style.transform = slot
      ? `translate(${Math.round(box.x + box.w + 8)}px, ${Math.round(box.y + 4)}px)`
      : `translate(${Math.round(box.x + box.w - 6)}px, ${Math.round(box.y + box.h)}px)`;
    if (this.popover) this.place();
  }

  private hideChip(): void {
    if (!this.chip.hidden) this.chip.hidden = true;
    this.chip.classList.remove('is-in');
  }

  hide(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.shown = null;
    this.hideChip();
    if (this.popover) this.close(false);
  }

  // ── popover ──────────────────────────────────────────────────────────

  /** Open the answer list for the selected entry. Returns false when
   *  there is nothing to offer (the key then does nothing). */
  open(): boolean {
    if (this.destroyed || !config.enabled) return false;
    if (this.popover) {
      this.close(true);
      return true;
    }
    if (!this.shown || this.timer) this.refresh();
    const shown = this.shown;
    if (!shown) return false;
    const { pattern } = shown.match;

    const element = document.createElement('div');
    element.className = 'cm-flow-argpop';
    element.dataset.side = this.chip.dataset.side ?? '';
    const head = document.createElement('div');
    head.className = 'cm-flow-argpop-head';
    const title = document.createElement('div');
    title.className = 'cm-flow-argpop-title';
    title.id = `cm-argpop-${Math.random().toString(36).slice(2, 8)}`;
    title.textContent = pattern.name;
    const summary = document.createElement('div');
    summary.className = 'cm-flow-argpop-summary';
    summary.textContent = pattern.summary;
    head.append(title, summary);

    const list = document.createElement('div');
    list.className = 'cm-flow-argpop-list';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-labelledby', title.id);
    list.setAttribute('aria-multiselectable', 'true');
    list.tabIndex = -1;
    const items = pattern.answers.map((answer, i) => {
      const item = document.createElement('div');
      item.className = 'cm-flow-argpop-item';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', 'false');
      item.id = `${title.id}-${i}`;
      const num = document.createElement('span');
      num.className = 'cm-flow-argpop-num';
      num.textContent = i < 9 ? String(i + 1) : '';
      num.setAttribute('aria-hidden', 'true');
      const body = document.createElement('span');
      body.className = 'cm-flow-argpop-body';
      const short = document.createElement('span');
      short.className = 'cm-flow-argpop-short';
      short.textContent = answer.short ?? answer.text;
      body.append(short);
      if (answer.short) {
        const full = document.createElement('span');
        full.className = 'cm-flow-argpop-full';
        full.textContent = answer.text;
        body.append(full);
      }
      item.append(num, body);
      item.addEventListener('mousedown', (event) => event.preventDefault());
      item.addEventListener('click', (event) => {
        this.select(i);
        this.add(i);
        if (!event.shiftKey) this.close(true);
      });
      item.addEventListener('mousemove', () => this.select(i));
      list.append(item);
      return item;
    });
    const foot = document.createElement('div');
    foot.className = 'cm-flow-argpop-foot';
    foot.textContent = 'Enter adds and closes. Space adds another. Esc closes.';
    element.append(head, list, foot);
    element.addEventListener('keydown', (event) => this.onKey(event));
    // Clicking the header or footer must not blur the list (and close it).
    element.addEventListener('mousedown', (event) => event.preventDefault());
    element.addEventListener('focusout', (event) => {
      const next = event.relatedTarget as Node | null;
      if (this.popover && (!next || !element.contains(next))) this.close(false);
    });

    // Inside the Flow, so it takes the sheet's own colours (a light "paper"
    // sheet in a dark app stays light).
    (this.host.layer.closest('.cm-flow') ?? document.body).appendChild(element);
    this.popover = { element, list, items, index: 0, shown };
    this.place();
    this.select(0);
    list.focus({ preventScroll: true });
    this.chip.classList.add('is-open');
    return true;
  }

  private place(): void {
    const pop = this.popover;
    const cell = this.target?.cell;
    if (!pop) return;
    const rect = cell?.isConnected ? cell.getBoundingClientRect() : this.host.layer.getBoundingClientRect();
    const width = Math.min(380, window.innerWidth - 16);
    pop.element.style.width = `${width}px`;
    const height = pop.element.offsetHeight || 280;
    let left = rect.right - 24;
    if (left + width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - 8 - width);
    let top = rect.bottom + 6;
    let above = false;
    if (top + height > window.innerHeight - 8 && rect.top - height - 6 > 8) {
      top = rect.top - height - 6;
      above = true;
    }
    pop.element.style.left = `${Math.round(left)}px`;
    pop.element.style.top = `${Math.round(Math.max(8, top))}px`;
    pop.element.classList.toggle('is-above', above);
  }

  private select(index: number): void {
    const pop = this.popover;
    if (!pop || pop.items.length === 0) return;
    const i = Math.max(0, Math.min(pop.items.length - 1, index));
    pop.items[pop.index]?.classList.remove('is-current');
    pop.index = i;
    const item = pop.items[i]!;
    item.classList.add('is-current');
    pop.list.setAttribute('aria-activedescendant', item.id);
    item.scrollIntoView?.({ block: 'nearest' });
  }

  /** Add answer `index` as an answer in the next speech. */
  add(index: number): string | null {
    const pop = this.popover;
    const shown = pop?.shown ?? this.shown;
    if (!shown) return null;
    const answer = shown.match.pattern.answers[index];
    if (!answer) return null;
    const store = this.host.store;
    store.sealTyping();
    const id = store.insertAnswer(shown.flowId, shown.entryId, answerInsertText(answer, config.fullText));
    store.sealTyping();
    const item = pop?.items[index];
    if (item && id) {
      item.classList.add('is-added');
      item.setAttribute('aria-selected', 'true');
    }
    return id;
  }

  private onKey(event: KeyboardEvent): void {
    const pop = this.popover;
    if (!pop) return;
    const key = event.key;
    if (event.repeat && (key === ' ' || key === 'Enter' || /^[1-9]$/.test(key))) {
      // Holding a key must not add answer after answer.
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    let handled = true;
    if (key === 'ArrowDown') this.select(pop.index + 1);
    else if (key === 'ArrowUp') this.select(pop.index - 1);
    else if (key === 'Home') this.select(0);
    else if (key === 'End') this.select(pop.items.length - 1);
    else if (key === 'Enter' && !event.shiftKey) {
      this.add(pop.index);
      this.close(true);
    } else if (key === ' ' || (key === 'Enter' && event.shiftKey)) {
      if (event.ctrlKey) this.close(true);
      else {
        this.add(pop.index);
        this.select(pop.index + 1);
      }
    } else if (/^[1-9]$/.test(key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const i = Number(key) - 1;
      if (i < pop.items.length) {
        this.select(i);
        this.add(i);
      }
    } else if (key === 'Escape' || key === 'Tab') this.close(true);
    else if (key === '/' && event.ctrlKey) this.close(true);
    else handled = false;
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  close(refocus = true): void {
    const pop = this.popover;
    if (!pop) return;
    this.popover = null;
    // Removing the focused list would drop focus to <body>: hand it back.
    const hadFocus = pop.element.contains(document.activeElement);
    pop.element.remove();
    this.chip.classList.remove('is-open');
    if (refocus || hadFocus) this.host.focusSheet();
  }

  /** The sheet scrolled: a floating list would drift from its cell. */
  onScroll(): void {
    if (this.popover) this.place();
  }

  destroy(): void {
    this.destroyed = true;
    this.hide();
    this.offConfig();
    this.chip.remove();
  }
}
