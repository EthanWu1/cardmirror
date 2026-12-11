/**
 * Which prompts a day gets. Every player sees the same seven prompts on
 * the same local calendar date: the bank is laid out once into a fixed
 * schedule of days (events rotated through the seven slots, prompts that
 * share a theme kept apart), and the day number picks a row.
 */

import { EVENTS, type DebateEvent, type Prompt } from './types.js';

export const PROMPTS_PER_DAY = 7;

/** Day #1 of Flowillion (local date). */
export const EPOCH = { year: 2026, month: 12, day: 1 } as const;

const MS_PER_DAY = 86_400_000;

/** The 1-based day number for a moment, by the player's local calendar
 *  date, so it turns over at local midnight (daylight saving safe). */
export function dayNumber(at: Date): number {
  const local = Date.UTC(at.getFullYear(), at.getMonth(), at.getDate());
  const epoch = Date.UTC(EPOCH.year, EPOCH.month - 1, EPOCH.day);
  return Math.round((local - epoch) / MS_PER_DAY) + 1;
}

/** A small seeded generator (mulberry32), so layouts and practice picks
 *  repeat exactly in tests. */
export function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Days a theme must rest before it comes back. */
export const THEME_GAP_DAYS = 4;

const SCHEDULE_SEED = 0x46_4c_4f_57;

/**
 * Lay the bank out into days. Slot i of day d goes to event
 * EVENTS[(d + i) % 4], so every four days each event fills exactly seven
 * slots. Each slot takes an unused prompt of its event (from a fixed
 * shuffled order) whose theme has not appeared that day or in the
 * previous THEME_GAP_DAYS days, preferring the theme with the most
 * prompts left; if none qualifies it takes the first unused one, and the
 * bank test reports the clash.
 */
export function buildSchedule(bank: readonly Prompt[]): Prompt[][] {
  const rand = seededRandom(SCHEDULE_SEED);
  const pools = new Map<DebateEvent, Prompt[]>(EVENTS.map((e) => [e, shuffled(bank.filter((p) => p.event === e), rand)]));
  const minPool = Math.min(...EVENTS.map((e) => pools.get(e)!.length));
  // Four days use seven prompts of each event.
  const days = Math.floor(minPool / PROMPTS_PER_DAY) * 4;
  const schedule: Prompt[][] = [];
  for (let d = 0; d < days; d++) {
    const recent = new Set<string>();
    for (const past of schedule.slice(Math.max(0, d - THEME_GAP_DAYS))) for (const p of past) recent.add(p.theme);
    const today: Prompt[] = [];
    for (let i = 0; i < PROMPTS_PER_DAY; i++) {
      const pool = pools.get(EVENTS[(d + i) % EVENTS.length]!)!;
      // Among the prompts free to air, take one from the theme with the
      // most prompts left, so big themes do not bunch up at the end.
      const left = new Map<string, number>();
      for (const p of pool) left.set(p.theme, (left.get(p.theme) ?? 0) + 1);
      let at = -1;
      pool.forEach((p, j) => {
        if (recent.has(p.theme) || today.some((t) => t.theme === p.theme)) return;
        if (at < 0 || left.get(p.theme)! > left.get(pool[at]!.theme)!) at = j;
      });
      if (at < 0) at = 0;
      const [pick] = pool.splice(at, 1);
      if (pick) today.push(pick);
    }
    schedule.push(today);
  }
  // The events are not the same size: the prompts left over once the
  // smallest event runs out make further days, mixing whatever events
  // remain (biggest pool first), themes still kept apart where possible.
  const left = (): Prompt[][] => EVENTS.map((e) => pools.get(e)!).filter((p) => p.length > 0);
  while (left().reduce((n, p) => n + p.length, 0) >= PROMPTS_PER_DAY) {
    const d = schedule.length;
    const recent = new Set<string>();
    for (const past of schedule.slice(Math.max(0, d - THEME_GAP_DAYS))) for (const p of past) recent.add(p.theme);
    const today: Prompt[] = [];
    for (let i = 0; i < PROMPTS_PER_DAY; i++) {
      const open = left().sort((x, y) => y.length - x.length);
      // Rotate through the events that still have prompts.
      const pool = open.find((p) => !today.some((t) => t.event === p[0]!.event)) ?? open[0]!;
      let at = pool.findIndex((p) => !recent.has(p.theme) && !today.some((t) => t.theme === p.theme));
      if (at < 0) at = pool.findIndex((p) => !today.some((t) => t.theme === p.theme));
      if (at < 0) at = 0;
      today.push(pool.splice(at, 1)[0]!);
    }
    schedule.push(today);
  }
  return schedule;
}

