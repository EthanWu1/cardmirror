/**
 * Flowillion engine: matcher, daily selection, scoring, the one-play
 * lock, the streak and the share text. Fake prompts only.
 */
import { describe, expect, it } from 'vitest';
import { a, p } from '../../src/game/flowillion/bank-dsl.js';
import { buildSchedule, dailySet, dayNumber, practiceSet, seededRandom } from '../../src/game/flowillion/daily.js';
import { editDistance, matchAnswer, normalizeAnswer } from '../../src/game/flowillion/match.js';
import { scoreAnswer, shareText, totalPoints, type RarityProvider } from '../../src/game/flowillion/scoring.js';
import { FlowStore, STORE_KEY, type KeyValue } from '../../src/game/flowillion/store.js';
import { EVENTS, type Prompt, type PromptResult } from '../../src/game/flowillion/types.js';

const kritik = p('pol-test-k', 'policy', 'kritik', 'Name a test kritik', [
  a('Capitalism', 'c', 'cap', 'neoliberalism'),
  a('Security', 'c'),
  a('Settler colonialism', 'u', 'setcol'),
  a('Afropessimism', 'r', 'afro pess'),
  a('Baudrillard', 'd'),
  a('Virilio', 'v', 'dromology'),
  a('Psychoanalysis', 'u', 'psycho'),
]);

const amendments = p('con-test-amend', 'congress', 'amend', 'Name a test amendment', [
  a('First Amendment', 'c', 'free speech'),
  a('Second Amendment', 'u'),
  a('Fourteenth Amendment', 'r', '14th amendment'),
  a('Austria', 'c'),
  a('Australia', 'c'),
  a('Cuba', 'd'),
]);

describe('normalizeAnswer', () => {
  it('ignores case, punctuation, accents, spacing, a leading article and plurals', () => {
    expect(normalizeAnswer('  The Settler-Colonialism! ')).toBe(normalizeAnswer('settler colonialism'));
    expect(normalizeAnswer('Lévinas')).toBe(normalizeAnswer('levinas'));
    expect(normalizeAnswer('Counterplans')).toBe(normalizeAnswer('counterplan'));
    expect(normalizeAnswer("Kant's")).toBe('kant');
  });

  it('spells out common debate abbreviations and ordinals', () => {
    expect(normalizeAnswer('Consult CP')).toBe(normalizeAnswer('consult counterplan'));
    expect(normalizeAnswer('cap K')).toBe(normalizeAnswer('cap kritik'));
    expect(normalizeAnswer('1st amendment')).toBe(normalizeAnswer('First Amendment'));
    expect(normalizeAnswer('USA')).toBe(normalizeAnswer('United States'));
  });
});

