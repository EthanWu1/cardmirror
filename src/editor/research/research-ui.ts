/**
 * The Research panel: one search box over OpenAlex, Semantic Scholar,
 * Crossref and arXiv, plus free think-tank and government sources
 * (policy-sources.ts) and news and magazine articles (news-api.ts, mixed
 * into the same list, at most about a third of it while there are papers),
 * with date / type / free-text filters and a menu that shows or hides each
 * kind of source. Each result says why it ranks where it does, whether a
 * free legal copy exists, and offers: Cut a card (the Card from URL dialog,
 * pre-filled), Read and cut, Copy cite, References, Cited by, Ask the author
 * (a mailto: draft with no address), and, for paywalled papers with a
 * library proxy link set, Open through library.
 *
 * A "My cards" tab searches the user's own card library (card-library-ui.ts)
 * when the desktop app has one. It is local: nothing about it goes online.
 *
 * Network: the desktop's vetted main-process fetch only (the same path as
 * Card from URL). The web edition cannot reach these services (the browser
 * blocks it), so it shows a plain note instead. No model is called.
 */

import type { EditorView } from 'prosemirror-view';
import { pushOverlay, popOverlay } from '../overlay-stack.js';
import { isBackdropClick } from '../backdrop-click.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from '../text-prompt.js';
import { settings } from '../settings.js';
import { isLiteBuild } from '../lite.js';
import { showToast } from '../toast.js';
import { getElectronHost } from '../host/index.js';
import { writeClipboardText, CLIPBOARD_BUSY_MESSAGE } from '../clipboard-write.js';
import { buildCite } from '../card-from-url.js';
import { cardCiteOptions, desktopFetcher, openCardFromUrl } from '../card-from-url-ui.js';
import { openSourceReader } from '../source-reader-ui.js';
import type { Fetcher } from '../card-resolve.js';
import {
  ALL_SOURCES_DOWN,
  Cancelled,
  RateLimiter,
  addAuthorStats,
  askAuthorMailto,
  bestFreeCopy,
  cardSource,
  citeFieldsOf,
  citeUrl,
  follow,
  libraryUrl,
  newHandle,
  scoreBreakdown,
  normalizeTitle,
  rankWorks,
  searchAll,
  type AuthorStats,
  type ResearchWork,
  type DatePreset,
  type FollowKind,
  type RankedWork,
  type SearchFilters,
  type SearchOutcome,
  type SearchHandle,
  type TypeFilter,
} from './research-api.js';
import { GROUP_LABELS, SOURCE_GROUPS, type SourceGroup } from './policy-sources.js';
import { citingButton, moreFromAuthorButton, type AuthorUiDeps } from './author-ui.js';
import { findBookButton } from './find-book-ui.js';
import { bookQueryOf, type RequestGate } from './find-book.js';
import { actionRail, btn, closeOpenMenu, el, moreToggle, overflowMenu, railLast } from './research-row.js';
import { cardLibraryAvailable } from '../card-library-client.js';
import { mountCardLibraryResults, type CardLibraryResults, type CardLibraryUiDeps } from '../card-library-ui.js';
import { mixResults, searchNews, type MixedRow, type NewsGate, type RankedArticle } from './news-api.js';
import './research.css';
import '../card-library.css';

export interface ResearchDeps {
  /** Overrides the desktop fetcher (tests). */
  fetch?: Fetcher | null;
  limiter?: RateLimiter;
  /** Overrides the news request spacing (tests). */
  newsGate?: NewsGate;
  /** Overrides how links and mail drafts are opened (tests). */
  openExternal?: (url: string) => void;
  /** Overrides the card library for the My cards tab (tests); null: no tab. */
  cardLibrary?: CardLibraryUiDeps | null;
  /** Overrides the Open Library request spacing of Find this book (tests). */
  bookGate?: RequestGate;
}

type Row = MixedRow<RankedWork, RankedArticle>;

/** One limiter per window: the services' rate limits hold across searches. */
const sharedLimiter = new RateLimiter();

let open = false;
/** The last search, kept for this window's session so reopening shows it again. */
let lastQuery = '';
let lastFilters: SearchFilters = { date: 'any', type: 'any', freeOnly: false };
let lastResults: RankedWork[] = [];
let lastNews: RankedArticle[] = [];
/** Source groups the user hid with the kinds menu (this window's session). */
let hiddenGroups = new Set<SourceGroup>();
/** The News toggle (this window's session). */
let hideNews = false;
/** Rows in the list at most. */
const LIST_MAX = 60;

