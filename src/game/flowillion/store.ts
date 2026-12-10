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

  constructor(private readonly kv: KeyValue | null = defaultKeyValue()) {
    let raw: string | null = null;
    try {
      raw = kv?.getItem(STORE_KEY) ?? null;
    } catch {
      raw = null;
    }
    this.state = parse(raw);
  }

  private save(): void {
    const days = Object.values(this.state.days).sort((x, y) => y.day - x.day);
    if (days.length > KEEP_DAYS) this.state.days = Object.fromEntries(days.slice(0, KEEP_DAYS).map((d) => [String(d.day), d]));
    try {
      this.kv?.setItem(STORE_KEY, JSON.stringify(this.state));
    } catch {
      // Storage full or blocked: the game still plays, it just won't remember.
    }
  }

  get seenHowTo(): boolean {
    return this.state.seenHowTo;
  }

  markHowToSeen(): void {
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
    const saved = this.day(day) ?? { day, results: [], done: false };
    if (!saved.done && index === saved.results.length) {
      saved.results.push(result);
      saved.done = saved.results.length >= total;
      this.state.days[String(day)] = saved;
      this.save();
    }
    return saved;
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