/** How many days at the start of the schedule have all four events. */
export function balancedDays(bank: readonly Prompt[]): number {
  return Math.floor(Math.min(...EVENTS.map((e) => bank.filter((p) => p.event === e).length)) / PROMPTS_PER_DAY) * 4;
}

const scheduleCache = new WeakMap<readonly Prompt[], Prompt[][]>();

export function scheduleFor(bank: readonly Prompt[]): Prompt[][] {
  let s = scheduleCache.get(bank);
  if (!s) {
    s = buildSchedule(bank);
    scheduleCache.set(bank, s);
  }
  return s;
}

/** Where a day number falls in the schedule (it repeats once used up). */
export function scheduleIndex(day: number, length: number): number {
  if (length <= 0) return 0;
  return (((day - 1) % length) + length) % length;
}

export interface DailySet {
  day: number;
  prompts: Prompt[];
}

export function dailySet(bank: readonly Prompt[], at: Date): DailySet {
  const day = dayNumber(at);
  const schedule = scheduleFor(bank);
  return { day, prompts: schedule[scheduleIndex(day, schedule.length)] ?? [] };
}

/** What a player chose to play: every event mixed, or one event. */
export type EventMode = 'all' | DebateEvent;
export const EVENT_MODES: readonly EventMode[] = ['all', ...EVENTS];

/**
 * One event's own daily schedule: its prompts in a fixed shuffled order,
 * seven a day, a theme kept out of the same day where the pool allows.
 */
export function buildEventSchedule(bank: readonly Prompt[], event: DebateEvent): Prompt[][] {
  const rand = seededRandom(SCHEDULE_SEED ^ event.length ^ event.charCodeAt(0));
  const pool = shuffled(bank.filter((p) => p.event === event), rand);
  const days = Math.floor(pool.length / PROMPTS_PER_DAY);
  const schedule: Prompt[][] = [];
  for (let d = 0; d < days; d++) {
    const today: Prompt[] = [];
    while (today.length < PROMPTS_PER_DAY && pool.length) {
      let at = pool.findIndex((p) => !today.some((t) => t.theme === p.theme));
      if (at < 0) at = 0;
      today.push(pool.splice(at, 1)[0]!);
    }
    schedule.push(today);
  }
  return schedule;
}

const eventCache = new WeakMap<readonly Prompt[], Map<DebateEvent, Prompt[][]>>();

function eventScheduleFor(bank: readonly Prompt[], event: DebateEvent): Prompt[][] {
  let byEvent = eventCache.get(bank);
  if (!byEvent) {
    byEvent = new Map();
    eventCache.set(bank, byEvent);
  }
  let s = byEvent.get(event);
  if (!s) {
    s = buildEventSchedule(bank, event);
    byEvent.set(event, s);
  }
  return s;
}

/** Today's seven for a mode. */
export function dailySetFor(bank: readonly Prompt[], at: Date, mode: EventMode): DailySet {
  if (mode === 'all') return dailySet(bank, at);
  const day = dayNumber(at);
  const schedule = eventScheduleFor(bank, mode);
  return { day, prompts: schedule[scheduleIndex(day, schedule.length)] ?? [] };
}

/** Seven practice prompts for a mode, never today's. */
export function practiceSetFor(bank: readonly Prompt[], at: Date, mode: EventMode, rand: () => number = Math.random): Prompt[] {
  if (mode === 'all') return practiceSet(bank, at, rand);
  const today = new Set(dailySetFor(bank, at, mode).prompts.map((p) => p.id));
  return shuffled(bank.filter((p) => p.event === mode && !today.has(p.id)), rand).slice(0, PROMPTS_PER_DAY);
}

/**
 * Seven practice prompts: random picks from days already played out
 * (never today's, never a later day's in this pass through the
 * schedule, so practice does not spoil a coming day). Early on, when
 * fewer than seven have aired, any prompt but today's fills the rest.
 */
export function practiceSet(bank: readonly Prompt[], at: Date, rand: () => number = Math.random): Prompt[] {
  const day = dayNumber(at);
  const schedule = scheduleFor(bank);
  const idx = scheduleIndex(day, schedule.length);
  const today = new Set((schedule[idx] ?? []).map((p) => p.id));
  const looped = day - 1 >= schedule.length;
  const aired = (looped ? schedule.filter((_, i) => i !== idx) : schedule.slice(0, idx)).flat();
  const picks = shuffled(aired, rand).slice(0, PROMPTS_PER_DAY);
  if (picks.length < PROMPTS_PER_DAY) {
    const taken = new Set(picks.map((p) => p.id));
    const rest = shuffled(bank.filter((p) => !today.has(p.id) && !taken.has(p.id)), rand);
    picks.push(...rest.slice(0, PROMPTS_PER_DAY - picks.length));
  }
  return picks;
}
