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
 * cursor rests for HINT_DELAY_MS, and the chip never takes focus. Module
 * config (like flow-assist) is set by the app from Settings; the Flow ⋯
 * menu toggles it through setArgHintsPersist.
 *
 * While flowing (editing), debaters never stop on a cell, so the chip also
 * follows the typing: the entry just finished (left with Enter, Tab or an
 * arrow, after LEFT_DELAY_MS) or the entry being typed (after a pause of
 * PAUSE_MS, never between keystrokes) gets the same chip in its answer
 * slot. The editor keeps the keyboard. Tab on an empty line, Ctrl+Space
 * or a click opens the answers for it; Esc dismisses it for that text.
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
import {
  canOpenFileAnswer,
  fileAnswerCount,
  fileLookup,
  openFileAnswer,
  planFileQuery,
  strongFileAnswers,
  type FileAnswer,
} from './flow-arg-files.js';

// ── config ─────────────────────────────────────────────────────────────

export interface ArgHintsConfig {
  enabled: boolean;
  /** Insert the full answer text instead of the short form. */
  fullText: boolean;
}

let config: ArgHintsConfig = { enabled: true, fullText: true };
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
let meaningActive: () => boolean = () => true;
let sharedMeaning: ArgMeaning | null = null;

/** `active` false (Meaning search off) hides cached scores too. */
export function setArgMeaningSource(
  fn: (() => Promise<ArgEmbedSource | null> | ArgEmbedSource | null) | null,
  active: () => boolean = () => true,
): void {
  meaningSource = fn;
  meaningActive = active;
  sharedMeaning = null;
}

function argMeaning(): ArgMeaning | null {
  if (!meaningSource) return null;
  sharedMeaning ??= new ArgMeaning(argIndex(), meaningSource, { active: () => meaningActive() });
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
/** While editing: after leaving an entry, before its chip shows. */
export const LEFT_DELAY_MS = 220;
/** While editing: a typing pause this long counts as "finished for now". */
export const PAUSE_MS = 900;

const FOOT_TEXT = 'Enter adds and closes. Space adds another. Esc closes.';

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
  /** Any entry's cell box now (layer coordinates), for the chip that
   *  follows the typing; null when the entry has no cell on screen. */
  locateEntry?(flowId: string, entryId: string): Pick<ArgHintTarget, 'box' | 'cell'> | null;
  /** The cell being edited now (layer coordinates), or null. */
  editBox?(): ArgHintTarget['box'];
  /** Whether the open editor is empty (Tab then opens the answers). */
  editorEmpty?(): boolean;
  /** End the edit (keeping its text), select the entry and give the
   *  keyboard to the sheet, so the answer list can open for it. */
  endEditAt?(flowId: string, entryId: string): void;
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
  /** The recognised argument; null when only the user's files answer it. */
  match: ArgMatch | null;
  /** "From your files" (flow-arg-files.ts): filled in when the lookup
   *  answers, after the library answers are already on screen. */
  files: FileAnswer[];
}

