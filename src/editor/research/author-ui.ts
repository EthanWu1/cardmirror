/**
 * The "More from this author" and "Newer work citing this" buttons and the
 * small list each opens under its row (author-works.ts does the lookups).
 * Each work offers Open (the free copy when there is one, else its page)
 * and Cut a card (the Card from URL dialog, as a paper result does).
 * A second click closes the list. Text is set with textContent only.
 */

import type { EditorView } from 'prosemirror-view';
import { openCardFromUrl } from '../card-from-url-ui.js';
import { getElectronHost } from '../host/index.js';
import { showToast } from '../toast.js';
import type { Fetcher } from '../card-resolve.js';
import { Cancelled, RateLimiter, bestFreeCopy, cardSource, citeUrl, newHandle, type ResearchWork, type SearchHandle } from './research-api.js';
import { findAuthor, newestCiting, worksOfAuthor, type AuthorCandidate, type AuthorHint } from './author-works.js';

export interface AuthorUiDeps {
  view: EditorView;
  fetch: Fetcher | null;
  limiter?: RateLimiter;
  openExternal: (url: string) => void;
  /** Overrides Cut a card (tests). */
  cutCard?: (url: string) => void;
}

/** Open an http(s) link in the user's browser (the desktop's openExternal). */
export function openExternalDefault(url: string): void {
  if (!/^https?:/i.test(url)) return;
  const host = getElectronHost();
  if (host) {
    void host.openExternal(url).catch(() => showToast('Could not open the link.'));
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** Shared by every row of the window when the caller has no limiter. */
const fallbackLimiter = new RateLimiter();

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function btn(cls: string, text: string, onClick: () => void, title?: string): HTMLButtonElement {
  const b = el('button', cls, text);
  b.type = 'button';
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

/** "2025 · Journal of X · free PDF" */
export function workLine(w: ResearchWork): string {
  const bits: string[] = [];
  if (w.date) bits.push(w.date.month ? `${w.date.year}-${String(w.date.month).padStart(2, '0')}` : String(w.date.year));
  if (w.venue) bits.push(w.venue);
  const names = w.authors.map((a) => a.name);
  if (names.length) bits.push(names.length > 2 ? `${names[0]} et al.` : names.join(', '));
  const free = bestFreeCopy(w);
  if (free) bits.push(free.pdf ? 'free PDF' : 'free full text');
  return bits.join(' · ');
}

function renderWork(w: ResearchWork, deps: AuthorUiDeps): HTMLElement {
  const li = el('li', 'pmd-research-more-work');
  li.append(el('div', 'pmd-research-more-title', w.title));
  const line = workLine(w);
  if (line) li.append(el('div', 'pmd-research-why', line));
  const actions = el('div', 'pmd-research-actions');
  const open = bestFreeCopy(w)?.url || citeUrl(w);
  if (open) actions.append(btn('pmd-research-action', 'Open', () => deps.openExternal(open), open));
  const cut = cardSource(w);
  if (cut) {
    actions.append(
      btn('pmd-research-action pmd-research-cut', 'Cut a card', () => (deps.cutCard ? deps.cutCard(cut) : openCardFromUrl(deps.view, { source: cut })), 'Opens Card from URL with this work'),
    );
  }
  li.append(actions);
  return li;
}

const instText = (c: AuthorCandidate): string => c.institutions[0] ?? 'no institution listed';

/** One toggled panel under `row`; `load` fills it. */
function panelButton(row: HTMLElement, label: string, title: string, load: (panel: HTMLElement, h: SearchHandle) => Promise<void>): HTMLButtonElement {
  let panel: HTMLElement | null = null;
  let handle: SearchHandle | null = null;
  const b = btn(
    'pmd-research-action pmd-research-more-btn',
    label,
    () => {
      if (panel) {
        handle?.cancel();
        panel.remove();
        panel = null;
        b.setAttribute('aria-expanded', 'false');
        return;
      }
      const p = el('div', 'pmd-research-more');
      p.setAttribute('aria-label', label);
      panel = p;
      row.append(p);
      b.setAttribute('aria-expanded', 'true');
      handle = newHandle();
      const h = handle;
      void load(p, h).catch((err: unknown) => {
        if (err instanceof Cancelled || h.cancelled) return;
        setPanelStatus(p, err instanceof Error ? err.message : 'OpenAlex didn’t answer. Try again in a moment.', true);
      });
    },
    title,
  );
  b.setAttribute('aria-expanded', 'false');
  return b;
}

function setPanelStatus(panel: HTMLElement, text: string, error = false): void {
  let s = panel.querySelector<HTMLElement>(':scope > .pmd-research-more-status');
  if (!s) {
    s = el('div', 'pmd-research-status pmd-research-more-status');
    s.setAttribute('aria-live', 'polite');
    panel.prepend(s);
  }
  s.textContent = text;
  s.classList.toggle('pmd-research-status-error', error);
}

function workList(panel: HTMLElement, works: readonly ResearchWork[], deps: AuthorUiDeps): void {
  panel.querySelector(':scope > .pmd-research-more-list')?.remove();
  const ol = el('ol', 'pmd-research-more-list');
  ol.append(...works.map((w) => renderWork(w, deps)));
  panel.append(ol);
}

/** "More from this author": null when there is no name or no network here. */
export function moreFromAuthorButton(row: HTMLElement, hint: AuthorHint, deps: AuthorUiDeps): HTMLButtonElement | null {
  const fetcher = deps.fetch;
  if (!fetcher || !hint.name.trim()) return null;
  const sdeps = { fetch: fetcher, limiter: deps.limiter ?? fallbackLimiter };
  return panelButton(row, 'More from this author', `Recent work by ${hint.name} (OpenAlex)`, async (panel, h) => {
    setPanelStatus(panel, `Looking up ${hint.name}…`);
    const pick = await findAuthor(hint, sdeps, h);
    if (h.cancelled) return;
    if (!pick.chosen) {
      setPanelStatus(panel, `OpenAlex has no author named ${hint.name}.`);
      return;
    }
    // The last author asked for wins: an earlier, slower answer is dropped.
    let shown = 0;
    const show = async (c: AuthorCandidate): Promise<void> => {
      const mine = ++shown;
      setPanelStatus(panel, `Loading recent work by ${c.name}…`);
      const works = await worksOfAuthor(c.id, sdeps, h);
      if (h.cancelled || mine !== shown) return;
      workList(panel, works, deps);
      const who = c.institutions[0] ? `${c.name} (${c.institutions[0]})` : c.name;
      setPanelStatus(panel, works.length ? `Newest work by ${who}:` : `OpenAlex lists no works for ${who}.`);
    };
    if (!pick.sure && pick.candidates.length > 1) {
      // Two people could be this author: offer both, the likelier one shown.
      const pickRow = el('div', 'pmd-research-more-pick');
      pickRow.append(el('span', undefined, 'Not sure which author this is:'));
      const choices = pick.candidates.map((c) => {
        const b = btn('pmd-research-link', `${c.name}, ${instText(c)}`, () => {
          for (const x of choices) x.setAttribute('aria-pressed', String(x === b));
          void show(c).catch((err: unknown) => {
            if (!h.cancelled) setPanelStatus(panel, err instanceof Error ? err.message : String(err), true);
          });
        });
        b.setAttribute('aria-pressed', String(c === pick.chosen));
        return b;
      });
      pickRow.append(...choices);
      panel.append(pickRow);
    }
    await show(pick.chosen);
  });
}

/** "Newer work citing this": null when there is nothing to look up by. */
export function citingButton(row: HTMLElement, target: { openalexId?: string; doi?: string }, deps: AuthorUiDeps): HTMLButtonElement | null {
  const fetcher = deps.fetch;
  if (!fetcher || (!target.openalexId && !target.doi)) return null;
  const sdeps = { fetch: fetcher, limiter: deps.limiter ?? fallbackLimiter };
  return panelButton(row, 'Newer work citing this', 'Recent papers that cite this one, newest first (OpenAlex)', async (panel, h) => {
    setPanelStatus(panel, 'Looking for newer work citing this…');
    const works = await newestCiting(target, sdeps, h);
    if (h.cancelled) return;
    if (works === null) {
      setPanelStatus(panel, 'OpenAlex does not know this work, so nothing citing it can be listed.');
      return;
    }
    workList(panel, works, deps);
    setPanelStatus(panel, works.length ? 'Newest work citing this:' : 'OpenAlex knows of no work citing this yet.');
  });
}
