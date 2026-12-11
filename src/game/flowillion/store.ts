/**
 * What Flowillion remembers, in one localStorage entry: whether the
 * how-to has been seen, and each day's answers. A day is locked as soon
 * as its first answer is saved, so closing the window mid-game resumes
 * the game rather than offering a fresh start. Practice games are never
 * saved.
 */

import type { PromptResult } from './types.js';

export const STORE_KEY = 'cardmirror.flowillion.v1';

/** Days of history kept (streaks never need more than this). */
const KEEP_DAYS = 400;

export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface SavedDay {
  day: number;
  results: PromptResult[];
  /** All seven prompts answered. */
  done: boolean;
  /** The prompt on screen and not yet answered, if any. */
  shown?: number;
}

interface SavedState {
  v: 1;
  seenHowTo: boolean;
  days: Record<string, SavedDay>;
}

function emptyState(): SavedState {
  return { v: 1, seenHowTo: false, days: {} };
}

function parse(raw: string | null): SavedState {
  if (!raw) return emptyState();
  try {
    const data = JSON.parse(raw) as Partial<SavedState> | null;
    if (!data || data.v !== 1 || typeof data.days !== 'object' || data.days === null) return emptyState();
    return { v: 1, seenHowTo: data.seenHowTo === true, days: data.days };
  } catch {
    return emptyState();
  }
}

/** localStorage when the page has it (and it works), else nothing. */
export function defaultKeyValue(): KeyValue | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export class FlowStore {
  private state: SavedState;
  private writeFailed = false;

  constructor(
    private readonly kv: KeyValue | null = defaultKeyValue(),
    /** One entry per mode: `STORE_KEY` for the mixed game, `${STORE_KEY}.ld` and so on. */
    private readonly key: string = STORE_KEY,
  ) {
    this.state = this.read() ?? emptyState();
  }

  private read(): SavedState | null {
    if (!this.kv) return null;
    try {
      return parse(this.kv.getItem(this.key));
    } catch {
      return null;
    }
  }

  /** Pick up what another window saved, before changing anything, so
   *  two windows cannot overwrite each other's answers. */
  private refresh(): void {
    // After a failed write, storage is behind this copy: keep the copy.
    if (this.writeFailed) return;
    const fresh = this.read();
    if (fresh) this.state = fresh;
  }

  private save(): void {
    const days = Object.values(this.state.days).sort((x, y) => y.day - x.day);
    if (days.length > KEEP_DAYS) this.state.days = Object.fromEntries(days.slice(0, KEEP_DAYS).map((d) => [String(d.day), d]));
    try {
      this.kv?.setItem(this.key, JSON.stringify(this.state));
      this.writeFailed = false;
    } catch {
      // Storage full or blocked: the game still plays, it just won't remember.
      this.writeFailed = true;
    }
  }

  get seenHowTo(): boolean {
    return this.state.seenHowTo;
  }

  markHowToSeen(): void {
    this.refresh();
    if (this.state.seenHowTo) return;
    this.state.seenHowTo = true;
    this.save();
  }

  day(day: number): SavedDay | null {
    return this.state.days[String(day)] ?? null;
  }

  /** True once the day's game is finished: it cannot be played again. */
  isComplete(day: number): boolean {
    return this.day(day)?.done === true;
  }

  /**
   * Save one answer of the day's game. Answers arrive in prompt order; a
   * second answer for a slot already saved is ignored, so a replay
   * attempt cannot overwrite a score.
   */
  record(day: number, index: number, result: PromptResult, total: number): SavedDay {
    this.refresh();
    const saved = this.day(day) ?? { day, results: [], done: false };
    if (!saved.done && index === saved.results.length) {
      saved.results.push(result);
      saved.done = saved.results.length >= total;
      delete saved.shown;
      this.state.days[String(day)] = saved;
      this.save();
    }
    return saved;
  }

  /**
   * Note that prompt `index` is on screen. If the game ends without an
   * answer for it (window reloaded, app quit), settleShown() turns it
   * into a miss, so a reload cannot buy a fresh timer.
   */
  markShown(day: number, index: number): void {
    this.refresh();
    const saved = this.day(day) ?? { day, results: [], done: false };
    if (saved.done || index !== saved.results.length) return;
    saved.shown = index;
    this.state.days[String(day)] = saved;
    this.save();
  }

  /** Score a prompt left on screen unanswered as a timed-out miss. */
  settleShown(day: number, miss: (promptIndex: number) => PromptResult, total: number): SavedDay | null {
    this.refresh();
    const saved = this.day(day);
    if (saved && !saved.done && saved.shown !== undefined && saved.shown === saved.results.length) {
      return this.record(day, saved.shown, miss(saved.shown), total);
    }
    return saved;
  }

  /** Every finished day, oldest first. */
  finishedDays(): SavedDay[] {
    return Object.values(this.state.days).filter((d) => d.done).sort((x, y) => x.day - y.day);
  }

  /** Consecutive finished days ending today, or ending yesterday while
   *  today is still unplayed. */
  streak(today: number): number {
    let d = this.isComplete(today) ? today : today - 1;
    let n = 0;
    while (this.isComplete(d)) {
      n++;
      d--;
    }
    return n;
  }
}
