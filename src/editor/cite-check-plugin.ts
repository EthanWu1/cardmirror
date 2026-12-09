/**
 * Smart Cite Help — the background cite check and its margin markers.
 *
 * Never on the typing path: a transaction only MAPS the last results
 * (positions and decorations follow the edit); the re-check runs after a
 * pause in typing, in an idle callback, and lands as a meta-only
 * transaction (no undo step, no doc change). The check itself is
 * incremental — `CiteCheckCache` re-reads only cards whose node changed.
 *
 * Inert unless wanted: with "Cite check: live markers" off and no cite
 * list open for this document, nothing is computed and no markers show.
 * Check Cites opens the list (cite-check-ui.ts), which turns the markers
 * on for this document until the list is closed.
 *
 * Markers are node decorations (a class on the cite paragraph, or on the
 * tag when there is no cite) drawn as a small shape in the left margin by
 * CSS — they add no DOM inside the text, so the caret never meets them.
 */
import { Plugin, PluginKey, type EditorState, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { CiteCheckCache, checkCites, citeCacheSig, type CardCiteReport } from './cite-check.js';
import { settings } from './settings.js';
import type { CiteFixOptions } from './cite-fix.js';

export interface CiteCheckState {
  /** Last results, positions mapped through later edits. Null = never run. */
  reports: CardCiteReport[] | null;
  decos: DecorationSet;
  /** The doc changed (or options did) since `reports` was computed. */
  stale: boolean;
  /** The cite list is showing for this document. */
  listOpen: boolean;
  /** Check Cites ran over a selection: the list covers this range. */
  scope: { from: number; to: number } | null;
}

type CiteCheckMeta =
  | { type: 'results'; reports: CardCiteReport[] }
  | { type: 'open'; scope: { from: number; to: number } | null; reports: CardCiteReport[] }
  | { type: 'close' }
  | { type: 'refresh' };

export const citeCheckKey = new PluginKey<CiteCheckState>('citeCheck');

/** The options every cite check and fix reads, from Settings → Cites. */
export function citeOptions(now: Date = new Date()): CiteFixOptions {
  return {
    shortFormat: settings.get('citeShortFormat'),
    dateFormat: settings.get('citeDateFormat'),
    requireUrl: settings.get('citeRequireUrl'),
    style: settings.get('citeStyle'),
    ...(settings.get('citeStyle') === 'standard' ? { format: settings.get('citeFormat') } : {}),
    now,
  };
}

function markersOn(st: Pick<CiteCheckState, 'listOpen'>): boolean {
  return st.listOpen || settings.get('citeLiveMarkers');
}

/** Marker decorations for flagged cards (errors and warnings; the small
 *  "tips" only show in the list). Pure; exported for tests. */
export function markerDecorations(doc: PMNode, reports: readonly CardCiteReport[]): Decoration[] {
  const out: Decoration[] = [];
  for (const r of reports) {
    if (r.worst !== 'error' && r.worst !== 'warn') continue;
    const at = r.citePos >= 0 ? r.citePos : r.pos + 1;
    const node = doc.nodeAt(at);
    if (!node || !node.isTextblock) continue;
    const flagged = r.issues.filter((i) => i.severity !== 'info').map((i) => i.message);
    // Cards paint with `content-visibility: auto`, which clips to the card
    // box — the margin bar sits outside it. Flagged cards (few) paint
    // unclipped instead.
    const cardNode = doc.nodeAt(r.pos);
    if (cardNode && cardNode.type.name === 'card') {
      out.push(Decoration.node(r.pos, r.pos + cardNode.nodeSize, { class: 'pmd-cite-flagged-card' }));
    }
    out.push(
      Decoration.node(at, at + node.nodeSize, {
        class: `pmd-cite-flag pmd-cite-flag-${r.worst}`,
        'data-cite-flag': r.worst,
        'data-cite-issues': flagged.join(' · '),
      }),
    );
  }
  return out;
}

function decorate(doc: PMNode, reports: readonly CardCiteReport[] | null, on: boolean): DecorationSet {
  if (!on || !reports) return DecorationSet.empty;
  return DecorationSet.create(doc, markerDecorations(doc, reports));
}

function mapReports(reports: CardCiteReport[], tr: Transaction): CardCiteReport[] {
  return reports.map((r) => ({
    ...r,
    pos: tr.mapping.map(r.pos, 1),
    end: tr.mapping.map(r.end, -1),
    citePos: r.citePos >= 0 ? tr.mapping.map(r.citePos, 1) : -1,
  }));
}

// ---------------------------------------------------------------- listeners

const listeners = new Set<(view: EditorView) => void>();

/** Hear about new results for any view (the cite list filters by view). */
export function subscribeCiteReports(fn: (view: EditorView) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(view: EditorView): void {
  for (const fn of listeners) {
    try {
      fn(view);
    } catch (err) {
      console.warn('[cite-check] listener failed:', err);
    }
  }
}

// ---------------------------------------------------------------- commands

/** Run the check now and open the list (Check Cites). A non-empty
 *  selection limits the list to the cards it touches. */
export function openCiteCheck(view: EditorView): CardCiteReport[] {
  const { state } = view;
  const sel = state.selection;
  const scope = sel.empty ? null : { from: sel.from, to: sel.to };
  const reports = checkCites(state.doc, citeOptions(), cacheFor(view));
  view.dispatch(state.tr.setMeta(citeCheckKey, { type: 'open', scope, reports } satisfies CiteCheckMeta).setMeta('addToHistory', false));
  notify(view);
  return scope ? reportsInScope(reports, scope) : reports;
}

export function closeCiteCheck(view: EditorView): void {
  if (view.isDestroyed) return;
  view.dispatch(view.state.tr.setMeta(citeCheckKey, { type: 'close' } satisfies CiteCheckMeta).setMeta('addToHistory', false));
  notify(view);
}

/** The reports for cards that overlap `scope` (all of them when null). */
export function reportsInScope(reports: readonly CardCiteReport[], scope: { from: number; to: number } | null): CardCiteReport[] {
  if (!scope) return [...reports];
  return reports.filter((r) => r.pos < scope.to && r.end > scope.from);
}

export function citeCheckState(state: EditorState): CiteCheckState | undefined {
  return citeCheckKey.getState(state);
}

// ---------------------------------------------------------------- plugin

const caches = new WeakMap<EditorView, CiteCheckCache>();
function cacheFor(view: EditorView): CiteCheckCache {
  let c = caches.get(view);
  if (!c) caches.set(view, (c = new CiteCheckCache()));
  return c;
}

/** Quiet time after the last edit before the background re-check. */
export const CITE_CHECK_DELAY_MS = 600;

interface IdleDeadlineLike {
  timeRemaining(): number;
}

type IdleWindow = Window & {
  requestIdleCallback?: (cb: (deadline: IdleDeadlineLike) => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

export function citeCheckPlugin(): Plugin<CiteCheckState> {
  return new Plugin<CiteCheckState>({
    key: citeCheckKey,
    state: {
      init: () => ({ reports: null, decos: DecorationSet.empty, stale: true, listOpen: false, scope: null }),
      apply(tr, prev, _old, newState) {
        const meta = tr.getMeta(citeCheckKey) as CiteCheckMeta | undefined;
        if (meta?.type === 'open') {
          const next = { ...prev, reports: meta.reports, stale: false, listOpen: true, scope: meta.scope };
          return { ...next, decos: decorate(newState.doc, meta.reports, true) };
        }
        if (meta?.type === 'close') {
          const next = { ...prev, listOpen: false, scope: null };
          return { ...next, decos: decorate(newState.doc, prev.reports, markersOn(next)) };
        }
        if (meta?.type === 'results') {
          return { ...prev, reports: meta.reports, stale: false, decos: decorate(newState.doc, meta.reports, markersOn(prev)) };
        }
        if (meta?.type === 'refresh') {
          return { ...prev, stale: true, decos: markersOn(prev) ? prev.decos : DecorationSet.empty };
        }
        if (!tr.docChanged) return prev;
        return {
          ...prev,
          reports: prev.reports ? mapReports(prev.reports, tr) : null,
          scope: prev.scope ? { from: tr.mapping.map(prev.scope.from, -1), to: tr.mapping.map(prev.scope.to, 1) } : null,
          decos: prev.decos.map(tr.mapping, tr.doc),
          stale: true,
        };
      },
    },
    props: {
      decorations(state) {
        return citeCheckKey.getState(state)?.decos ?? DecorationSet.empty;
      },
    },
    view(view) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let idle: number | null = null;
      const win = (typeof window !== 'undefined' ? window : null) as IdleWindow | null;

      const cancel = (): void => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        if (idle !== null) win?.cancelIdleCallback?.(idle);
        idle = null;
      };
      /** Next slice in idle time (a 0 ms timer where there's no idle API). */
      const queue = (fn: (deadline?: IdleDeadlineLike) => void): void => {
        if (win?.requestIdleCallback) idle = win.requestIdleCallback(fn, { timeout: 1500 });
        else timer = setTimeout(() => {
          timer = null;
          fn();
        }, 0);
      };
      // Warm the per-card cache a slice at a time, so a cold check (first
      // run on a big doc: every card parsed) never holds the main thread
      // for more than a few ms; the full check then only reads the cache.
      // Progress survives edits: the cache is keyed by card node, so a
      // restart after an edit skips every card that didn't change.
      let warmDoc: PMNode | null = null;
      let warmIndex = 0;
      const warm = (deadline?: IdleDeadlineLike): void => {
        idle = null;
        if (view.isDestroyed) return;
        const st = citeCheckKey.getState(view.state);
        if (!st || !st.stale || !markersOn(st)) return;
        const doc = view.state.doc;
        if (doc !== warmDoc) {
          warmDoc = doc;
          warmIndex = 0;
        }
        const opts = citeOptions();
        const sig = citeCacheSig(opts);
        const cache = cacheFor(view);
        // A timed-out idle callback reports 0 ms left; still do a slice.
        const sliceMs = Math.min(12, Math.max(4, deadline?.timeRemaining() ?? 8));
        const end = performance.now() + sliceMs;
        try {
          while (warmIndex < doc.childCount && performance.now() < end) {
            const node = doc.child(warmIndex++);
            if (node.type.name === 'card') cache.get(node, opts, sig);
          }
        } catch (err) {
          console.warn('[cite-check] check failed:', err);
          return;
        }
        if (warmIndex < doc.childCount) queue(warm);
        else run();
      };
      const run = (): void => {
        idle = null;
        if (view.isDestroyed) return;
        const st = citeCheckKey.getState(view.state);
        if (!st || !st.stale || !markersOn(st)) return;
        let reports: CardCiteReport[];
        try {
          reports = checkCites(view.state.doc, citeOptions(), cacheFor(view));
        } catch (err) {
          console.warn('[cite-check] check failed:', err);
          return;
        }
        view.dispatch(view.state.tr.setMeta(citeCheckKey, { type: 'results', reports } satisfies CiteCheckMeta).setMeta('addToHistory', false));
        notify(view);
      };
      const schedule = (): void => {
        cancel();
        timer = setTimeout(() => {
          timer = null;
          queue(warm);
        }, CITE_CHECK_DELAY_MS);
      };
      const consider = (): void => {
        const st = citeCheckKey.getState(view.state);
        if (st && st.stale && markersOn(st)) schedule();
      };

      // Cite settings changed: re-check (or drop the markers).
      let last = cueOf();
      const unsubscribe = settings.subscribe(() => {
        const cue = cueOf();
        if (cue === last) return;
        last = cue;
        if (view.isDestroyed) return;
        view.dispatch(view.state.tr.setMeta(citeCheckKey, { type: 'refresh' } satisfies CiteCheckMeta).setMeta('addToHistory', false));
        notify(view);
      });

      consider();
      return {
        update: () => consider(),
        destroy: () => {
          cancel();
          unsubscribe();
        },
      };
    },
  });
}

function cueOf(): string {
  return [
    settings.get('citeLiveMarkers'),
    settings.get('citeRequireUrl'),
    settings.get('citeShortFormat'),
  ].join('|');
}
