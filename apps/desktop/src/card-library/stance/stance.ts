/**
 * The card library's "for my argument" filter, service side: the NLI model
 * (downloaded once on request, sha256-checked, see model.ts) run in a
 * worker thread, and the rule that turns its scores into an order.
 *
 * Premise = the card's tag, hypothesis = what the user typed. A card whose
 * tag entails the claim argues for it and ranks first; one whose tag
 * contradicts it argues against and is hidden unless the user asks to see
 * those too; the rest keep their keyword-and-quality order.
 */

import { Worker } from 'node:worker_threads';
import * as path from 'node:path';
import { ensureModel, modelInstalled, type FetchLike } from '../../evidence-index/semantic/download.js';
import { modelDir } from '../../evidence-index/semantic/model-spec.js';
import type { CardLibraryStanceStatus } from '../../../../../src/editor/card-library-protocol.js';
import type { NliScore } from './nli.js';
import { STANCE_MODEL, STANCE_MODEL_BYTES } from './model.js';
import { contentTokens, stemToken } from '../rank.js';

export type Stance = 'for' | 'neutral' | 'against';

/** Entailment above this (and the top label) argues for the claim;
 *  contradiction above this (and the top label) argues against it. */
export const ENTAIL_MIN = 0.5;
export const CONTRADICT_MIN = 0.5;

/**
 * `onClaim`: the tag is about the claim itself (it has every content word
 * of the claim, or nearly every word of a long one). Measured on OpenEv
 * 2025, the model also scores "Arctic war causes extinction" or "Pandemics
 * cause extinction" as contradicting "nuclear war causes extinction": a
 * different cause, not a card against the claim. So a contradiction only
 * counts as "against" when the tag is about the same thing.
 */
export function stanceOf(s: NliScore, onClaim = true): Stance {
  if (s.entail >= ENTAIL_MIN && s.entail >= s.contradict && s.entail >= s.neutral) return 'for';
  if (onClaim && s.contradict >= CONTRADICT_MIN && s.contradict >= s.entail && s.contradict >= s.neutral) return 'against';
  return 'neutral';
}

/** Does the tag carry the claim's content words (stems, any form)? */
export function tagOnClaim(tag: string, claim: string): boolean {
  const want = [...new Set(contentTokens(claim).map(stemToken))];
  if (want.length === 0) return false;
  const have = tag.toLowerCase();
  const got = want.filter((w) => have.includes(w)).length;
  return want.length <= 4 ? got === want.length : got / want.length >= 0.8;
}

/**
 * The scored head of a result list in its new order: cards arguing for the
 * claim first (most confident first), then the rest in their old order;
 * cards arguing against are dropped (or put last when `against`).
 * `onClaim[i]` (default true): see stanceOf.
 */
export function orderByStance<T>(
  items: readonly T[],
  scores: readonly NliScore[],
  against: boolean,
  onClaim?: readonly boolean[],
): Array<{ item: T; stance: Stance }> {
  const rows = items.map((item, i) => ({ item, i, s: scores[i]!, stance: stanceOf(scores[i]!, onClaim?.[i] ?? true) }));
  const pro = rows.filter((r) => r.stance === 'for').sort((a, b) => b.s.entail - a.s.entail || a.i - b.i);
  const mid = rows.filter((r) => r.stance === 'neutral');
  const con = rows.filter((r) => r.stance === 'against');
  return [...pro, ...mid, ...(against ? con : [])].map((r) => ({ item: r.item, stance: r.stance }));
}

export interface StanceScorer {
  status(): Promise<CardLibraryStanceStatus>;
  /** Start the one-time download (resolves when it is done or failed). */
  download(): Promise<void>;
  /** Null when the model is not installed. */
  score(pairs: ReadonlyArray<{ premise: string; hypothesis: string }>): Promise<NliScore[] | null>;
  close(): Promise<void>;
}

export interface StanceScorerOptions {
  dataDir: string;
  /** dist/semantic/stance-worker.cjs (asar-unpacked); wasm beside it. */
  workerPath: string;
  wasmDir: string;
  fetch: FetchLike;
  threads?: number;
}

export function createStanceScorer(o: StanceScorerOptions): StanceScorer {
  let downloading: Promise<void> | null = null;
  let got = 0;
  let total = STANCE_MODEL_BYTES;
  let lastError = '';
  let worker: Worker | null = null;
  let ready: Promise<Worker> | null = null;
  let nextId = 1;
  const waiting = new Map<number, { resolve: (s: NliScore[]) => void; reject: (e: Error) => void }>();

  function start(): Promise<Worker> {
    if (ready) return ready;
    const dir = modelDir(o.dataDir, STANCE_MODEL);
    ready = new Promise<Worker>((resolve, reject) => {
      const w = new Worker(o.workerPath, {
        workerData: {
          modelPath: path.join(dir, STANCE_MODEL.model.name),
          tokenizerPath: path.join(dir, STANCE_MODEL.vocab.name),
          wasmDir: o.wasmDir,
          threads: o.threads ?? 2,
        },
        resourceLimits: { maxOldGenerationSizeMb: 1024 },
      });
      w.on('message', (m: { type?: string; error?: string; id?: number; ok?: boolean; scores?: NliScore[] }) => {
        if (m?.type === 'ready') return resolve(w);
        if (m?.type === 'fatal') return reject(new Error(m.error ?? 'stance model failed to load'));
        const p = typeof m?.id === 'number' ? waiting.get(m.id) : undefined;
        if (!p) return;
        waiting.delete(m.id!);
        if (m.ok && m.scores) p.resolve(m.scores);
        else p.reject(new Error(m.error ?? 'stance scoring failed'));
      });
      const fail = (err: Error): void => {
        reject(err);
        for (const p of waiting.values()) p.reject(err);
        waiting.clear();
        worker = null;
        ready = null;
      };
      w.on('error', fail);
      w.on('exit', () => fail(new Error('stance worker exited')));
      worker = w;
    });
    return ready;
  }

  return {
    async status() {
      const installed = !downloading && (await modelInstalled(o.dataDir, STANCE_MODEL).catch(() => false));
      return {
        installed,
        downloading: !!downloading,
        got,
        total,
        bytes: STANCE_MODEL_BYTES,
        ...(lastError ? { error: lastError } : {}),
      };
    },
    download() {
      downloading ??= ensureModel(o.dataDir, STANCE_MODEL, o.fetch, (p) => {
        got = p.received;
        total = p.total;
      })
        .then(() => {
          lastError = '';
        })
        .catch((err: unknown) => {
          lastError = err instanceof Error ? err.message : String(err);
        })
        .finally(() => {
          downloading = null;
        });
      return downloading;
    },
    async score(pairs) {
      if (downloading || !(await modelInstalled(o.dataDir, STANCE_MODEL).catch(() => false))) return null;
      const w = await start();
      const id = nextId++;
      return new Promise<NliScore[]>((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        w.postMessage({ id, pairs: pairs.map((p) => ({ premise: p.premise, hypothesis: p.hypothesis })) });
      });
    },
    async close() {
      await worker?.terminate().catch(() => 0);
      worker = null;
      ready = null;
    },
  };
}
