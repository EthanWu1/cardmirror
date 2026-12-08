/**
 * The speech pane of a Flow window: the speech doc, editable, on the right
 * of the Flow. It is a real second view of the document the three-pane
 * workspace window holds (that window keeps the file and saves it; see
 * workspace-share.ts) — so the pane is just the document: no ribbon, one
 * quiet header line (save dot, the document's name as a picker, Read doc,
 * Send doc, collapse).
 *
 *   - Read doc is a toggle: read mode (only the text read aloud) in this
 *     pane's view alone, kept per Flow window. Send doc asks the workspace
 *     window to save a Send Doc copy.
 *
 *   - Open by default. The Flow bar's Speech button and Ctrl+\ (⌘\) hide
 *     it to a thin strip at the window's edge and bring it back; the
 *     choice and the width are remembered.
 *   - The divider drags; the width is a share of the window, clamped.
 *   - The pane follows the marked speech doc. Picking another document in
 *     the header's menu marks that one.
 *
 * Plain DOM with the document work injected (`SpeechSplitDeps`), so the
 * app entry owns the editor and the cross-window part and tests can drive
 * this in jsdom.
 */

import type { SpeechPaneDoc } from '../speech-pane-protocol.js';

/** One open document in the pane. */
export interface SpeechSplitSession {
  /** The editor (mounted into the pane's body). */
  readonly element: HTMLElement;
  /** The document's uid in the workspace (null: a local scratch doc). */
  readonly uid: string | null;
  readonly name: string;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  /** A one-line note under the header (e.g. why it is not saved). */
  readonly note?: string;
  focus(): void;
  /** Ask the window that owns the document to save it. */
  save(): void;
  /** Ask the window that owns the document to save a Send Doc copy of it.
   *  Absent when no window owns it (a local scratch doc): the header's
   *  Send doc is off then. */
  sendDoc?(): void;
  /** Read doc: show only the text read aloud (read mode) in this view;
   *  the document and other windows' views are unchanged. */
  setReadMode?(on: boolean): void;
  /** Stop showing it (the document stays open where it lives). */
  destroy(): void;
}

export interface SpeechSplitEvents {
  /** Name or saved state changed. */
  onState(): void;
  /** The document went away (closed where it lives). `rejoin`: it is
   *  coming back (reloaded from disk) — open it again. */
  onClosed(rejoin: boolean): void;
}

export type SpeechSplitOpenResult =
  | SpeechSplitSession
  | { error: 'no-workspace' | 'not-open' | 'unavailable'; message?: string };

export type SpeechSplitChoice = { uid: string } | { path: string } | { open: true } | { new: true };

export interface SpeechSplitDeps {
  /** Show the document `uid`, or the marked speech doc (a blank one is
   *  made and marked when none is). */
  open(uid: string | null, events: SpeechSplitEvents): Promise<SpeechSplitOpenResult>;
  /** Open documents, for the picker. */
  list(): Promise<SpeechPaneDoc[]>;
  /** Recent files, for the picker. */
  recents(): Array<{ name: string; path: string }>;
  /** Mark the choice as the speech doc; its uid, or null when nothing was
   *  chosen (the Open dialog cancelled). */
  choose(choice: SpeechSplitChoice): Promise<string | null>;
  /** The marked speech doc's uid. */
  speechUid(): string | null;
  /** Called when the marked speech doc changes. */
  subscribeSpeech(listener: () => void): () => void;
  /** The toggle key, for tooltips ("Ctrl+\\"). */
  keyLabel: string;
  /** Where the width and collapsed state are kept. */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Where this window's own choices are kept (Read doc): the window's
   *  sessionStorage, so each Flow window has its own and a reload keeps it. */
  windowStorage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Visibility changed (the Flow bar's button follows). */
  onToggle?(open: boolean): void;
}

export interface SpeechSplitPane {
  readonly element: HTMLElement;
  isOpen(): boolean;
  /** Show or hide (to the strip). */
  setOpen(open: boolean, opts?: { focus?: boolean }): void;
  toggle(): void;
  /** The current session, for tests and the save key. */
  session(): SpeechSplitSession | null;
  destroy(): void;
}

const STORE_KEY = 'cardmirror.speechSplit';
const DEFAULT_FRACTION = 0.3;
const MIN_FRACTION = 0.18;
const MAX_FRACTION = 0.62;
const MIN_PANE_PX = 240;
const MIN_FLOW_PX = 360;
const ANIM_MS = 180;

interface Stored {
  fraction: number;
  collapsed: boolean;
}

function readStored(storage: SpeechSplitDeps['storage']): Stored {
  try {
    const raw = storage?.getItem(STORE_KEY);
    if (raw) {
      const v = JSON.parse(raw) as Partial<Stored>;
      return {
        fraction: typeof v.fraction === 'number' && isFinite(v.fraction) ? v.fraction : DEFAULT_FRACTION,
        collapsed: v.collapsed === true,
      };
    }
  } catch {
    /* unreadable: defaults */
  }
  return { fraction: DEFAULT_FRACTION, collapsed: false };
}

const READ_KEY = 'cardmirror.speechSplit.readDoc';

function readReadMode(storage: SpeechSplitDeps['windowStorage']): boolean {
  try {
    return storage?.getItem(READ_KEY) === '1';
  } catch {
    return false;
  }
}

function writeReadMode(storage: SpeechSplitDeps['windowStorage'], on: boolean): void {
  try {
    storage?.setItem(READ_KEY, on ? '1' : '0');
  } catch {
    /* not kept */
  }
}

/** The pane's width for `fraction` of a `total`-px window, clamped so both
 *  the pane and the Flow stay usable. */
export function speechSplitWidth(fraction: number, total: number): number {
  const f = Math.min(MAX_FRACTION, Math.max(MIN_FRACTION, fraction));
  const max = Math.max(MIN_PANE_PX, total - MIN_FLOW_PX);
  return Math.round(Math.min(max, Math.max(MIN_PANE_PX, f * total)));
}

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : true;
}

