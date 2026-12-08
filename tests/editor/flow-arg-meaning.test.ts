/**
 * Argument recognition by meaning, with fake vectors (no model): the
 * library/entry plumbing (ArgMeaning), the per-pattern cosine, and how the
 * matcher combines meaning with keywords. The real-model measurement is
 * in arg-meaning-model.test.ts (skipped without the model).
 */
import { describe, expect, it, vi } from 'vitest';
import type { ArgPattern } from '../../src/editor/flow/arg-library/types.js';
import { ARG_LIBRARY } from '../../src/editor/flow/arg-library/index.js';
import { EMBED_MAX_CHARS, EMBED_MAX_TEXTS } from '../../src/editor/evidence-index-protocol.js';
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

  it('the real library fits one embed request (the service refuses more)', () => {
    const { texts } = argMeaningTexts(buildArgIndex(ARG_LIBRARY));
    expect(texts.length).toBeGreaterThan(100);
    // Room to grow, but a warning sign long before the hard cap.
    expect(texts.length).toBeLessThan(EMBED_MAX_TEXTS * 0.75);
    expect(texts.filter((t) => t.length > EMBED_MAX_CHARS)).toEqual([]);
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

  /** Library always works; entries follow `state`. */
  function switchable(state: { entry: 'ok' | 'null' | 'hang'; model: string }) {
    let entryCalls = 0;
    const source: ArgEmbedSource = {
      async embed(params) {
        if (params.prio !== 1) {
          return { model: state.model, dim: 4, vectors: params.texts.map((_t, i) => (i < 3 ? axis(0) : axis(2))) };
        }
        entryCalls += 1;
        if (state.entry === 'null') return null;
        if (state.entry === 'hang') return new Promise(() => {});
        return { model: state.model, dim: 4, vectors: [axis(2)] };
      },
    };
    return { source, entryCalls: () => entryCalls };
  }

  it('keeps one entry embed in flight and backs off after a failure', async () => {
    vi.useFakeTimers();
    try {
      const state = { entry: 'hang' as 'ok' | 'null' | 'hang', model: 'm' };
      const { source, entryCalls } = switchable(state);
      const m = new ArgMeaning(index, () => source, { timeoutMs: 100, retryAfterMs: 10_000 });
      // Refreshes while one entry hangs: no pile-up in the service.
      const first = m.scores('entry one');
      const same = m.scores('entry one');
      const other = m.scores('entry two');
      expect(await other).toBeNull();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(entryCalls()).toBe(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(await first).toBeNull();
      expect(await same).toBeNull();
      // The timed-out entry is not asked again for 10 s.
      state.entry = 'ok';
      expect(await m.scores('entry one')).toBeNull();
      expect(entryCalls()).toBe(1);
      // A null answer backs off too.
      state.entry = 'null';
      expect(await m.scores('entry two')).toBeNull();
      expect(await m.scores('entry two')).toBeNull();
      expect(entryCalls()).toBe(2);
      // After the back-off it is tried again.
      state.entry = 'ok';
      await vi.advanceTimersByTimeAsync(10_001);
      expect((await m.scores('entry one'))!.get('k-alt-fails')).toBeCloseTo(1);
      expect(entryCalls()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops cached scores when the model changes', async () => {
    const state = { entry: 'ok' as const, model: 'm' };
    const { source } = switchable(state);
    const m = new ArgMeaning(index, () => source);
    expect(await m.scores('entry one')).not.toBeNull();
    expect(m.peek('entry one')).toBeTruthy();
    state.model = 'm2';
    // Library still from 'm'; the entry now comes from 'm2'.
    expect(await m.scores('entry two')).toBeNull();
    expect(m.peek('entry one')).toBeUndefined();
    // Next time the library is embedded again with the new model.
    expect((await m.scores('entry one'))!.get('k-alt-fails')).toBeCloseTo(1);
  });

  it('returns nothing, cached or new, while Meaning search is off', async () => {
    let on = true;
    const { source, calls } = fakeSource();
    const m = new ArgMeaning(index, () => source, { active: () => on });
    expect(await m.scores('entry one')).not.toBeNull();
    on = false;
    expect(m.peek('entry one')).toBeUndefined();
    expect(await m.scores('entry one')).toBeNull();
    const before = calls.length;
    expect(await m.scores('entry two')).toBeNull();
    expect(calls.length).toBe(before);
    on = true;
    expect(m.peek('entry one')).toBeUndefined(); // cleared, not just hidden
    expect(await m.scores('entry one')).not.toBeNull();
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
