/**
 * Argument recognition by meaning: the Meaning-search model (in the
 * desktop evidence service) embeds each library pattern's short texts
 * once and each Flow entry on demand; the matcher (flow-arg-match.ts)
 * adds the best cosine per pattern to its keyword score.
 *
 * Everything here is optional and asynchronous. With Meaning search off,
 * the model not ready, an older service, or a slow answer, scores are
 * null and the keyword match stands alone.
 */
import type { ArgIndex } from './flow-arg-match.js';
import { stripCite } from './flow-arg-match.js';

/** What the evidence client offers (EvidenceIndexClient.embed). */
export interface ArgEmbedSource {
  embed(params: { texts: string[]; prio?: 0 | 1; cache?: string }): Promise<{
    model: string;
    dim: number;
    vectors: Float32Array[];
  } | null>;
}

/** Short texts that stand for each pattern: its name and every example
 *  entry (library and aliases). owner[i] is the pattern of texts[i]. */
export function argMeaningTexts(index: ArgIndex): { texts: string[]; owner: number[] } {
  const texts: string[] = [];
  const owner: number[] = [];
  index.patterns.forEach((pattern, p) => {
    const seen = new Set<string>();
    for (const text of [pattern.name, pattern.summary, ...(index.examples[p] ?? [])]) {
      const t = text.trim().toLowerCase();
      if (!t || seen.has(t)) continue;
      seen.add(t);
      texts.push(t);
      owner.push(p);
    }
  });
  return { texts, owner };
}

/** FNV-1a over the texts: names the on-disk vector cache. */
export function argTextsHash(texts: readonly string[]): string {
  let h = 0x811c9dc5;
  for (const text of texts) {
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    h ^= 0x0a;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** The text embedded for an entry: without its card cite. */
export function argMeaningQuery(text: string): string {
  return stripCite(text).trim().slice(0, 300);
}

export interface ArgLibraryVectors {
  model: string;
  vectors: readonly Float32Array[];
  owner: readonly number[];
}

/** Best cosine per pattern id (vectors are L2-normalised). Only patterns
 *  at or above `floor` are kept. */
export function argMeaningScores(
  index: ArgIndex,
  lib: ArgLibraryVectors,
  entry: Float32Array,
  floor = 0.3,
): Map<string, number> {
  const best = new Float32Array(index.patterns.length).fill(-1);
  for (let i = 0; i < lib.vectors.length; i += 1) {
    const v = lib.vectors[i]!;
    let dot = 0;
    const n = Math.min(v.length, entry.length);
    for (let k = 0; k < n; k += 1) dot += v[k]! * entry[k]!;
    const p = lib.owner[i]!;
    if (dot > best[p]!) best[p] = dot;
  }
  const out = new Map<string, number>();
  best.forEach((cos, p) => {
    if (cos >= floor) out.set(index.patterns[p]!.id, cos);
  });
  return out;
}

export interface ArgMeaningOptions {
  /** Longest wait for one entry's vector (ms). */
  timeoutMs?: number;
  /** False while Meaning search is off: no scores, cached or new. */
  active?: () => boolean;
  /** After a failed or timed-out entry, do not ask again for this long. */
  retryAfterMs?: number;
}

/**
 * Meaning scores for entries, cached. The library is embedded once per
 * model (and kept on disk by the service under a hash of its texts).
 * Every failure resolves to null; nothing here ever throws or blocks.
 */
export class ArgMeaning {
  private lib: ArgLibraryVectors | null = null;
  private libPending: Promise<ArgLibraryVectors | null> | null = null;
  private libFailedAt = 0;
  private readonly cache = new Map<string, Map<string, number> | null>();
  private readonly timeoutMs: number;
  private readonly retryAfterMs: number;
  private readonly active: () => boolean;
  /** Entries whose embed failed or timed out -> when to try again. */
  private readonly failedUntil = new Map<string, number>();
  /** The one entry embed in flight (others wait for a later refresh). */
  private inflight: { query: string; promise: Promise<Map<string, number> | null> } | null = null;

  constructor(
    private readonly index: ArgIndex,
    private readonly source: () => Promise<ArgEmbedSource | null> | ArgEmbedSource | null,
    options: ArgMeaningOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 1500;
    this.retryAfterMs = options.retryAfterMs ?? 10_000;
    this.active = options.active ?? (() => true);
  }

  /** Forget every vector and score (Meaning search off, model changed). */
  reset(): void {
    this.lib = null;
    this.cache.clear();
    this.failedUntil.clear();
  }

  private isActive(): boolean {
    if (this.active()) return true;
    if (this.lib || this.cache.size > 0) this.reset();
    return false;
  }

  /** Scores already known for this text (sync; ghost text uses it). */
  peek(text: string): Map<string, number> | null | undefined {
    if (!this.isActive()) return undefined;
    return this.cache.get(argMeaningQuery(text));
  }

  /** Scores for an entry, or null (off, no model, timeout, error). */
  async scores(text: string): Promise<Map<string, number> | null> {
    if (!this.isActive()) return null;
    const query = argMeaningQuery(text);
    if (!query) return null;
    if (this.cache.has(query)) return this.cache.get(query) ?? null;
    if ((this.failedUntil.get(query) ?? 0) > Date.now()) return null;
    if (this.inflight) return this.inflight.query === query ? this.inflight.promise : null;
    const promise = this.fetchScores(query).finally(() => {
      if (this.inflight?.promise === promise) this.inflight = null;
    });
    this.inflight = { query, promise };
    return promise;
  }

  private async fetchScores(query: string): Promise<Map<string, number> | null> {
    const fail = (): null => {
      if (this.failedUntil.size > 200) this.failedUntil.clear();
      this.failedUntil.set(query, Date.now() + this.retryAfterMs);
      return null;
    };
    const source = await Promise.resolve(this.source()).catch(() => null);
    if (!source) return null;
    const lib = await this.library(source);
    if (!lib) return null;
    const res = await withTimeout(source.embed({ texts: [query], prio: 1 }).catch(() => null), this.timeoutMs);
    if (res && res.model !== lib.model) {
      // A different model now: drop everything from the old one.
      this.reset();
      return null;
    }
    const vec = res?.vectors[0];
    if (!vec) return fail();
    if (!this.active() || this.lib !== lib) return null; // turned off or reset meanwhile
    const scores = argMeaningScores(this.index, lib, vec);
    if (this.cache.size > 500) this.cache.clear();
    this.cache.set(query, scores);
    return scores;
  }

  private library(source: ArgEmbedSource): Promise<ArgLibraryVectors | null> {
    if (this.lib) return Promise.resolve(this.lib);
    // After a failure (model still loading), retry at most every 20 s.
    if (!this.libPending && Date.now() - this.libFailedAt < 20_000) return Promise.resolve(null);
    this.libPending ??= (async () => {
      const { texts, owner } = argMeaningTexts(this.index);
      const res = await source.embed({ texts, prio: 0, cache: `arg-lib-${argTextsHash(texts)}` }).catch(() => null);
      if (!res || res.vectors.length !== texts.length) {
        this.libFailedAt = Date.now();
        return null;
      }
      this.lib = { model: res.model, vectors: res.vectors, owner };
      return this.lib;
    })().finally(() => {
      this.libPending = null;
    });
    return this.libPending;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}
