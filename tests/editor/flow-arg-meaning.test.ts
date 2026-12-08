/**
 * Argument recognition by meaning, with fake vectors (no model): the
 * library/entry plumbing (ArgMeaning), the per-pattern cosine, and how the
 * matcher combines meaning with keywords. The real-model measurement is
 * in arg-meaning-model.test.ts (skipped without the model).
 */
import { describe, expect, it, vi } from 'vitest';
import type { ArgPattern } from '../../src/editor/flow/arg-library/types.js';
import { ARG_SHOW_THRESHOLD, buildArgIndex, matchArguments } from '../../src/editor/flow/flow-arg-match.js';
import {
  ArgMeaning,
  argMeaningQuery,
  argMeaningScores,
  argMeaningTexts,
  argTextsHash,
  type ArgEmbedSource,
} from '../../src/editor/flow/flow-arg-meaning.js';

const P = (id: string, family: ArgPattern['family'], triggers: string[], examples: string[]): ArgPattern => ({
  id,
  name: id,
  family,
  side: 'either',
  summary: `${id} summary`,
  sheetHints: [],
  triggers,
  examples,
  answers: [{ text: 'answer' }],
});

const LIB = [
  P('t-limits', 'topicality', ['limits'], ['limits - explodes the topic']),
  P('k-alt-fails', 'kritik', ['alt fails'], ['alt fails - no mechanism']),
];
const index = buildArgIndex(LIB, { aliases: {} });

/** Unit vector along axis i (dim 4). */
const axis = (i: number, w = 1): Float32Array => {
  const v = new Float32Array(4);
  v[i] = w;
  return v;
};

describe('meaning texts and scores', () => {
  it('lists name, summary and examples per pattern, and hashes them stably', () => {
    const { texts, owner } = argMeaningTexts(index);
    expect(texts).toEqual(['t-limits', 't-limits summary', 'limits - explodes the topic', 'k-alt-fails', 'k-alt-fails summary', 'alt fails - no mechanism']);
    expect(owner).toEqual([0, 0, 0, 1, 1, 1]);
    expect(argTextsHash(texts)).toBe(argTextsHash([...texts]));
    expect(argTextsHash(texts)).not.toBe(argTextsHash(texts.slice(1)));
  });

  it('embeds the entry without its card cite', () => {
    expect(argMeaningQuery('Alt fails – Smith 19')).toBe('Alt fails');
  });

  it('keeps the best cosine per pattern, above the floor', () => {
    const lib = { model: 'm', vectors: [axis(0), axis(1, 0.6), axis(2), axis(3)], owner: [0, 0, 1, 1] };
    const s = argMeaningScores(index, lib, axis(0), 0.3);
    expect(s.get('t-limits')).toBeCloseTo(1);
    expect(s.has('k-alt-fails')).toBe(false);
  });
});

function fakeSource(opts: { entry?: Float32Array; model?: string; fail?: boolean; delayMs?: number } = {}) {
  const calls: Array<{ texts: string[]; prio?: 0 | 1; cache?: string }> = [];
  const source: ArgEmbedSource = {
    async embed(params) {
      calls.push(params);
      if (opts.fail) throw new Error('down');
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (params.prio === 1) return { model: opts.model ?? 'm', dim: 4, vectors: [opts.entry ?? axis(2)] };
      // Library: limits texts on axis 0, alt-fails texts on axis 2.
      return { model: 'm', dim: 4, vectors: params.texts.map((_t, i) => (i < 3 ? axis(0) : axis(2))) };
    },
  };
  return { source, calls };
}

describe('ArgMeaning', () => {
  it('embeds the library once (cached by hash) and each entry at high priority', async () => {
    const { source, calls } = fakeSource();
    const m = new ArgMeaning(index, () => source);
    const s = await m.scores('the alternative never says how');
    expect(s!.get('k-alt-fails')).toBeCloseTo(1);
    expect(calls[0]!.cache).toMatch(/^arg-lib-[0-9a-f]{8}$/);
    expect(calls[0]!.prio).toBe(0);
    expect(calls[1]).toMatchObject({ texts: ['the alternative never says how'], prio: 1 });
    await m.scores('another entry');
    expect(calls.filter((c) => c.cache)).toHaveLength(1);
    // Cached per text: peek is synchronous.
    expect(m.peek('the alternative never says how')!.get('k-alt-fails')).toBeCloseTo(1);
    expect(m.peek('never asked')).toBeUndefined();
  });

  it('resolves null, never throws: no source, failing source, other model, timeout', async () => {
    expect(await new ArgMeaning(index, () => null).scores('x')).toBeNull();
    expect(await new ArgMeaning(index, () => fakeSource({ fail: true }).source).scores('x')).toBeNull();
    expect(await new ArgMeaning(index, () => fakeSource({ model: 'other' }).source).scores('x')).toBeNull();
    vi.useFakeTimers();
    try {
      const m = new ArgMeaning(index, () => fakeSource({ delayMs: 5000 }).source, { timeoutMs: 100 });
      const p = m.scores('slow entry');
      await vi.advanceTimersByTimeAsync(6000);
      expect(await p).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('matcher with meaning', () => {
  it('without meaning nothing changes; with it, a keyword match gains a little', () => {
    const ctx = { text: 'limits', sheetName: 'T', side: 'neg' as const };
    const plain = matchArguments(index, ctx, { minConfidence: 0 })[0]!;
    const same = matchArguments(index, ctx, { minConfidence: 0, meaning: new Map([['t-limits', 0.5]]) })[0]!;
    const close = matchArguments(index, ctx, { minConfidence: 0, meaning: new Map([['t-limits', 0.95]]) })[0]!;
    expect(same.confidence).toBeCloseTo(plain.confidence);
    expect(close.confidence).toBeGreaterThan(plain.confidence);
  });

  it('meaning alone ranks a pattern for the answer list but never shows a chip', () => {
    const ctx = { text: 'the alternative never explains how anything changes', sheetName: 'Cap K', side: 'aff' as const };
    expect(matchArguments(index, ctx)).toEqual([]);
    const ranked = matchArguments(index, ctx, { minConfidence: 0, meaning: new Map([['k-alt-fails', 0.9]]) });
    expect(ranked[0]!.pattern.id).toBe('k-alt-fails');
    expect(ranked[0]!.confidence).toBeLessThan(ARG_SHOW_THRESHOLD);
  });
});