describe('matchAnswer', () => {
  it('matches answer text and aliases exactly', () => {
    expect(matchAnswer(kritik, 'capitalism')?.answer.text).toBe('Capitalism');
    expect(matchAnswer(kritik, 'CAP')?.answer.text).toBe('Capitalism');
    expect(matchAnswer(kritik, 'Neoliberalism')?.answer.text).toBe('Capitalism');
    expect(matchAnswer(kritik, 'setcol')?.answer.text).toBe('Settler colonialism');
    expect(matchAnswer(kritik, 'Afro-pess')?.answer.text).toBe('Afropessimism');
    expect(matchAnswer(amendments, '1st Amendment')?.answer.text).toBe('First Amendment');
  });

  it('finds an answer by initials, one distinctive word, a start, or inside a longer guess', () => {
    const cabinet = p('t-cab', 'congress', 'cab', 'Name a cabinet-level post', [
      a('Environmental Protection Agency Administrator', 'c'),
      a('Office of Management and Budget Director', 'u'),
      a('Jean-Paul Sartre', 'r'),
      a('Deontology', 'v'),
      a('Categorical imperative', 'd'),
      a('Kant', 'c'),
    ]);
    expect(matchAnswer(cabinet, 'EPA')).toMatchObject({ answer: { text: 'Environmental Protection Agency Administrator' } });
    expect(matchAnswer(cabinet, 'omb')?.answer.text).toBe('Office of Management and Budget Director');
    expect(matchAnswer(cabinet, 'sartre')?.answer.text).toBe('Jean-Paul Sartre');
    expect(matchAnswer(cabinet, 'satre')).toBeNull();
    expect(matchAnswer(cabinet, 'categorical imp')?.answer.text).toBe('Categorical imperative');
    expect(matchAnswer(cabinet, 'the kantian categorical imperative thing')?.answer.text).toBe('Categorical imperative');
    expect(matchAnswer(cabinet, 'zzz')).toBeNull();
    expect(matchAnswer(cabinet, 'sartre')!.distance).toBeGreaterThan(0);
  });

  it('generously reads shorthand and sloppy typing', () => {
    const k = p('t-k', 'policy', 'k', 'Name a kritik', [
      a('Capitalism', 'c'),
      a('Settler colonialism', 'u'),
      a('National security', 'r'),
      a('Baudrillard', 'd'),
      a('Afropessimism', 'v'),
      a('Psychoanalysis', 'u'),
    ]);
    expect(matchAnswer(k, 'setcol')?.answer.text).toBe('Settler colonialism');
    expect(matchAnswer(k, 'natsec')?.answer.text).toBe('National security');
    expect(matchAnswer(k, 'bodrillart')?.answer.text).toBe('Baudrillard');
    expect(matchAnswer(k, 'afropess')?.answer.text).toBe('Afropessimism');
    expect(matchAnswer(k, 'psycho')?.answer.text).toBe('Psychoanalysis');
    expect(matchAnswer(k, 'capitlsm')?.answer.text).toBe('Capitalism');
    expect(matchAnswer(k, 'feminism')).toBeNull();
    // A near guess sneaks on; one with nothing in common does not.
    expect(matchAnswer(k, 'colonialism')?.answer.text).toBe('Settler colonialism');
    expect(matchAnswer(k, 'pessimism')?.answer.text).toBe('Afropessimism');
    expect(matchAnswer(k, 'globalization')).toBeNull();
  });

  it('forgives small typos in longer answers', () => {
    expect(matchAnswer(kritik, 'Capitolism')?.answer.text).toBe('Capitalism');
    expect(matchAnswer(kritik, 'Baudrilard')?.answer.text).toBe('Baudrillard');
    expect(matchAnswer(kritik, 'Secruity')?.answer.text).toBe('Security');
    expect(matchAnswer(kritik, 'Afropessimsim')?.answer.text).toBe('Afropessimism');
  });

  it('rejects answers too far from any accepted form', () => {
    expect(matchAnswer(kritik, 'Feminism')).toBeNull();
    expect(matchAnswer(kritik, 'Capping')).toBeNull();
  });

  it('never fuzzes short answers', () => {
    // "cat" is one edit from the alias "cap", but short keys must be exact.
    expect(matchAnswer(kritik, 'cat')).toBeNull();
    expect(matchAnswer(kritik, 'ca')).toBeNull();
    expect(matchAnswer(amendments, 'Cuda')).toBeNull();
    expect(matchAnswer(kritik, '')).toBeNull();
    expect(matchAnswer(kritik, '!!!')).toBeNull();
  });

  it('treats words that name built-in object keys as plain words', () => {
    expect(normalizeAnswer('constructor')).toBe('constructor');
    expect(normalizeAnswer('toString hasOwnProperty __proto__')).toBe('tostringhasownpropertyproto');
    expect(matchAnswer(kritik, 'constructor')).toBeNull();
  });

  it('does not take a dropped prefix or suffix for a typo', () => {
    const fw = p('ld-test-fw', 'ld', 'fw', 'Name a test framework', [a('Deontology', 'c'), a('Utilitarianism', 'c'), a('Kantianism', 'd'), a('Virtue', 'u'), a('Care', 'u'), a('Rights', 'u')]);
    // Close enough to a real answer to land, as a correction.
    expect(matchAnswer(fw, 'ontology')?.answer.text).toBe('Deontology');
    expect(matchAnswer(fw, 'ontology')!.distance).toBeGreaterThan(0);
    expect(matchAnswer(fw, 'Deontolgy')?.answer.text).toBe('Deontology');
    expect(matchAnswer(fw, 'utilitarinism')?.answer.text).toBe('Utilitarianism');
    expect(matchAnswer(fw, 'utilatarinism')?.answer.text).toBe('Utilitarianism');
  });

  it('prefers an exact match over a near one', () => {
    expect(matchAnswer(amendments, 'Austria')?.answer.text).toBe('Austria');
    expect(matchAnswer(amendments, 'Australia')?.answer.text).toBe('Australia');
    expect(matchAnswer(amendments, 'Australa')?.answer.text).toBe('Australia');
  });

  it('measures adjacent swaps as one edit', () => {
    expect(editDistance('flow', 'folw')).toBe(1);
    expect(editDistance('kritik', 'kritik')).toBe(0);
    expect(editDistance('abc', 'xyz', 1)).toBeGreaterThan(1);
  });
});

/** Fake bank: `n` prompts per event, each with its own theme, every
 *  prompt answerable by "yes". */
function fakeBank(n: number): Prompt[] {
  return EVENTS.flatMap((e) =>
    Array.from({ length: n }, (_, i) =>
      p(`${e}-${i}`, e, `${e}-t${i}`, `Fake ${e} prompt ${i}`, [a('yes', 'c'), a('rare one', 'd')]),
    ),
  );
}

