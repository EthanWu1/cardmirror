/**
 * "Timer follows the Flow": moving to a speech column loads that speech's
 * length into the speech timer. Off by default (Settings), and it never
 * touches a clock that is running, counting up, or paused part-way through
 * a speech.
 */
import type { FlowFormat } from './flow-types.js';

type Level = 'highSchool' | 'college';

/** Minutes per speech label, by format. "Block" is the 2NC's length. */
const SPEECH_MINUTES: Record<FlowFormat, Record<Level, Record<string, number>>> = {
  policy: {
    highSchool: { '1AC': 8, '1NC': 8, '2AC': 8, BLOCK: 8, '2NC': 8, '1NR': 5, '1AR': 5, '2NR': 5, '2AR': 5 },
    college: { '1AC': 9, '1NC': 9, '2AC': 9, BLOCK: 9, '2NC': 9, '1NR': 6, '1AR': 6, '2NR': 6, '2AR': 6 },
  },
  ld: {
    highSchool: { '1AC': 6, AC: 6, '1NC': 7, NC: 7, '1AR': 4, AR: 4, '2NR': 6, NR: 6, '2AR': 3 },
    college: { '1AC': 6, AC: 6, '1NC': 7, NC: 7, '1AR': 4, AR: 4, '2NR': 6, NR: 6, '2AR': 3 },
  },
  pf: {
    highSchool: { AC: 4, NC: 4, AR: 4, NR: 4, AS: 3, NS: 3, AF: 2, NF: 2 },
    college: { AC: 4, NC: 4, AR: 4, NR: 4, AS: 3, NS: 3, AF: 2, NF: 2 },
  },
};

/** Minutes for the speech in a Flow column, or null when unknown. */
export function speechMinutesFor(format: FlowFormat, label: string, profile: string): number | null {
  const level: Level = profile === 'college' ? 'college' : 'highSchool';
  const table = SPEECH_MINUTES[format]?.[level];
  if (!table) return null;
  const key = String(label ?? '').trim().toUpperCase();
  return table[key] ?? null;
}

/** Every speech length (ms) of a format, for "is this a full speech". */
export function speechLengthsMs(format: FlowFormat, profile: string): number[] {
  const level: Level = profile === 'college' ? 'college' : 'highSchool';
  const table = SPEECH_MINUTES[format]?.[level] ?? {};
  return [...new Set(Object.values(table))].map((m) => m * 60_000);
}

export interface TimerSnapshot {
  mode: string;
  running: boolean;
  stopwatch: boolean;
  /** Visible speech remaining, ms. */
  speechRemainingMs: number;
}

/**
 * Whether following a column may load `minutes` now. A running clock, a
 * count-up clock, or a speech clock paused part-way (not at zero, not at
 * a full speech length, not at what this feature loaded) is left alone.
 */
export function mayLoadSpeech(
  timer: TimerSnapshot,
  minutes: number,
  fullLengthsMs: readonly number[],
  lastLoadedMs: number | null,
): boolean {
  if (timer.running || timer.stopwatch) return false;
  const want = minutes * 60_000;
  if (timer.mode === 'speech') {
    const left = timer.speechRemainingMs;
    if (left === want) return false;
    if (left !== 0 && left !== lastLoadedMs && !fullLengthsMs.includes(left)) return false;
  }
  return true;
}
