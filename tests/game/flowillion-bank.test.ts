/**
 * Validates the real Flowillion question bank: shape, answer keys,
 * rarity spread, event balance and the daily schedule built from it.
 * (The other Flowillion tests use fake prompts.)
 */
import { describe, expect, it } from 'vitest';
import { BANK, withReversedTiers } from '../../src/game/flowillion/bank.js';
import { CONGRESS_PROMPTS } from '../../src/game/flowillion/bank-congress.js';
import { LD_PROMPTS } from '../../src/game/flowillion/bank-ld.js';
import { PF_PROMPTS } from '../../src/game/flowillion/bank-pf.js';
import { POLICY_PROMPTS } from '../../src/game/flowillion/bank-policy.js';
import { balancedDays, PROMPTS_PER_DAY, THEME_GAP_DAYS, scheduleFor } from '../../src/game/flowillion/daily.js';
import { answerKeys, matchAnswer, normalizeAnswer } from '../../src/game/flowillion/match.js';
import { EVENTS, RARITIES, type DebateEvent, type Prompt } from '../../src/game/flowillion/types.js';

const FILES: [DebateEvent, string, Prompt[]][] = [
  ['policy', 'pol-', POLICY_PROMPTS],
  ['ld', 'ld-', LD_PROMPTS],
  ['pf', 'pf-', PF_PROMPTS],
  ['congress', 'con-', CONGRESS_PROMPTS],
];

function problemsIn(p: Prompt): string[] {
  const out: string[] = [];
  if (p.answers.length < 6) out.push(`${p.id}: only ${p.answers.length} answers`);
  if (p.answers.length > 600) out.push(`${p.id}: ${p.answers.length} answers (max 600)`);
  const vaults = p.answers.filter((a) => a.rarity === 'vault').length;
  if (vaults !== 1) out.push(`${p.id}: ${vaults} Vault Finds (want exactly 1)`);
  if (!p.answers.some((a) => a.rarity === 'common')) out.push(`${p.id}: no Stock answer`);
  if (!p.text.trim() || !p.theme.trim()) out.push(`${p.id}: empty text or theme`);
  const owner = new Map<string, string>();
  for (const a of p.answers) {
    if (!a.text.trim()) out.push(`${p.id}: blank answer`);
    if (normalizeAnswer(a.text).length === 0) out.push(`${p.id}: "${a.text}" normalizes to nothing`);
    for (const key of answerKeys(a)) {
      const prev = owner.get(key);
      if (prev && prev !== a.text) out.push(`${p.id}: "${a.text}" and "${prev}" share the key "${key}"`);
      owner.set(key, a.text);
    }
    // Every answer must match itself (its own text through the matcher).
    const self = matchAnswer(p, a.text);
    if (self?.answer !== a) out.push(`${p.id}: "${a.text}" matches ${self ? `"${self.answer.text}"` : 'nothing'}`);
    for (const alias of a.aliases) {
      const hit = matchAnswer(p, alias);
      if (hit?.answer !== a) out.push(`${p.id}: alias "${alias}" of "${a.text}" matches ${hit ? `"${hit.answer.text}"` : 'nothing'}`);
    }
  }
  return out;
}

describe('Flowillion bank', () => {
  it('has at least 60 days of prompts', () => {
    expect(BANK.length).toBeGreaterThanOrEqual(420);
  });

  it('files each prompt under its own event with a matching id prefix', () => {
    const bad: string[] = [];
    for (const [event, prefix, prompts] of FILES) {
      for (const p of prompts) if (p.event !== event || !p.id.startsWith(prefix)) bad.push(p.id);
    }
    expect(bad).toEqual([]);
  });

  it('includes the big bank from data/flowillion-bank-xl', () => {
    const xl = BANK.filter((p) => p.id.startsWith('xl-'));
    expect(xl.length).toBeGreaterThan(350);
    console.log(`BANK ${BANK.length} prompts (${xl.length} from the big bank), ${BANK.reduce((n, p) => n + p.answers.length, 0)} answers`);
  });

  it('uses every rarity tier in every prompt', () => {
    const missing = BANK.filter((p) => RARITIES.some((r) => !p.answers.some((a) => a.rarity === r))).map((p) => p.id);
    expect(missing).toEqual([]);
  });

  it('turns the tiers around for Noillitabed: the most common answer becomes the One in a Debatillion', () => {
    const p = BANK.find((x) => x.id === 'xl-policy-args-kritik') ?? BANK[0]!;
    const flipped = withReversedTiers(p);
    const count = (q: Prompt, r: string): number => q.answers.filter((a) => a.rarity === r).length;
    for (const r of RARITIES) expect(count(flipped, r), r).toBe(count(p, r));
    expect(count(flipped, 'vault')).toBe(1);
    // The first Stock answer (most said) is the new Vault Find; the old one is now Stock.
    const firstStock = p.answers.find((a) => a.rarity === 'common')!;
    const oldVault = p.answers.find((a) => a.rarity === 'vault')!;
    expect(flipped.answers.find((a) => a.text === firstStock.text)!.rarity).toBe('vault');
    expect(flipped.answers.find((a) => a.text === oldVault.text)!.rarity).toBe('common');
  });

  it('keeps the four hand-written event files the same size', () => {
    const counts = FILES.map(([, , prompts]) => prompts.length);
    expect(Math.max(...counts) - Math.min(...counts), counts.join(' / ')).toBe(0);
  });

  it('uses unique ids and unique prompt texts', () => {
    const ids = BANK.map((p) => p.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    const texts = BANK.map((p) => normalizeAnswer(p.text));
    expect(BANK.filter((_, i) => texts.indexOf(texts[i]!) !== i).map((p) => p.id)).toEqual([]);
  });

  it('gives every prompt 6 to 600 answers, a Stock answer and exactly one Vault Find, with no shared keys', () => {
    expect(BANK.flatMap(problemsIn)).toEqual([]);
  });

  it('lays out days of seven with mixed events and no theme twice within the gap', () => {
    const schedule = scheduleFor(BANK);
    expect(schedule.length).toBeGreaterThanOrEqual(60);
    const problems: string[] = [];
    const mixed = balancedDays(BANK);
    schedule.forEach((day, d) => {
      if (day.length !== PROMPTS_PER_DAY) problems.push(`day ${d + 1}: ${day.length} prompts`);
      // Past the balanced days, the bigger events' leftovers mix as they can.
      if (d >= mixed) return;
      if (new Set(day.map((p) => p.event)).size < 4) problems.push(`day ${d + 1}: not all four events`);
      const window = schedule.slice(Math.max(0, d - THEME_GAP_DAYS), d).flat();
      for (const [i, p] of day.entries()) {
        if (day.slice(0, i).some((q) => q.theme === p.theme)) problems.push(`day ${d + 1}: theme ${p.theme} twice`);
        const near = window.find((q) => q.theme === p.theme);
        if (near) problems.push(`day ${d + 1}: ${p.id} repeats theme ${p.theme} of ${near.id}`);
      }
    });
    expect(problems).toEqual([]);
    const used = schedule.flat().map((p) => p.id);
    expect(new Set(used).size).toBe(used.length);
  });
});