describe('daily selection', () => {
  const bank = fakeBank(14);

  it('numbers days from the epoch by local date', () => {
    expect(dayNumber(new Date(2026, 11, 1, 0, 0, 1))).toBe(1);
    expect(dayNumber(new Date(2026, 11, 10, 23, 59))).toBe(10);
    expect(dayNumber(new Date(2027, 0, 1, 12))).toBe(32);
  });

  it('gives the same seven prompts all day and new ones at local midnight', () => {
    const morning = dailySet(bank, new Date(2026, 11, 10, 0, 0, 0));
    const night = dailySet(bank, new Date(2026, 11, 10, 23, 59, 59));
    const next = dailySet(bank, new Date(2026, 11, 11, 0, 0, 0));
    expect(morning.prompts.map((x) => x.id)).toEqual(night.prompts.map((x) => x.id));
    expect(morning.prompts).toHaveLength(7);
    expect(next.day).toBe(morning.day + 1);
    expect(next.prompts.map((x) => x.id)).not.toEqual(morning.prompts.map((x) => x.id));
  });

  it('is deterministic and covers all four events every day', () => {
    const a1 = buildSchedule(bank);
    const a2 = buildSchedule([...bank]);
    expect(a1.map((d) => d.map((x) => x.id))).toEqual(a2.map((d) => d.map((x) => x.id)));
    expect(a1).toHaveLength(8);
    for (const day of a1) expect(new Set(day.map((x) => x.event)).size).toBe(4);
    expect(new Set(a1.flat().map((x) => x.id)).size).toBe(56);
  });

  it('loops the schedule once it runs out', () => {
    const d1 = dailySet(bank, new Date(2026, 11, 1));
    const d9 = dailySet(bank, new Date(2026, 11, 9));
    expect(d9.prompts.map((x) => x.id)).toEqual(d1.prompts.map((x) => x.id));
  });

  it('practices only on prompts already aired, never today', () => {
    const at = new Date(2026, 11, 4);
    const schedule = buildSchedule(bank);
    const aired = new Set(schedule.slice(0, 3).flat().map((x) => x.id));
    const picks = practiceSet(bank, at, seededRandom(7));
    expect(picks).toHaveLength(7);
    for (const x of picks) expect(aired.has(x.id)).toBe(true);
  });

  it('fills practice from other days on day one', () => {
    const at = new Date(2026, 11, 1);
    const today = new Set(dailySet(bank, at).prompts.map((x) => x.id));
    const picks = practiceSet(bank, at, seededRandom(3));
    expect(picks).toHaveLength(7);
    for (const x of picks) expect(today.has(x.id)).toBe(false);
  });
});

describe('scoring', () => {
  it('scores by rarity and gives 0 for wrong, blank or timed-out answers', () => {
    expect(scoreAnswer(kritik, 'cap').points).toBe(10);
    expect(scoreAnswer(kritik, 'setcol').points).toBe(30);
    expect(scoreAnswer(kritik, 'afropessimism').points).toBe(60);
    expect(scoreAnswer(kritik, 'Baudrillard')).toMatchObject({ points: 85, rarity: 'deep', answer: 'Baudrillard' });
    expect(scoreAnswer(kritik, 'dromology')).toMatchObject({ points: 100, rarity: 'vault', answer: 'Virilio' });
    expect(scoreAnswer(kritik, 'nope')).toMatchObject({ points: 0, rarity: null, answer: null });
    expect(scoreAnswer(kritik, '   ')).toMatchObject({ points: 0, guess: '' });
    expect(scoreAnswer(kritik, '', { timedOut: true })).toMatchObject({ points: 0, timedOut: true });
  });

  it('takes rarity from the provider', () => {
    const flat: RarityProvider = { rarityOf: () => 'rare' };
    expect(scoreAnswer(kritik, 'cap', { provider: flat })).toMatchObject({ rarity: 'rare', points: 60 });
  });
});

class MemoryKV implements KeyValue {
  data = new Map<string, string>();
  getItem(k: string): string | null {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.data.set(k, v);
  }
}

const hit = (id: string, points = 10): PromptResult => ({ promptId: id, guess: 'x', answer: 'x', rarity: 'common', points });

function playDay(store: FlowStore, day: number): void {
  for (let i = 0; i < 7; i++) store.record(day, i, hit(`p${i}`), 7);
}