export function isResearchOpen(): boolean {
  return open;
}

/** The source groups Settings has on (each is on unless turned off there). */
function enabledGroups(): Record<SourceGroup, boolean> {
  return {
    papers: settings.get('researchPapers') !== false,
    thinktanks: settings.get('researchThinkTanks') !== false,
    government: settings.get('researchGovernment') !== false,
  };
}

function defaultOpenExternal(url: string): void {
  if (!/^(https?:|mailto:)/i.test(url)) return;
  const host = getElectronHost();
  if (host) {
    void host.openExternal(url).catch(() => showToast('Could not open the link.'));
    return;
  }
  if (url.startsWith('mailto:')) {
    window.location.href = url;
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** A filter as a small chip: a native select (keyboard and screen readers
 *  get the platform's own list), styled like the other chips. */
function select<T extends string>(label: string, options: ReadonlyArray<readonly [T, string]>, value: T, id: string): { wrap: HTMLElement; sel: HTMLSelectElement } {
  const wrap = el('div', 'pmd-research-filter');
  const l = el('label', 'pmd-research-filter-label', label);
  l.htmlFor = id;
  const sel = el('select', 'pmd-research-select');
  sel.id = id;
  for (const [v, t] of options) {
    const o = el('option', undefined, t);
    o.value = v;
    sel.appendChild(o);
  }
  sel.value = value;
  const sync = (): void => {
    wrap.classList.toggle('pmd-research-filter-set', sel.selectedIndex > 0);
  };
  sel.addEventListener('change', sync);
  sync();
  wrap.append(l, sel);
  return { wrap, sel };
}

/** "Name" or "Name et al.", then the lead's institution: the one-line meta. */
function leadLine(names: readonly string[], qual: string): string {
  const lead = names[0];
  if (!lead) return '';
  const who = names.length > 1 ? `${lead} et al.` : lead;
  return qual ? `${who}, ${qual}` : who;
}

/** The meta line (kind and access tags, lead author clipped to one line, a
 *  "more" toggle when there is more) and the hidden full list. */
function metaLine(tags: readonly HTMLElement[], lead: string, full: string): HTMLElement[] {
  const meta = el('div', 'pmd-research-meta');
  meta.append(...tags);
  if (!lead) return tags.length ? [meta] : [];
  const who = el('span', 'pmd-research-authors', lead);
  who.title = lead;
  meta.append(who);
  if (!full || full === lead) return [meta];
  const all = el('div', 'pmd-research-authors-full', full);
  meta.append(moreToggle(all));
  return [meta, all];
}

export function openResearch(view: EditorView, deps: ResearchDeps = {}): void {
  if (open) return;
  open = true;
  const fetcher = deps.fetch === undefined ? desktopFetcher() : deps.fetch;
  const limiter = deps.limiter ?? sharedLimiter;
  const openExternal = deps.openExternal ?? defaultOpenExternal;
  const restoreFocus = captureFocusForDialog();
  const overlayToken = pushOverlay();

  const overlay = el('div', 'pmd-route-overlay');
  const dialog = el('div', 'pmd-route-dialog pmd-text-prompt-dialog pmd-research-dialog');
  const header = el('div', 'pmd-route-header', 'Research');

  // ---- search row
  const form = el('form', 'pmd-research-form');
  form.setAttribute('role', 'search');
  const input = el('input', 'pmd-text-prompt-input pmd-research-input');
  input.type = 'search';
  input.placeholder = 'e.g. carbon tax economic effects';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-label', 'Search papers and articles');
  input.value = lastQuery;
  const searchBtn = el('button', 'pmd-text-prompt-ok pmd-research-search-btn', 'Search');
  searchBtn.type = 'submit';
  form.append(input, searchBtn);

  // ---- filters
  const filters = el('div', 'pmd-research-filters');
  const date = select<DatePreset>(
    'Published',
    [
      ['any', 'Any time'],
      ['6m', 'Past 6 months'],
      ['1y', 'Past year'],
      ['3y', 'Past 3 years'],
    ],
    lastFilters.date,
    'pmd-research-date',
  );
  const type = select<TypeFilter>(
    'Type',
    [
      ['any', 'Any type'],
      ['article', 'Journal article'],
      ['preprint', 'Preprint'],
      ['report', 'Report'],
      ['chapter', 'Book chapter'],
    ],
    lastFilters.type,
    'pmd-research-type',
  );
  // "Free only": a toggle chip.
  let freeOnly = lastFilters.freeOnly;
  const freeChip = btn('pmd-research-chip pmd-research-free', 'Free only', () => {
    freeOnly = !freeOnly;
    freeChip.setAttribute('aria-pressed', String(freeOnly));
  }, 'Only sources with free full text (applies on the next search)');
  freeChip.id = 'pmd-research-free';
  freeChip.setAttribute('aria-pressed', String(freeOnly));
  filters.append(date.wrap, type.wrap, freeChip);

  // ---- kinds: papers / think tanks / government / news, folded into one
  // "All kinds" chip whose menu shows or hides each group.
  const groupsOn = enabledGroups();
  const chips = el('div', 'pmd-research-chips');
  chips.setAttribute('role', 'group');
  chips.setAttribute('aria-label', 'Show sources');
  const kindButtons: HTMLButtonElement[] = [];
  const kindsLabel = (): string => {
    const on = kindButtons.filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent ?? '');
    if (on.length === kindButtons.length) return 'All kinds';
    if (on.length === 0) return 'No kinds';
    return on.length <= 2 ? on.join(', ') : `${on.length} kinds`;
  };
  const kindToggle = (label: string, group: string, isOn: () => boolean, flip: () => void): HTMLButtonElement => {
    const chip = btn('pmd-research-chip', label, () => {
      flip();
      chip.setAttribute('aria-pressed', String(isOn()));
      chip.setAttribute('aria-checked', String(isOn()));
      syncKinds();
      // References / Cited by are not filtered by the kinds: leave them be.
      if (!chipsApply) return;
      renderList(shownResults);
      if (searchSettled) setStatus(countLine(shownResults));
    });
    chip.dataset['group'] = group;
    chip.setAttribute('aria-pressed', String(isOn()));
    chip.setAttribute('aria-checked', String(isOn()));
    kindButtons.push(chip);
    return chip;
  };
  for (const g of SOURCE_GROUPS) {
    if (!groupsOn[g]) continue;
    kindToggle(GROUP_LABELS[g], g, () => !hiddenGroups.has(g), () => {
      if (hiddenGroups.has(g)) hiddenGroups.delete(g);
      else hiddenGroups.add(g);
    });
  }
  // News: not a Settings group; the toggle only shows or hides the articles.
  // Turned off in Settings: no toggle, and no news request goes out.
  const newsOn = settings.get('researchNews') !== false;
  if (fetcher && newsOn) kindToggle('News', 'news', () => !hideNews, () => void (hideNews = !hideNews));
  // A checkable menu that stays open while the user picks several.
  const kindsMenu = overflowMenu(kindButtons, 'Kinds of source', { keepOpen: true });
  if (kindsMenu) {
    kindsMenu.classList.add('pmd-research-kinds');
    for (const b of kindButtons) b.setAttribute('role', 'menuitemcheckbox');
    chips.append(kindsMenu);
  }
  const kindsTrigger = kindsMenu?.querySelector<HTMLButtonElement>('.pmd-research-menu-btn') ?? null;
  if (kindsTrigger) kindsTrigger.classList.add('pmd-research-chip', 'pmd-research-select-chip');
  function syncKinds(): void {
    if (!kindsTrigger) return;
    const label = kindsLabel();
    kindsTrigger.textContent = label;
    kindsTrigger.setAttribute('aria-label', `Kinds of source: ${label}`);
    kindsTrigger.classList.toggle('pmd-research-filter-set', label !== 'All kinds');
  }
  syncKinds();
  filters.append(chips);

  const status = el('div', 'pmd-research-status');
  status.setAttribute('aria-live', 'polite');
  filters.append(status);
  const bar = el('div', 'pmd-research-bar');
  const notes = el('div', 'pmd-research-notes');
  const crumb = el('div', 'pmd-research-crumb');
  crumb.hidden = true;
  const list = el('ol', 'pmd-research-results');
  list.setAttribute('aria-label', 'Results');
  const foot = el('div', 'pmd-research-foot');
  const papersPane = el('div', 'pmd-research-pane');
  papersPane.append(notes, crumb, list, foot);

  const buttons = el('div', 'pmd-text-prompt-buttons');
  const closeBtn = btn('pmd-route-cancel', 'Close', () => close());
  buttons.append(closeBtn);

  // ---- tabs: the open sources, and the user's own card library (desktop).
  const libDeps: CardLibraryUiDeps | null = deps.cardLibrary !== undefined ? deps.cardLibrary : cardLibraryAvailable() ? {} : null;
  let cards: CardLibraryResults | null = null;
  const cardsPane = el('div', 'pmd-research-pane pmd-research-cards-pane');
  cardsPane.hidden = true;
  const tabs = el('div', 'pmd-research-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Search');
  const tab = (label: string, pane: HTMLElement): HTMLButtonElement => {
    const t = btn('pmd-research-tab', label, () => selectTab(t));
    t.setAttribute('role', 'tab');
    t.setAttribute('aria-selected', 'false');
    t.dataset['pane'] = pane === papersPane ? 'sources' : 'cards';
    return t;
  };
  const sourcesTab = tab('Sources', papersPane);
  const cardsTab = libDeps ? tab('My cards', cardsPane) : null;
  function selectTab(t: HTMLButtonElement): void {
    const toCards = t === cardsTab;
    sourcesTab.setAttribute('aria-selected', String(!toCards));
    cardsTab?.setAttribute('aria-selected', String(toCards));
    papersPane.hidden = toCards;
    cardsPane.hidden = !toCards;
    form.hidden = toCards;
    filters.hidden = toCards;
    if (!toCards) {
      input.focus();
      return;
    }
    if (!cards && libDeps) {
      cards = mountCardLibraryResults({ view, deps: libDeps, onInserted: () => close() });
      cardsPane.append(cards.el);
    }
    if (!cards) return;
    // The Sources box's words carry over, so one search covers both tabs.
    const q = input.value.trim();
    if (q && cards.input.value.trim() !== q) {
      cards.input.value = q;
      cards.search();
    }
    cards.input.focus();
  }
  if (cardsTab) {
    tabs.append(sourcesTab, cardsTab);
    sourcesTab.setAttribute('aria-selected', 'true');
    bar.append(tabs);
  }
  bar.append(filters);

  dialog.append(header, form, bar, papersPane, cardsPane, buttons);
  overlay.appendChild(dialog);
  const authorDeps: AuthorUiDeps = { view, fetch: fetcher, limiter, openExternal };
  const bookDeps = { fetch: fetcher, openExternal, ...(deps.bookGate ? { gate: deps.bookGate } : {}) };

  let handle: SearchHandle | null = null;
  /** The search results, kept while a References / Cited by list is shown. */
  let searchResults: RankedWork[] = [];
  /** What the list shows now (before the kinds menu hides any of it). */
  let shownResults: readonly RankedWork[] = [];
  /** True once the search's core answer is in and the status shows a count. */
  let searchSettled = false;
  /** The search's news articles, ranked (mixed into the list with the papers). */
  let newsArticles: RankedArticle[] = [];
  /** The news request: its own handle, so References / Cited by do not drop it. */
  let newsHandle: SearchHandle | null = null;
  /** Articles that came in after the user scrolled: listed below, not mixed in. */
  let newsBelow = false;
  /** Same work across two answers of one search (the merge keys). */
  const keyOf = (w: ResearchWork): string => (w.doi ? `doi:${w.doi}` : w.arxivId ? `arxiv:${w.arxivId}` : `t:${normalizeTitle(w.title)}`);

  let removeKeys = (): void => {};
  const close = (): void => {
    if (!open) return;
    open = false;
    closeOpenMenu(false);
    handle?.cancel();
    newsHandle?.cancel();
    cards?.destroy();
    popOverlay(overlayToken);
    overlay.remove();
    removeKeys();
    restoreFocus();
  };

  const setStatus = (msg: string, tone: 'info' | 'error' = 'info'): void => {
    status.textContent = msg;
    status.classList.toggle('pmd-research-status-error', tone === 'error');
  };
  const setNotes = (lines: readonly string[]): void => {
    notes.replaceChildren(...lines.map((l) => el('div', 'pmd-research-note', l)));
  };

  const libraryHint = (): void => {
    foot.replaceChildren();
    if (settings.get('researchLibraryPrefix').trim()) return;
    const anyPaywalled = list.querySelector('.pmd-research-paywalled');
    if (!anyPaywalled) return;
    foot.append(
      document.createTextNode('Paywalled papers: if your school or library gives you a proxy link, add it in '),
      btn('pmd-research-link', 'Settings', () => {
        void import('../settings-ui.js').then((m) => m.openSettings({ settingKey: 'researchLibraryPrefix' }));
      }),
      document.createTextNode(' to open them through your library.'),
    );
  };

  function copyCite(r: RankedWork): void {
    const cite = buildCite(citeFieldsOf(r.work), cardCiteOptions(new Date()));
    void writeClipboardText(cite.text).then((ok) => showToast(ok ? 'Cite copied.' : CLIPBOARD_BUSY_MESSAGE));
  }

  /** The title: a link-like button that opens `url`, or plain text. */
  function titleOf(text: string, url: string | null, what: string): HTMLElement {
    if (!url) return el('div', 'pmd-research-title', text);
    return btn('pmd-research-title pmd-research-title-link', text, () => openExternal(url), `Open ${what}: ${url}`);
  }

  /** ⋯ "Read and cut": Research closes and the source opens in the reader
   *  panel beside the document, to cut cards from while reading. */
  function readAndCutButton(source: string, what: string): HTMLButtonElement {
    return btn(
      'pmd-research-action pmd-research-read-cut',
      'Read and cut',
      () => {
        close();
        openSourceReader(view, { source }, { fetcher, openExternal });
      },
      `Opens this ${what} in a reader beside your document, to cut cards while you read`,
    );
  }

  /** A paper, think-tank page or government document. */
  function renderResult(r: RankedWork): HTMLElement {
    const w = r.work;
    const li = el('li', 'pmd-research-result');
    li.dataset['group'] = w.group;
    const free = bestFreeCopy(w);
    const page = citeUrl(w);

    // Tags: what it is ("RAND report"), and whether a free copy exists.
    const tags: HTMLElement[] = [];
    if (w.kindLabel) tags.push(el('span', `pmd-research-kind pmd-research-kind-${w.group}`, w.kindLabel));
    if (free) tags.push(el('span', 'pmd-research-badge pmd-research-badge-free', free.pdf ? 'Free PDF' : 'Free'));
    else {
      li.classList.add('pmd-research-paywalled');
      tags.push(el('span', 'pmd-research-badge pmd-research-badge-paywalled', 'Paywalled'));
    }
    const lead = w.authors[0];
    const leadText = leadLine(
      w.authors.map((a) => a.name),
      lead?.institution ?? '',
    );
    const fullText = w.authors.length > 1 ? w.authors.map((a) => (a.institution ? `${a.name} (${a.institution})` : a.name)).join('; ') : '';
    const why = el('div', 'pmd-research-why', r.why);
    why.title = `Why it ranks here: ${scoreBreakdown(r.parts)}`;

    // ⋯: where to read it, then the lookups.
    const menu: Array<HTMLButtonElement | null> = [readAndCutButton(cardSource(w), 'paper')];
    if (free) menu.push(btn('pmd-research-link', free.pdf ? `Open PDF (${free.via})` : `Open (${free.via})`, () => openExternal(free.url), free.url));
    if (page && page !== free?.url) menu.push(btn('pmd-research-link', 'Publisher page', () => openExternal(page), page));
    if (!free) {
      const lib = page ? libraryUrl(settings.get('researchLibraryPrefix'), page) : null;
      if (lib) menu.push(btn('pmd-research-link', 'Open through library', () => openExternal(lib), 'Opens the paper in your browser through your library’s proxy link'));
      menu.push(btn('pmd-research-link', 'Ask the author', () => openExternal(askAuthorMailto(w)), 'Drafts an email asking the author for a copy (you add the address)'));
    }
    menu.push(btn('pmd-research-action', 'Copy cite', () => copyCite(r)));
    // OpenAlex follows citations by paper; a think-tank page with no DOI has none to follow.
    if (w.group === 'papers' || w.doi) {
      menu.push(
        btn('pmd-research-action', 'References', () => void showFollow(r, 'references')),
        btn('pmd-research-action', 'Cited by', () => void showFollow(r, 'citedBy')),
      );
    }
    // Recent work by the lead author, and newer work citing this (OpenAlex).
    menu.push(lead ? moreFromAuthorButton(li, { name: lead.name, institution: lead.institution, ...(lead.openalexId ? { openalexId: lead.openalexId } : {}) }, authorDeps) : null);
    menu.push(w.group === 'papers' || w.doi ? citingButton(li, { ...(w.openalexId ? { openalexId: w.openalexId } : {}), ...(w.doi ? { doi: w.doi } : {}) }, authorDeps) : null);
    // Books and chapters only: where to get a copy.
    if (w.type === 'chapter' || w.venueKind === 'book') {
      // A chapter: look for the book it is in (its editors are not the chapter's authors).
      const chapterOf = w.type === 'chapter' && w.venue ? w.venue : '';
      const q = chapterOf ? bookQueryOf(chapterOf, '') : bookQueryOf(w.title, lead?.name ?? '');
      if (q) menu.push(findBookButton(li, q, bookDeps));
    }

    const cut = btn('pmd-research-action pmd-research-cut', 'Cut a card', () => openCardFromUrl(view, { source: cardSource(w) }), 'Opens Card from URL with this paper');
    li.append(actionRail(cut, menu), titleOf(w.title, free?.url ?? page, 'the paper'), ...metaLine(tags, leadText, fullText), why);
    if (w.abstract) {
      const det = el('details', 'pmd-research-abstract');
      det.append(el('summary', undefined, 'Abstract'), el('p', undefined, w.abstract));
      li.append(det);
    }
    return railLast(li);
  }

  /** A news or magazine article: labelled, with the same Cut a card. */
  function renderArticle(r: RankedArticle): HTMLElement {
    const a = r.article;
    const li = el('li', 'pmd-research-result pmd-research-article');
    li.dataset['group'] = 'news';
    const cut = btn('pmd-research-action pmd-research-cut', 'Cut a card', () => openCardFromUrl(view, { source: a.url }), 'Opens Card from URL with this article');
    const menu = [
      readAndCutButton(a.url, 'article'),
      btn('pmd-research-action', 'Open article', () => openExternal(a.url), a.url),
      a.author ? moreFromAuthorButton(li, { name: a.author }, authorDeps) : null,
    ];
    const kind = el('span', 'pmd-research-kind pmd-research-kind-news', r.label);
    li.append(actionRail(cut, menu), titleOf(a.title, a.url, 'the article'));
    if (a.author) {
      li.append(...metaLine([kind], a.author, ''));
      if (r.why) li.append(el('div', 'pmd-research-why', r.why));
    } else {
      // No byline: the tag and the date share one line.
      const meta = el('div', 'pmd-research-meta');
      meta.append(kind);
      if (r.why) meta.append(el('span', 'pmd-research-why', r.why));
      li.append(meta);
    }
    if (a.snippet) li.append(el('p', 'pmd-research-snippet', a.snippet));
    return railLast(li);
  }

  /** Whether the list on screen is a search (the kinds apply) rather than References / Cited by. */
  let chipsApply = true;
  const visibleOf = (results: readonly RankedWork[]): readonly RankedWork[] => (chipsApply ? results.filter((r) => !hiddenGroups.has(r.work.group)) : results);
  /** The rows on screen: papers, with the articles mixed in for a search
   *  (or, when they came after the user scrolled, below the papers). */
  const rowsOf = (results: readonly RankedWork[], news = chipsApply && !hideNews): Row[] => {
    const papers = visibleOf(results);
    const articles = news ? newsArticles : [];
    if (!newsBelow) return mixResults(papers, articles, LIST_MAX);
    const rows = mixResults(papers, [], LIST_MAX);
    return [...rows, ...mixResults([], articles, Math.max(Math.floor(LIST_MAX / 3), LIST_MAX - rows.length))];
  };
  const articlesIn = (rows: readonly Row[]): number => rows.filter((row) => row.kind === 'article').length;

  /** `useChips` false for References / Cited by: those lists are papers and the kinds do not filter them. */
  function renderList(results: readonly RankedWork[], useChips = true): void {
    // A row's open ⋯ menu goes with its row (the kinds menu stays).
    closeOpenMenu(false, list);
    shownResults = results;
    chipsApply = useChips;
    const rows = rowsOf(results);
    list.replaceChildren(...rows.map((row) => (row.kind === 'paper' ? renderResult(row.item) : renderArticle(row.item))));
    libraryHint();
  }

  /** "12 results", counting only what the kinds leave visible (articles as listed). */
  function countLine(results: readonly RankedWork[]): string {
    const papers = visibleOf(results).length;
    const articles = articlesIn(rowsOf(results));
    // Hidden articles: as many as the News toggle would list.
    const hidden = results.length - papers + (chipsApply && hideNews ? articlesIn(rowsOf(results, true)) : 0);
    const n = Math.min(LIST_MAX, papers + articles);
    if (n === 0 && hidden === 0) return 'Nothing found. Try fewer words or wider filters.';
    return `${n} result${n === 1 ? '' : 's'}${hidden > 0 ? ` (${hidden} hidden by the kind filter)` : ''}`;
  }

  const readFilters = (): SearchFilters => ({ date: date.sel.value as DatePreset, type: type.sel.value as TypeFilter, freeOnly });

  async function runSearch(): Promise<void> {
    const q = input.value.trim();
    if (!fetcher) return;
    if (!q) {
      setStatus('Type what you are looking for first.', 'error');
      input.focus();
      return;
    }
    if (!SOURCE_GROUPS.some((g) => groupsOn[g]) && !newsOn) {
      setStatus('Every Research source is turned off. Turn one on in Settings (Research).', 'error');
      return;
    }
    handle?.cancel();
    const h = newHandle();
    handle = h;
    const f = readFilters();
    lastQuery = q;
    lastFilters = f;
    crumb.hidden = true;
    setNotes([]);
    list.replaceChildren();
    foot.replaceChildren();
    setStatus('Searching…');
    searchResults = [];
    newsArticles = [];
    newsBelow = false;
    // Reopening mid-search shows nothing old under the new words.
    lastResults = [];
    lastNews = [];
    /** True when every paper source failed (the one error line). */
    let papersDown = false;
    searchSettled = false;
    const live = (): boolean => !h.cancelled && open && handle === h;
    /** Results on screen; Back (from References / Cited by) returns to them. */
    const show = (results: RankedWork[]): void => {
      searchResults = results;
      lastResults = results;
      // While References / Cited by is open, the list on screen is not the search.
      if (crumb.hidden) renderList(results);
    };
    // Lead authors' h-index, once the core answer is ranked (null until then).
    let stats: Map<string, AuthorStats> | null = null;
    let pendingLate: RankedWork[] | null = null;
    let core = false;
    // No line per source: a busy or slow one is dropped quietly. Only when
    // every source asked failed is there one line (ALL_SOURCES_DOWN).
    const statusFor = (o: SearchOutcome): void => {
      const answered = Object.values(o.status).some((s) => s === 'ok');
      papersDown = o.notes.includes(ALL_SOURCES_DOWN);
      if (papersDown && newsArticles.length === 0) setStatus(ALL_SOURCES_DOWN, 'error');
      else if (!answered && !papersDown) setStatus('Searching…');
      else if (crumb.hidden) setStatus(countLine(searchResults));
    };
    // News and magazine articles: their own request, never waited for; a
    // busy, slow or failed answer just leaves the articles out.
    newsHandle?.cancel();
    const nh = newHandle();
    newsHandle = nh;
    if (newsOn) void searchNews(q, f, { fetch: fetcher, ...(deps.newsGate ? { gate: deps.newsGate } : {}) }, nh)
      .then((o) => {
        if (nh.cancelled || !open || newsHandle !== nh || !o.ok) return;
        newsArticles = o.articles;
        lastNews = o.articles;
        // References / Cited by on screen: Back shows them with the search.
        if (!crumb.hidden) return;
        // The user is reading further down: no reshuffle, the articles go below.
        newsBelow = (dialog.scrollTop || 0) + (papersPane.scrollTop || 0) + (list.scrollTop || 0) > 0;
        renderList(searchResults);
        if (searchSettled || papersDown) setStatus(countLine(searchResults));
      })
      .catch(() => {
        /* cancelled */
      });
    /** A slow source's answer after the core: ranked in place while the user is at
     *  the top of the list, else appended below what they are reading. */
    const addLate = (results: RankedWork[]): void => {
      if (!stats) {
        pendingLate = results;
        return;
      }
      const known = stats;
      const withStats = results.map((r) => {
        const id = r.work.authors[0]?.openalexId ?? '';
        const s = id ? known.get(id) : undefined;
        return s ? { ...r.work, firstAuthorStats: s } : r.work;
      });
      const scrolled = (dialog.scrollTop || 0) + (papersPane.scrollTop || 0) + (list.scrollTop || 0) > 0 || !crumb.hidden;
      let next: RankedWork[];
      if (!scrolled) next = rankWorks(withStats, f, new Date());
      else {
        // Keep what is on screen in place; only works not shown yet go below it.
        const have = new Set(searchResults.map((r) => r.work));
        const shownKeys = new Set(searchResults.map((r) => keyOf(r.work)));
        const fresh = rankWorks(
          withStats.filter((w) => !have.has(w) && !shownKeys.has(keyOf(w))),
          f,
          new Date(),
        );
        next = [...searchResults, ...fresh];
      }
      show(next);
      if (searchSettled && crumb.hidden) setStatus(countLine(next));
    };
    try {
      const out = await searchAll(
        q,
        f,
        { fetch: fetcher, limiter, groups: groupsOn },
        h,
        (partial) => {
          if (!live()) return;
          if (core) addLate(partial.results);
          else show(partial.results);
        },
        (coreOut) => {
          if (!live()) return;
          core = true;
          show(coreOut.results);
          searchSettled = true;
          statusFor(coreOut);
          // One extra request for the lead authors' h-index, then re-rank; slow
          // sources that answered meanwhile are folded in after.
          void (async () => {
            let ranked = coreOut.results;
            try {
              if (coreOut.results.length) ranked = await addAuthorStats(coreOut.results, f, { fetch: fetcher, limiter }, h);
            } catch {
              /* cancelled or failed: keep the plain ranking */
            }
            if (!live()) return;
            const byAuthor = new Map<string, AuthorStats>();
            for (const r of ranked) {
              const id = r.work.authors[0]?.openalexId;
              if (id && r.work.firstAuthorStats) byAuthor.set(id, r.work.firstAuthorStats);
            }
            stats = byAuthor;
            show(ranked);
            if (crumb.hidden) setStatus(countLine(ranked));
            if (pendingLate) addLate(pendingLate);
            pendingLate = null;
          })();
        },
      );
      if (!live()) return;
      addLate(out.results);
      statusFor(out);
    } catch (err) {
      if (err instanceof Cancelled || !open) return;
      setStatus(`The search failed (${err instanceof Error ? err.message : String(err)}).`, 'error');
    }
  }

  async function showFollow(r: RankedWork, kind: FollowKind): Promise<void> {
    if (!fetcher) return;
    handle?.cancel();
    const h = newHandle();
    handle = h;
    const what = kind === 'references' ? 'References of' : 'Papers citing';
    crumb.replaceChildren(
      btn('pmd-research-link pmd-research-back', '← Back to results', () => {
        h.cancel();
        crumb.hidden = true;
        setNotes([]);
        renderList(searchResults);
        setStatus(searchResults.length ? countLine(searchResults) : '');
      }),
      el('span', 'pmd-research-crumb-text', `${what} “${r.work.title}”`),
    );
    crumb.hidden = false;
    list.replaceChildren();
    setNotes([]);
    foot.replaceChildren();
    setStatus('Loading…');
    try {
      const results = await follow(r.work, kind, { fetch: fetcher, limiter }, h);
      if (h.cancelled || !open) return;
      // The kinds pick search sources; References / Cited by are shown whole.
      renderList(results, false);
      setStatus(results.length ? `${results.length} paper${results.length === 1 ? '' : 's'}` : kind === 'references' ? 'OpenAlex lists no references for this paper.' : 'OpenAlex knows of no papers citing this one yet.');
    } catch (err) {
      if (err instanceof Cancelled || !open) return;
      setStatus(err instanceof Error ? err.message : String(err), 'error');
    }
    (crumb.querySelector('button') as HTMLButtonElement | null)?.focus();
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void runSearch();
  });

  if (!fetcher) {
    input.disabled = true;
    searchBtn.disabled = true;
    date.sel.disabled = true;
    type.sel.disabled = true;
    freeChip.disabled = true;
    if (kindsTrigger) kindsTrigger.disabled = true;
    setStatus(
      isLiteBuild()
        ? 'Research needs the internet, and this edition does not go online. It is available in the full desktop app.'
        : 'Research is available in the desktop app. The web edition cannot reach the paper indexes (the browser blocks it).',
    );
  } else if (lastResults.length > 0 || lastNews.length > 0) {
    // Reopened after a search this session: show it again without asking the services again.
    searchResults = lastResults;
    newsArticles = lastNews;
    renderList(searchResults);
    searchSettled = true;
    setStatus(countLine(searchResults));
  }

  overlay.addEventListener('click', (e) => {
    if (isBackdropClick(e, overlay)) close();
  });
  removeKeys = installModalKeys(dialog, overlayToken, (e) => {
    if (e.key === 'Escape') {
      // An open ⋯ menu closes first; the next Escape closes the dialog.
      if (!closeOpenMenu()) close();
      return true;
    }
    return false;
  });

  document.body.appendChild(overlay);
  armDialogFocus(dialog, 'dialog', 'Research');
  setTimeout(() => (fetcher ? input.focus() : closeBtn.focus()), 0);
}

/** Test hook: forget this session's last search. */
export function __resetResearchForTests(): void {
  open = false;
  lastQuery = '';
  lastFilters = { date: 'any', type: 'any', freeOnly: false };
  lastResults = [];
  lastNews = [];
  hiddenGroups = new Set();
  hideNews = false;
}