export class ArgHints {
  private readonly host: ArgHintsHost;
  private readonly chip: HTMLButtonElement;
  private target: ArgHintTarget | null = null;
  private shown: Shown | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly cache = new Map<string, ArgMatch | null>();
  private familyCache: { key: string; counts: Map<ArgFamily, number> } | null = null;
  private popover: { element: HTMLElement; list: HTMLElement; items: HTMLElement[]; index: number; shown: Shown; title: string } | null = null;
  /** Bumped to drop a "From your files" lookup that no longer applies. */
  private filesToken = 0;
  /** flowId + entryId last matched (and looked up), until hidden. */
  private settled: string | null = null;
  private readonly offConfig: () => void;
  private destroyed = false;
  /** Bumps per meaning request: only the latest one may repaint. */
  private meaningToken = 0;
  /** Overridable in tests. */
  delayMs = HINT_DELAY_MS;
  /** 'edit': the chip is about an entry finished while flowing (shown
   *  stays while the user types elsewhere); 'select': the selected entry. */
  private mode: 'select' | 'edit' = 'select';
  private leftTimer: ReturnType<typeof setTimeout> | null = null;
  private pauseTimer: ReturnType<typeof setTimeout> | null = null;
  /** flowId + entryId + text the user dismissed with Esc while editing. */
  private readonly dismissed = new Set<string>();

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
      if (this.mode === 'edit') this.openSubject();
      else this.open();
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
    if (!config.enabled) {
      this.hide();
      return;
    }
    if (target.editing) {
      // The selected entry's chip goes when editing starts; a chip that
      // follows the typing stays (and follows its cell as rows grow).
      if (this.mode === 'edit' && this.shown && this.shown.flowId === target.flowId) this.placeChip();
      else if (this.mode === 'edit') this.clearEdit();
      else this.hideSelect();
      return;
    }
    if (this.mode === 'edit') {
      this.clearEdit();
    } else if (prev?.editing) {
      // Leaving an edit: the follow-the-typing timers are moot.
      this.clearEditTimers();
    }
    if (!target.entryId) {
      this.hide();
      return;
    }
    const same = prev && prev.flowId === target.flowId && prev.entryId === target.entryId && !prev.editing;
    if (same && this.shown && this.shown.entryId === target.entryId) {
      this.placeChip();
      return;
    }
    // Already matched (and looked up) with nothing to show: a cursor or
    // ring repaint must not restart the lookup.
    if (same && !this.timer && this.settled === `${target.flowId}\u0001${target.entryId}`) return;
    if (same && this.timer) return;
    this.hideChip();
    this.dropFiles();
    this.schedule();
  }

  /** Text or structure changed: rematch the selected entry. */
  invalidate(): void {
    if (this.destroyed) return;
    this.familyCache = null;
    if (this.target && !this.target.editing && this.target.entryId && config.enabled) {
      const shownId = this.shown?.entryId;
      // The text may have changed: an answer for the old text is stale.
      this.dropFiles();
      this.schedule();
      if (shownId !== this.target.entryId) this.hideChip();
    }
  }

  // ── while flowing (editing) ──────────────────────────────────────────

  /** The edit just left `entryId` (Enter, Tab, an arrow): suggest for it
   *  after a short rest. Call after the next edit has started. */
  noteLeft(flowId: string, entryId: string | null): void {
    if (this.destroyed || !config.enabled || !entryId) return;
    if (this.leftTimer) clearTimeout(this.leftTimer);
    this.leftTimer = setTimeout(() => {
      this.leftTimer = null;
      this.evalEdit(flowId, entryId);
    }, LEFT_DELAY_MS);
  }

  /** The user typed into `entryId`: once typing pauses, suggest for it.
   *  Every keystroke restarts the wait, so nothing appears mid-word. */
  noteTyping(flowId: string, entryId: string | null): void {
    if (this.destroyed || !config.enabled || !entryId) return;
    if (this.pauseTimer) clearTimeout(this.pauseTimer);
    this.pauseTimer = setTimeout(() => {
      this.pauseTimer = null;
      this.evalEdit(flowId, entryId);
    }, PAUSE_MS);
    if (this.mode !== 'edit') return;
    // The chip's own line was erased: it has nothing left to answer.
    if (this.shown?.flowId === flowId && this.shown.entryId === entryId && !/\S/.test(this.host.store.entry(flowId, entryId)?.text ?? '')) {
      this.clearEdit();
      return;
    }
    this.paintKeyHint();
  }

  /** The entry the typing-follow chip is about, while it shows. */
  editSubject(): { flowId: string; entryId: string } | null {
    if (this.mode !== 'edit' || !this.shown?.match || this.chip.hidden) return null;
    return { flowId: this.shown.flowId, entryId: this.shown.entryId };
  }

  /** Open the answers for the typing-follow chip's entry: the edit ends
   *  (the view keeps its text) and the list opens on that entry. */
  openSubject(): boolean {
    const subject = this.editSubject();
    if (!subject || !this.host.endEditAt) return false;
    // Check the line still reads as the argument (undo or erasing may have
    // changed it since the chip appeared); if not, the key acts as usual.
    if (!this.matchEntry(subject.flowId, subject.entryId)) {
      this.clearEdit();
      return false;
    }
    this.host.endEditAt(subject.flowId, subject.entryId);
    // The edit has ended: the key is used up even if no list could open,
    // so it never falls through to an edit-mode command.
    this.open();
    return true;
  }

  /** Esc while editing: hide the typing-follow chip for this text. True
   *  when there was one (the key is then used up). */
  dismissEdit(): boolean {
    const subject = this.editSubject();
    if (!subject) return false;
    const text = this.host.store.entry(subject.flowId, subject.entryId)?.text ?? '';
    if (this.dismissed.size > 200) this.dismissed.clear();
    this.dismissed.add(`${subject.flowId}\u0001${subject.entryId}\u0001${text}`);
    this.clearEdit();
    return true;
  }

  private evalEdit(flowId: string, entryId: string): void {
    const target = this.target;
    if (this.destroyed || !config.enabled || !target?.editing || target.flowId !== flowId || this.popover) return;
    const entry = this.host.store.entry(flowId, entryId);
    if (!entry) return;
    const isSubject = this.mode === 'edit' && this.shown?.flowId === flowId && this.shown.entryId === entryId;
    const match = this.dismissed.has(`${flowId}\u0001${entryId}\u0001${entry.text}`) ? null : this.matchEntry(flowId, entryId);
    if (!match) {
      // The typed text no longer reads as that argument: its chip goes.
      // Otherwise the chip for the line before stays.
      if (isSubject) this.clearEdit();
      return;
    }
    // A line that reads as an argument takes the chip. (Leaving a cell
    // ends its edit, which clears the chip; only the line just left or
    // the line being typed ever has one.)
    this.mode = 'edit';
    this.shown = { flowId, entryId, match, files: [] };
    this.paintChip();
  }

  private clearEditTimers(): void {
    if (this.leftTimer) clearTimeout(this.leftTimer);
    if (this.pauseTimer) clearTimeout(this.pauseTimer);
    this.leftTimer = null;
    this.pauseTimer = null;
  }

  /** Drop the typing-follow chip and its timers. */
  private clearEdit(): void {
    this.clearEditTimers();
    if (this.mode === 'edit') {
      this.mode = 'select';
      this.shown = null;
      this.settled = null;
      this.hideChip();
    }
  }

  /** Drop the selected entry's chip (editing started). */
  private hideSelect(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.shown = null;
    this.settled = null;
    this.hideChip();
    this.dropFiles();
    if (this.popover) this.close(false);
  }

  private paintKeyHint(): void {
    const meta = this.chip.querySelector<HTMLElement>('.cm-flow-arghint-count');
    const shown = this.shown;
    if (!meta || !shown?.match) return;
    const count = shown.match.pattern.answers.length;
    const tab = this.mode === 'edit' && Boolean(this.host.editorEmpty?.());
    meta.textContent = tab ? 'Tab for answers' : `${count} answer${count === 1 ? '' : 's'}`;
    this.chip.classList.toggle('is-tab', tab);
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
    const settled = `${target.flowId}\u0001${target.entryId}`;
    if (!match) {
      // A file-only list open on this entry stays (a repaint is no reason
      // to close it); anything else goes.
      const pop = this.popover;
      const keep = pop && !pop.shown.match && pop.shown.flowId === target.flowId && pop.shown.entryId === target.entryId;
      if (!keep) this.hide();
      this.settled = settled;
      if (!keep) this.lookupFiles(target.flowId, target.entryId, null);
      return null;
    }
    this.shown = { flowId: target.flowId, entryId: target.entryId, match, files: [] };
    this.settled = settled;
    this.paintChip();
    this.lookupFiles(target.flowId, target.entryId, match);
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
      // Repaint only when meaning changes the match: a full refresh would
      // also restart the "From your files" lookup.
      const next = this.matchEntry(flowId, entryId);
      const cur = this.shown && this.shown.entryId === entryId && this.shown.flowId === flowId ? this.shown.match : null;
      if ((next?.pattern.id ?? null) === (cur?.pattern.id ?? null)) {
        if (next && this.shown?.match) this.shown.match = next;
        return;
      }
      this.refresh();
    });
  }

  // ── from your files ──────────────────────────────────────────────────

  private dropFiles(): void {
    this.filesToken += 1;
    fileLookup.cancel();
  }

  /** Ask the evidence index for the user's own answer blocks. Runs after
   *  the rest delay (from refresh), never while editing; the library
   *  answers are already shown and the files fill in when they arrive. */
  private lookupFiles(flowId: string, entryId: string, match: ArgMatch | null): void {
    const token = ++this.filesToken;
    const store = this.host.store;
    const sheet = store.sheet(flowId);
    const entry = store.entry(flowId, entryId);
    if (!sheet || !entry || entry.speech + 1 >= sheet.columns.length) return;
    const plan = planFileQuery({
      pattern: match?.pattern ?? null,
      text: entry.text,
      side: this.host.speechSide(flowId, entry.speech),
      sheetName: sheet.title,
    });
    if (!plan) return;
    void fileLookup.lookup(plan).then((answers) => {
      if (token !== this.filesToken || this.destroyed || !config.enabled || !answers?.length) return;
      const target = this.target;
      if (!target || target.editing || target.flowId !== flowId || target.entryId !== entryId) return;
      this.showFiles(flowId, entryId, answers);
    });
  }

  private showFiles(flowId: string, entryId: string, answers: FileAnswer[]): void {
    const pop = this.popover;
    // Rows already on screen are what Enter / numbers / Ctrl+Enter act on:
    // never swap them under the user.
    if (pop && pop.shown.flowId === flowId && pop.shown.entryId === entryId && pop.shown.files.length > 0) return;
    const shown = this.shown;
    if (shown && shown.flowId === flowId && shown.entryId === entryId) {
      shown.files = answers;
    } else if (!shown) {
      // No library match: a chip only for answer blocks we are sure of.
      const strong = strongFileAnswers(answers);
      if (strong.length === 0) return;
      this.shown = { flowId, entryId, match: null, files: strong };
    } else return;
    this.paintChip();
    if (pop && pop.shown.flowId === flowId && pop.shown.entryId === entryId) {
      if (pop.shown !== this.shown) pop.shown.files = this.shown!.files;
      this.appendFileItems();
    }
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
    const answerSide = this.host.speechSide(shown.flowId, (this.host.store.entry(shown.flowId, shown.entryId)?.speech ?? 0) + 1);
    const name = document.createElement('span');
    name.className = 'cm-flow-arghint-name';
    const files = shown.files.length;
    if (shown.match) {
      const { pattern } = shown.match;
      const count = pattern.answers.length;
      name.textContent = pattern.name;
      const meta = document.createElement('span');
      meta.className = 'cm-flow-arghint-count';
      meta.textContent = `${count} answer${count === 1 ? '' : 's'}`;
      this.chip.replaceChildren(name, meta);
      if (files) {
        const more = document.createElement('span');
        more.className = 'cm-flow-arghint-files';
        more.textContent = `+${files} in files`;
        this.chip.append(more);
      }
      this.chip.title = `${pattern.summary}\nClick or Ctrl+Space for answers`;
      this.chip.setAttribute(
        'aria-label',
        `${pattern.name}: ${count} suggested answers${files ? `, ${files} from your files` : ''}. Ctrl+Space to open.`,
      );
    } else {
      name.textContent = `${fileAnswerCount(shown.files)} in your files`;
      this.chip.replaceChildren(name);
      this.chip.title = 'Your own blocks that answer this\nClick or Ctrl+Space to see them';
      this.chip.setAttribute('aria-label', `${fileAnswerCount(shown.files)} in your files answer this. Ctrl+Space to open.`);
    }
    this.chip.dataset.side = answerSide;
    this.chip.classList.toggle('is-follow', this.mode === 'edit');
    if (this.mode === 'edit' && shown.match) {
      this.chip.title = `${shown.match.pattern.summary}\nTab on an empty line, Ctrl+Space or click for answers. Esc hides it.`;
      this.chip.setAttribute('aria-label', `${shown.match.pattern.name}: suggested answers. Tab on an empty line or Ctrl+Space to open, Esc to hide.`);
      this.paintKeyHint();
    } else {
      this.chip.classList.remove('is-tab');
    }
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
    const shown = this.shown;
    let box: ArgHintTarget['box'] = null;
    if (this.mode === 'edit' && shown) {
      // About a finished line, not the cell being typed in.
      const found = this.host.locateEntry?.(shown.flowId, shown.entryId) ?? null;
      if (!found?.box) {
        this.hideChip();
        return;
      }
      box = found.box;
    } else {
      if (target && (!target.box || !target.cell?.isConnected)) {
        const found = this.host.locate?.();
        if (found) Object.assign(target, found);
      }
      box = target?.box ?? null;
    }
    if (!box || !shown || this.chip.hidden) return;
    // Unanswered: the chip sits in the empty answer slot (next speech, same
    // row), where its answers would land. Answered: it hangs under the cell.
    let slot = this.host.store.children(shown.flowId, shown.entryId).length === 0;
    if (slot && this.mode === 'edit') {
      // The slot may be the cell being typed in (an arrow into it): never
      // cover the editor, hang under the argument instead.
      const edit = this.host.editBox?.();
      if (edit && edit.y === box.y && edit.x > box.x && edit.x >= box.x + box.w - 1 && edit.x <= box.x + box.w + 24) slot = false;
    }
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
    this.clearEditTimers();
    this.mode = 'select';
    this.shown = null;
    this.settled = null;
    this.hideChip();
    this.dropFiles();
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
    const pattern = shown.match?.pattern ?? null;

    const element = document.createElement('div');
    element.className = 'cm-flow-argpop';
    element.dataset.side = this.chip.dataset.side ?? '';
    const head = document.createElement('div');
    head.className = 'cm-flow-argpop-head';
    const title = document.createElement('div');
    title.className = 'cm-flow-argpop-title';
    title.id = `cm-argpop-${Math.random().toString(36).slice(2, 8)}`;
    title.textContent = pattern ? pattern.name : 'From your files';
    const summary = document.createElement('div');
    summary.className = 'cm-flow-argpop-summary';
    summary.textContent = pattern ? pattern.summary : 'Your own blocks and cards that answer this.';
    head.append(title, summary);

    const list = document.createElement('div');
    list.className = 'cm-flow-argpop-list';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-labelledby', title.id);
    list.setAttribute('aria-multiselectable', 'true');
    list.tabIndex = -1;
    const items = (pattern?.answers ?? []).map((answer, i) => {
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
      // The full analytic leads (it is what goes in by default); the
      // few-word flow form sits under it as a label.
      const main = document.createElement('span');
      main.className = 'cm-flow-argpop-text';
      main.textContent = answer.text;
      body.append(main);
      if (answer.short) {
        const label = document.createElement('span');
        label.className = 'cm-flow-argpop-label';
        label.textContent = answer.short;
        body.append(label);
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
    foot.textContent = FOOT_TEXT;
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
    this.popover = { element, list, items, index: 0, shown, title: title.id };
    // The chip's native tooltip would sit over the list's own header.
    if (this.chip.title) {
      this.chip.dataset.tip = this.chip.title;
      this.chip.removeAttribute('title');
    }
    this.appendFileItems();
    this.place();
    this.select(0);
    list.focus({ preventScroll: true });
    this.chip.classList.add('is-open');
    return true;
  }

  /** Add the "From your files" rows the open list does not have yet:
   *  one list, numbered on from the library answers. */
  private appendFileItems(): void {
    const pop = this.popover;
    if (!pop) return;
    const libraryCount = pop.shown.match?.pattern.answers.length ?? 0;
    const files = pop.shown.files;
    const have = pop.items.length - libraryCount;
    if (files.length <= have) return;
    if (have === 0 && libraryCount > 0) {
      const section = document.createElement('div');
      section.className = 'cm-flow-argpop-section';
      section.setAttribute('role', 'presentation');
      section.textContent = 'From your files';
      pop.list.append(section);
    }
    files.slice(have).forEach((answer, k) => {
      const i = libraryCount + have + k;
      const item = document.createElement('div');
      item.className = 'cm-flow-argpop-item is-file';
      item.dataset.kind = answer.block ? 'block' : 'card';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', 'false');
      item.id = `${pop.title}-${i}`;
      const num = document.createElement('span');
      num.className = 'cm-flow-argpop-num';
      num.textContent = i < 9 ? String(i + 1) : '';
      num.setAttribute('aria-hidden', 'true');
      const body = document.createElement('span');
      body.className = 'cm-flow-argpop-body';
      const head = document.createElement('span');
      head.className = 'cm-flow-argpop-short';
      head.textContent = answer.text;
      const where = document.createElement('span');
      where.className = 'cm-flow-argpop-file';
      where.textContent = answer.block ? answer.fileName : `Card · ${answer.fileName}`;
      body.append(head, where);
      item.append(num, body);
      if (canOpenFileAnswer(answer)) {
        const go = document.createElement('button');
        go.type = 'button';
        go.className = 'cm-flow-argpop-open';
        go.tabIndex = -1;
        go.title = 'Open in the document (Ctrl+Enter)';
        go.setAttribute('aria-label', `Open ${answer.text} in ${answer.fileName}`);
        go.textContent = '↗';
        go.addEventListener('mousedown', (event) => event.preventDefault());
        go.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          this.openFile(i);
        });
        item.append(go);
      }
      item.setAttribute('aria-label', `${answer.text}, ${answer.block ? 'block' : 'card'} in ${answer.fileName}`);
      item.addEventListener('mousedown', (event) => event.preventDefault());
      item.addEventListener('click', (event) => {
        this.select(i);
        this.add(i);
        if (!event.shiftKey) this.close(true);
      });
      item.addEventListener('mousemove', () => this.select(i));
      pop.list.append(item);
      pop.items.push(item);
    });
    const foot = pop.element.querySelector('.cm-flow-argpop-foot');
    if (foot && files.some(canOpenFileAnswer)) foot.textContent = `${FOOT_TEXT} Ctrl+Enter opens it in the document.`;
    if (pop.items.length === files.length && libraryCount === 0) this.select(pop.index);
    this.place();
  }

  /** Open file answer `index` (list numbering) in the document. */
  private openFile(index: number): boolean {
    const pop = this.popover;
    if (!pop) return false;
    const answer = pop.shown.files[index - (pop.shown.match?.pattern.answers.length ?? 0)];
    if (!answer || !openFileAnswer(answer)) return false;
    this.close(false);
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
    const answers = shown.match?.pattern.answers ?? [];
    const answer = answers[index];
    const text = answer ? answerInsertText(answer, config.fullText) : shown.files[index - answers.length]?.text;
    if (!text) return null;
    const store = this.host.store;
    store.sealTyping();
    const id = store.insertAnswer(shown.flowId, shown.entryId, text);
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
    else if (key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.shiftKey) {
      // Open a block from the user's files in the document.
      this.openFile(pop.index);
    } else if (key === 'Enter' && !event.shiftKey) {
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
    if (this.chip.dataset.tip !== undefined) {
      if (!this.chip.title) this.chip.title = this.chip.dataset.tip;
      delete this.chip.dataset.tip;
    }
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