export function createSpeechSplitPane(row: HTMLElement, deps: SpeechSplitDeps): SpeechSplitPane {
  const stored = readStored(deps.storage);
  let fraction = stored.fraction;
  let open = !stored.collapsed;
  let current: SpeechSplitSession | null = null;
  /** Bumped by every open attempt; a slower earlier one is dropped. */
  let attempt = 0;
  let shownUid: string | null = null;
  let destroyed = false;
  /** Read doc (read mode in the pane), kept for this Flow window. */
  let readOn = readReadMode(deps.windowStorage);

  const root = el('aside', 'pmd-speech-split');
  root.setAttribute('aria-label', 'Speech document');
  const divider = el('div', 'pmd-speech-split-divider');
  divider.setAttribute('role', 'separator');
  divider.setAttribute('aria-orientation', 'vertical');
  divider.setAttribute('aria-label', 'Resize speech document');
  divider.tabIndex = 0;
  const panel = el('div', 'pmd-speech-split-panel');
  const head = el('div', 'pmd-speech-split-head');
  const dot = el('span', 'pmd-speech-split-dot');
  dot.setAttribute('aria-hidden', 'true');
  const nameBtn = document.createElement('button');
  nameBtn.type = 'button';
  nameBtn.className = 'pmd-speech-split-name';
  nameBtn.setAttribute('aria-haspopup', 'menu');
  nameBtn.setAttribute('aria-expanded', 'false');
  const nameText = el('span', 'pmd-speech-split-name-text');
  const caret = el('span', 'pmd-speech-split-caret');
  caret.setAttribute('aria-hidden', 'true');
  caret.textContent = '▾';
  nameBtn.append(nameText, caret);
  const stateText = el('span', 'pmd-speech-split-state');
  stateText.setAttribute('role', 'status');
  stateText.setAttribute('aria-live', 'polite');
  const collapseBtn = document.createElement('button');
  collapseBtn.type = 'button';
  collapseBtn.className = 'pmd-speech-split-collapse';
  collapseBtn.setAttribute('aria-label', 'Hide speech document');
  collapseBtn.title = `Hide speech doc (${deps.keyLabel})`;
  collapseBtn.innerHTML = '<span class="pmd-icon pmd-icon-chevron-right" aria-hidden="true"></span>';
  // Read doc: a toggle that shows only the text read aloud (read mode, in
  // this pane's view only). Send doc: the workspace window saves a Send
  // Doc copy (it holds the file). Quiet text buttons.
  const actionBtn = (action: string, label: string): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pmd-speech-split-action';
    b.dataset.action = action;
    b.textContent = label;
    return b;
  };
  const readBtn = actionBtn('read-doc', 'Read doc');
  readBtn.setAttribute('aria-pressed', readOn ? 'true' : 'false');
  const sendBtn = actionBtn('send-doc', 'Send doc');
  readBtn.addEventListener('click', () => {
    const s = current;
    if (!s?.setReadMode || readBtn.getAttribute('aria-disabled') === 'true') return;
    readOn = !readOn;
    writeReadMode(deps.windowStorage, readOn);
    s.setReadMode(readOn);
    paintActions(s);
  });
  sendBtn.addEventListener('click', () => {
    const s = current;
    if (!s?.sendDoc || sendBtn.getAttribute('aria-disabled') === 'true') return;
    s.sendDoc();
  });
  const actions = el('div', 'pmd-speech-split-actions');
  actions.setAttribute('role', 'group');
  actions.setAttribute('aria-label', 'Speech doc');
  actions.append(readBtn, sendBtn);
  head.append(dot, nameBtn, stateText, actions, collapseBtn);
  const menu = el('div', 'pmd-speech-split-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Choose speech doc');
  menu.tabIndex = -1;
  menu.hidden = true;
  const note = el('div', 'pmd-speech-split-note');
  note.hidden = true;
  const body = el('div', 'pmd-speech-split-body');
  panel.append(head, menu, note, body);
  const strip = document.createElement('button');
  strip.type = 'button';
  strip.className = 'pmd-speech-split-strip';
  strip.setAttribute('aria-label', 'Show speech document');
  strip.title = `Show speech doc (${deps.keyLabel})`;
  const stripLabel = el('span', 'pmd-speech-split-strip-label');
  stripLabel.textContent = 'Speech doc';
  strip.append(stripLabel);
  root.append(divider, panel, strip);
  row.append(root);
  row.classList.add('pmd-has-speech-split');

  // ── layout ──────────────────────────────────────────────────────────
  const total = (): number => row.getBoundingClientRect().width || window.innerWidth || 1200;
  const applyWidth = (): void => {
    row.style.setProperty('--speech-split-w', `${speechSplitWidth(fraction, total())}px`);
    divider.setAttribute('aria-valuenow', String(Math.round(fraction * 100)));
  };
  const save = (): void => {
    try {
      deps.storage?.setItem(STORE_KEY, JSON.stringify({ fraction, collapsed: !open } satisfies Stored));
    } catch {
      /* not kept */
    }
  };
  const onResize = (): void => applyWidth();
  window.addEventListener('resize', onResize);

  let dragStart: { x: number; width: number } | null = null;
  divider.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragStart = { x: e.clientX, width: speechSplitWidth(fraction, total()) };
    divider.setPointerCapture?.(e.pointerId);
    root.classList.add('is-dragging');
  });
  divider.addEventListener('pointermove', (e) => {
    if (!dragStart) return;
    const width = dragStart.width + (dragStart.x - e.clientX);
    fraction = Math.min(MAX_FRACTION, Math.max(MIN_FRACTION, width / total()));
    applyWidth();
  });
  const endDrag = (): void => {
    if (!dragStart) return;
    dragStart = null;
    root.classList.remove('is-dragging');
    save();
  };
  divider.addEventListener('pointerup', endDrag);
  divider.addEventListener('pointercancel', endDrag);
  divider.addEventListener('dblclick', () => {
    fraction = DEFAULT_FRACTION;
    applyWidth();
    save();
  });
  divider.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.05 : 0.02;
    if (e.key === 'ArrowLeft') fraction = Math.min(MAX_FRACTION, fraction + step);
    else if (e.key === 'ArrowRight') fraction = Math.max(MIN_FRACTION, fraction - step);
    else return;
    e.preventDefault();
    applyWidth();
    save();
  });

  // ── header ──────────────────────────────────────────────────────────
  function paintHeader(): void {
    const s = current;
    if (s) nameText.textContent = s.name;
    const dirty = !!s && s.dirty && !s.readOnly;
    root.classList.toggle('is-dirty', dirty);
    dot.title = s ? (s.readOnly ? 'Read-only' : dirty ? 'Unsaved changes' : 'Saved') : '';
    stateText.textContent = s?.readOnly ? 'Read-only' : dirty ? 'Unsaved' : '';
    nameBtn.title = s ? `${s.name} — choose another speech doc` : 'Choose speech doc';
    const line = s?.readOnly ? 'Read-only while co-editing. Edit in the main window.' : (s?.note ?? '');
    note.hidden = !line;
    note.textContent = line;
    paintActions(s);
  }

  /** Read doc works on any shown document (it is this view's setting);
   *  Send doc needs the workspace window to own it. Off buttons stay
   *  visible and say why; aria-disabled (not disabled) keeps the reason
   *  reachable by hover and keyboard. */
  function paintActions(s: SpeechSplitSession | null): void {
    const readOff = !s || !s.setReadMode;
    readBtn.setAttribute('aria-disabled', readOff ? 'true' : 'false');
    readBtn.setAttribute('aria-pressed', readOn ? 'true' : 'false');
    readBtn.title = readOff
      ? 'Read doc is off: no speech doc is shown'
      : readOn
        ? 'Showing only what is read aloud. Click to show everything'
        : 'Show only what is read aloud (here only)';
    const sendWhy = !s
      ? 'no speech doc is shown'
      : !s.sendDoc
        ? 'this speech doc is not shared with the workspace window (open it in the desktop app)'
        : '';
    sendBtn.setAttribute('aria-disabled', sendWhy ? 'true' : 'false');
    sendBtn.title = sendWhy ? `Send doc is off: ${sendWhy}` : `Save a Send Doc copy of ${s!.name}`;
  }

  function message(text: string, action?: { label: string; run: () => void }): void {
    const box = el('div', 'pmd-speech-split-message');
    const p = el('p', 'pmd-speech-split-message-text');
    p.textContent = text;
    box.append(p);
    if (action) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pmd-speech-split-message-action';
      b.textContent = action.label;
      b.addEventListener('click', action.run);
      box.append(b);
    }
    body.replaceChildren(box);
  }

  // ── the document ────────────────────────────────────────────────────
  function drop(): void {
    const s = current;
    current = null;
    s?.destroy();
  }

  async function show(uid: string | null): Promise<void> {
    if (destroyed) return;
    const mine = ++attempt;
    drop();
    shownUid = uid;
    root.classList.add('is-loading');
    nameText.textContent = 'Speech doc';
    paintHeader();
    message('Opening the speech doc…');
    let result: SpeechSplitOpenResult;
    try {
      result = await deps.open(uid, {
        onState: () => {
          if (mine === attempt) paintHeader();
        },
        onClosed: (rejoin) => {
          if (mine !== attempt) return;
          drop();
          paintHeader();
          if (rejoin) {
            setTimeout(() => {
              if (mine === attempt && open) void show(shownUid);
            }, 250);
            return;
          }
          nameText.textContent = 'Speech doc closed';
          message('The speech doc was closed in the workspace window.', { label: 'Choose speech doc', run: () => openMenu(true) });
        },
      });
    } catch (err) {
      result = { error: 'unavailable', message: err instanceof Error ? err.message : String(err) };
    }
    if (mine !== attempt || destroyed) {
      if ('element' in result) result.destroy();
      return;
    }
    root.classList.remove('is-loading');
    if (!('element' in result)) {
      nameText.textContent = 'Speech doc';
      if (result.error === 'no-workspace') {
        message('Open the workspace window to show the speech doc here.', { label: 'Try again', run: () => void show(null) });
      } else if (result.error === 'not-open') {
        nameText.textContent = 'Speech doc closed';
        message('That speech doc is not open in the workspace window.', { label: 'Choose speech doc', run: () => openMenu(true) });
      } else {
        message(result.message ?? 'The speech doc cannot be shown here.', { label: 'Try again', run: () => void show(shownUid) });
      }
      paintHeader();
      return;
    }
    current = result;
    shownUid = result.uid;
    body.replaceChildren(result.element);
    // Read doc carries over to whatever the pane shows next.
    if (readOn) result.setReadMode?.(true);
    paintHeader();
  }

  // The pane follows the marked speech doc.
  const unsubscribe = deps.subscribeSpeech(() => {
    const uid = deps.speechUid();
    if (!open || !uid || uid === shownUid) return;
    void show(uid);
  });

  // ── picker ──────────────────────────────────────────────────────────
  async function openMenu(focusFirst: boolean): Promise<void> {
    if (!open) setOpen(true);
    menu.replaceChildren(menuNote('Loading…'));
    menu.hidden = false;
    nameBtn.setAttribute('aria-expanded', 'true');
    let docs: SpeechPaneDoc[] = [];
    try {
      docs = await deps.list();
    } catch {
      docs = [];
    }
    if (menu.hidden) return;
    menu.replaceChildren();
    const group = (title: string): void => {
      const h = el('div', 'pmd-speech-split-menu-head');
      h.textContent = title;
      menu.append(h);
    };
    group('Open documents');
    if (docs.length === 0) menu.append(menuNote('No documents open'));
    for (const d of docs) {
      const current = d.uid === shownUid;
      menu.append(menuItem(d.name, () => pick({ uid: d.uid }), current ? 'menuitemradio' : 'menuitem', current));
    }
    const recents = deps.recents().slice(0, 6);
    if (recents.length > 0) {
      group('Recent');
      for (const r of recents) menu.append(menuItem(r.name, () => pick({ path: r.path })));
    }
    menu.append(el('div', 'pmd-speech-split-menu-sep'));
    menu.append(menuItem('Open…', () => pick({ open: true })));
    menu.append(menuItem('New speech doc', () => pick({ new: true })));
    if (focusFirst) menuItems()[0]?.focus();
  }
  function closeMenu(): void {
    if (menu.hidden) return;
    menu.hidden = true;
    nameBtn.setAttribute('aria-expanded', 'false');
  }
  const menuItems = (): HTMLButtonElement[] => [...menu.querySelectorAll<HTMLButtonElement>('button')];
  async function pick(choice: SpeechSplitChoice): Promise<void> {
    closeMenu();
    const uid = await deps.choose(choice);
    if (uid && uid !== shownUid) void show(uid);
    else current?.focus();
  }
  function menuItem(label: string, run: () => void, role = 'menuitem', checked = false): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pmd-speech-split-menu-item';
    b.setAttribute('role', role);
    if (role === 'menuitemradio') b.setAttribute('aria-checked', checked ? 'true' : 'false');
    b.textContent = label;
    b.title = label;
    b.addEventListener('click', run);
    return b;
  }
  function menuNote(text: string): HTMLElement {
    const n = el('div', 'pmd-speech-split-menu-note');
    n.textContent = text;
    return n;
  }
  nameBtn.addEventListener('click', (e) => {
    if (menu.hidden) void openMenu(e.detail === 0);
    else closeMenu();
  });
  menu.addEventListener('keydown', (e) => {
    const items = menuItems();
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      nameBtn.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = items.length;
      if (n) items[(i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n]!.focus();
    }
  });
  const onDocPointer = (e: MouseEvent): void => {
    if (!menu.contains(e.target as Node) && !nameBtn.contains(e.target as Node)) closeMenu();
  };
  document.addEventListener('mousedown', onDocPointer, true);

  // ── open / collapse ─────────────────────────────────────────────────
  let animTimer: ReturnType<typeof setTimeout> | null = null;
  function paintOpen(): void {
    row.classList.toggle('is-speech-collapsed', !open);
    root.classList.toggle('is-collapsed', !open);
    strip.hidden = open;
    panel.hidden = !open;
    divider.hidden = !open;
  }
  function setOpen(next: boolean, opts: { focus?: boolean } = {}): void {
    if (next === open) {
      if (next && opts.focus) current?.focus();
      return;
    }
    open = next;
    save();
    closeMenu();
    if (animTimer) clearTimeout(animTimer);
    const animate = !reducedMotion();
    if (next) {
      paintOpen();
      if (animate) {
        root.classList.add('is-entering');
        void panel.offsetWidth;
        requestAnimationFrame(() => root.classList.remove('is-entering'));
      }
      if (!current || (deps.speechUid() && deps.speechUid() !== shownUid)) void show(deps.speechUid());
      if (opts.focus) current?.focus();
    } else {
      // Keyboard focus in the pane goes back to the Flow.
      const hadFocus = root.contains(document.activeElement);
      if (animate) {
        root.classList.add('is-leaving');
        animTimer = setTimeout(() => {
          root.classList.remove('is-leaving');
          paintOpen();
          if (hadFocus && root.contains(document.activeElement)) strip.focus({ preventScroll: true });
        }, ANIM_MS);
      } else {
        paintOpen();
        if (hadFocus) strip.focus({ preventScroll: true });
      }
    }
    deps.onToggle?.(open);
  }
  collapseBtn.addEventListener('click', () => setOpen(false));
  strip.addEventListener('click', () => setOpen(true, { focus: true }));

  applyWidth();
  paintOpen();
  paintHeader();
  if (open) void show(deps.speechUid());

  return {
    element: root,
    isOpen: () => open,
    setOpen,
    toggle: () => setOpen(!open, { focus: !open }),
    session: () => current,
    destroy() {
      destroyed = true;
      attempt++;
      drop();
      unsubscribe();
      if (animTimer) clearTimeout(animTimer);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('mousedown', onDocPointer, true);
      row.classList.remove('pmd-has-speech-split', 'is-speech-collapsed');
      row.style.removeProperty('--speech-split-w');
      root.remove();
    },
  };
}

function el(tag: string, className: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}