describe('FlowStore', () => {
  it('locks a day once its game is finished, and survives a reload', () => {
    const kv = new MemoryKV();
    const store = new FlowStore(kv);
    expect(store.isComplete(5)).toBe(false);
    playDay(store, 5);
    expect(store.isComplete(5)).toBe(true);
    // A replay attempt cannot overwrite the saved score.
    store.record(5, 0, hit('p0', 100), 7);
    store.record(5, 7, hit('p7', 100), 7);
    const reloaded = new FlowStore(kv);
    expect(reloaded.isComplete(5)).toBe(true);
    expect(totalPoints(reloaded.day(5)!.results)).toBe(70);
  });

  it('keeps a half-played day open for resuming, in order', () => {
    const store = new FlowStore(new MemoryKV());
    store.record(9, 0, hit('a'), 7);
    store.record(9, 2, hit('skipped'), 7);
    expect(store.day(9)!.results.map((r) => r.promptId)).toEqual(['a']);
    expect(store.isComplete(9)).toBe(false);
  });

  it('turns a prompt left on screen (reload, quit) into a timed-out miss', () => {
    const kv = new MemoryKV();
    const store = new FlowStore(kv);
    store.record(4, 0, hit('a'), 7);
    store.markShown(4, 1);
    const after = new FlowStore(kv);
    const miss = (i: number): PromptResult => ({ promptId: `p${i}`, guess: '', answer: null, rarity: null, points: 0, timedOut: true });
    const settled = after.settleShown(4, miss, 7)!;
    expect(settled.results.map((r) => r.promptId)).toEqual(['a', 'p1']);
    expect(settled.shown).toBeUndefined();
    // Settling again changes nothing.
    expect(after.settleShown(4, miss, 7)!.results).toHaveLength(2);
  });

  it('does not let two windows overwrite each other', () => {
    const kv = new MemoryKV();
    const a1 = new FlowStore(kv);
    const b1 = new FlowStore(kv);
    b1.record(8, 0, { ...hit('first'), points: 0 }, 7);
    const standing = a1.record(8, 0, hit('second', 100), 7);
    expect(standing.results.map((r) => r.promptId)).toEqual(['first']);
    expect(new FlowStore(kv).day(8)!.results).toHaveLength(1);
  });

  it('remembers the how-to and shrugs off bad storage', () => {
    const kv = new MemoryKV();
    new FlowStore(kv).markHowToSeen();
    expect(new FlowStore(kv).seenHowTo).toBe(true);
    kv.setItem(STORE_KEY, '{not json');
    expect(new FlowStore(kv).seenHowTo).toBe(false);
    const broken: KeyValue = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('full');
      },
    };
    const s = new FlowStore(broken);
    playDay(s, 1);
    expect(s.isComplete(1)).toBe(true);
  });

  it('counts the streak through today, or through yesterday before today is played', () => {
    const store = new FlowStore(new MemoryKV());
    playDay(store, 3);
    playDay(store, 4);
    playDay(store, 5);
    expect(store.streak(5)).toBe(3);
    expect(store.streak(6)).toBe(3);
    expect(store.streak(7)).toBe(0);
    store.record(6, 0, hit('a'), 7);
    expect(store.streak(6)).toBe(3);
  });
});

describe('shareText', () => {
  it('shows the day, score, a rarity grid and the streak, but no answers', () => {
    const results: PromptResult[] = [
      { promptId: 'a', guess: 'cap', answer: 'Capitalism', rarity: 'common', points: 10 },
      { promptId: 'b', guess: 'nope', answer: null, rarity: null, points: 0 },
      { promptId: 'c', guess: 'baud', answer: 'Baudrillard', rarity: 'deep', points: 75 },
      { promptId: 'd', guess: 'x', answer: 'X', rarity: 'uncommon', points: 25 },
      { promptId: 'e', guess: 'y', answer: 'Y', rarity: 'rare', points: 50 },
      { promptId: 'f', guess: '', answer: null, rarity: null, points: 0, timedOut: true },
      { promptId: 'g', guess: 'z', answer: 'Z', rarity: 'vault', points: 100 },
    ];
    const text = shareText(10, results, 4);
    expect(text).toBe('Debatillion #10  260/700\n⬜⬛\u{1F7EA}\u{1F7E9}\u{1F7E6}⬛\u{1F7E8}\nStreak: 4 days');
    expect(text).not.toMatch(/Capitalism|Baudrillard|cap/i);
    expect(shareText(1, results, 1)).not.toContain('Streak');
  });
});

describe('pixel art', () => {
  it('draws the buddy and one icon per tier as SVG sprites of the right size', async () => {
    const art = await import('../../src/game/flowillion/pixel-art.js');
    const view = (url: string): string => /viewBox%3D%22(0%200%20\d+%20\d+)%22/.exec(url)?.[1]?.replace(/%20/g, ' ') ?? '';
    expect(view(art.BUDDY)).toBe('0 0 32 32');
    expect(view(art.BUDDY_GOLD)).toBe('0 0 32 32');
    expect(art.BUDDY).not.toBe(art.BUDDY_GOLD);
    for (const url of Object.values(art.TIER_ICONS)) {
      expect(url.startsWith('data:image/svg+xml,')).toBe(true);
      expect(view(url)).toBe('0 0 24 24');
    }
    expect(new Set(Object.values(art.TIER_ICONS)).size).toBe(5);
  });
});