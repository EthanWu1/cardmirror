/**
 * Ribbon menus — the File / Insert / Format / Tools / View / More popovers
 * and the generic wiring the redesigned ribbon relies on.
 *
 * The popovers are STATIC markup in index.html (`.rb-pop`), opened by any
 * button carrying `data-rb-pop="<popover id>"`. Their rows are real buttons:
 * legacy rows keep their old ids and click handlers (wired in index.ts), so
 * pressed states, the flashcard due dot and the autosave state keep working
 * wherever the button now lives. New rows declare what they do:
 *
 *   data-rb-command="<RibbonCommandId>"   click runs the command
 *   data-rb-setting-toggle="<setting>"    click flips a boolean setting
 *   data-rb-key="<RibbonCommandId>"       (on a <kbd>) shows the live key
 *
 * Rows whose command is unavailable in this build (desktop-only, gated
 * features) are hidden, so a menu never offers something that can't run.
 */

import { isAnyOverlayOpen } from './overlay-stack.js';

export interface RibbonMenusDeps {
  /** Run a command the way the keyboard does. */
  runCommand: (id: string) => void;
  /** Whether a command can run in this build / with these settings. */
  isAvailable: (id: string) => boolean;
  /** Display text of the command's current primary key ('' when unbound). */
  keyLabelFor: (id: string) => string;
  /** Read / write a boolean setting (for `data-rb-setting-toggle`). */
  getSetting: (key: string) => boolean;
  setSetting: (key: string, value: boolean) => void;
  /** Called right before a popover shows — refresh dynamic labels. */
  onOpen?: (popId: string) => void;
  /** Return focus to the document after a row chosen by keyboard ran a
   *  command that didn't move focus itself. */
  focusEditor?: () => void;
}

/** Pickers that open from menu rows (color, font size) own Escape while
 *  they are up. */
function rowPickerOpen(): boolean {
  return document.querySelector('.pmd-color-picker, .pmd-font-size-picker') !== null;
}

/** Toggle rows report their state as aria-checked (menuitemcheckbox);
 *  their wiring sets aria-pressed or `.pmd-active`, so mirror it. */
function syncChecked(el: Element): void {
  if (el.getAttribute('role') !== 'menuitemcheckbox') return;
  const on = el.getAttribute('aria-pressed') === 'true' || el.classList.contains('pmd-active');
  el.setAttribute('aria-checked', on ? 'true' : 'false');
}

let deps: RibbonMenusDeps | null = null;
let root: ParentNode = document;
let openPop: HTMLElement | null = null;
let openTrigger: HTMLElement | null = null;

function triggerFor(popId: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-rb-pop="${popId}"]`);
}

/** Close whichever ribbon popover is open (no-op when none is). */
export function closeRibbonMenu(opts: { restoreFocus?: boolean } = {}): void {
  if (!openPop) return;
  openPop.hidden = true;
  openPop.classList.remove('rb-pop-open');
  openTrigger?.setAttribute('aria-expanded', 'false');
  openTrigger?.classList.remove('rb-open');
  const trigger = openTrigger;
  openPop = null;
  openTrigger = null;
  if (opts.restoreFocus) trigger?.focus();
}

/** True while a ribbon popover is showing. */
export function isRibbonMenuOpen(): boolean {
  return openPop !== null;
}

/** Place a popover under its trigger, kept inside the window. Fixed
 *  coordinates: `#ribbon` is itself position:fixed with no transform,
 *  so fixed children resolve against the viewport. */
function position(pop: HTMLElement, trigger: HTMLElement): void {
  const r = trigger.getBoundingClientRect();
  pop.style.top = `${Math.round(r.bottom + 4)}px`;
  pop.style.left = '0px';
  const w = pop.offsetWidth;
  const max = Math.max(8, window.innerWidth - w - 8);
  pop.style.left = `${Math.round(Math.min(Math.max(8, r.left), max))}px`;
}

/** Open the popover `popId` (toggles closed when it is already open). */
export function openRibbonMenu(popId: string, opts: { focusFirst?: boolean } = {}): void {
  const pop = root.querySelector<HTMLElement>(`#${popId}`);
  const trigger = triggerFor(popId);
  if (!pop || !trigger) return;
  if (openPop === pop) {
    closeRibbonMenu();
    return;
  }
  closeRibbonMenu();
  deps?.onOpen?.(popId);
  refreshRibbonMenuState();
  pop.hidden = false;
  pop.classList.add('rb-pop-open');
  position(pop, trigger);
  trigger.setAttribute('aria-expanded', 'true');
  trigger.classList.add('rb-open');
  openPop = pop;
  openTrigger = trigger;
  if (opts.focusFirst) focusableItems(pop)[0]?.focus();
}

/** Show the popover `popId` if it isn't already showing (never toggles
 *  it closed) — for commands that need a control inside it on screen. */
export function showRibbonMenu(popId: string): void {
  if (openPop?.id === popId) return;
  openRibbonMenu(popId);
}

function focusableItems(pop: HTMLElement): HTMLElement[] {
  return [...pop.querySelectorAll<HTMLElement>('button, input')].filter(
    (el) => !el.hidden && !(el as HTMLButtonElement).disabled && el.offsetParent !== null,
  );
}

/** Fill every `[data-rb-key]` hint with the command's live key and hide
 *  rows whose command is unavailable. Cheap; call when key overrides or
 *  availability-affecting settings change. */
export function refreshRibbonMenuState(): void {
  if (!deps) return;
  for (const kbd of root.querySelectorAll<HTMLElement>('[data-rb-key]')) {
    const label = deps.keyLabelFor(kbd.dataset['rbKey']!);
    kbd.textContent = label;
    kbd.classList.toggle('rb-key-empty', label === '');
  }
  for (const el of root.querySelectorAll<HTMLElement>('[data-rb-command]')) {
    const ok = deps.isAvailable(el.dataset['rbCommand']!);
    el.classList.toggle('rb-unavailable', !ok);
  }
  for (const el of root.querySelectorAll<HTMLElement>('[data-rb-setting-toggle]')) {
    const on = deps.getSetting(el.dataset['rbSettingToggle']!);
    el.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  for (const el of root.querySelectorAll('[role="menuitemcheckbox"]')) syncChecked(el);
}

/** Wire the ribbon menus once at boot. `scope` defaults to the document
 *  (tests pass a container). */
export function wireRibbonMenus(d: RibbonMenusDeps, scope: ParentNode = document): void {
  deps = d;
  root = scope;

  for (const trigger of root.querySelectorAll<HTMLElement>('[data-rb-pop]')) {
    // Keep the editor's selection: menus act on it.
    trigger.addEventListener('mousedown', (e) => e.preventDefault());
    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      openRibbonMenu(trigger.dataset['rbPop']!, { focusFirst: e.detail === 0 });
    });
    trigger.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (openPop && openTrigger === trigger) focusableItems(openPop)[0]?.focus();
        else openRibbonMenu(trigger.dataset['rbPop']!, { focusFirst: true });
      }
    });
  }

  for (const el of root.querySelectorAll<HTMLElement>('[data-rb-command]')) {
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('click', () => deps?.runCommand(el.dataset['rbCommand']!));
  }
  for (const el of root.querySelectorAll<HTMLElement>('[data-rb-setting-toggle]')) {
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('click', () => {
      const key = el.dataset['rbSettingToggle']!;
      deps?.setSetting(key, !deps.getSetting(key));
      refreshRibbonMenuState();
    });
  }

  for (const pop of root.querySelectorAll<HTMLElement>('.rb-pop')) {
    // Rows act on the editor selection — don't let a click move focus.
    pop.addEventListener('mousedown', (e) => {
      const t = e.target as HTMLElement;
      if (!t.closest('input')) e.preventDefault();
    });
    // A row click closes the menu AFTER its own handler ran (bubble
    // phase). Controls marked keep-open (font size) leave it up so the
    // user can step the size repeatedly.
    pop.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      const btn = t.closest('button');
      if (!btn || btn.closest('[data-rb-keep-open]')) return;
      // A split arrow opens its own picker anchored to this row: leave
      // the menu up under it (picking a swatch is an outside click,
      // which closes both).
      if (btn.getAttribute('aria-haspopup') === 'true') return;
      // Chosen by keyboard: the focused row is about to hide. If the
      // command didn't move focus somewhere (a dialog, the editor), put
      // it back in the document so typing still lands.
      const active = document.activeElement;
      const strand = active === null || active === document.body || pop.contains(active);
      closeRibbonMenu();
      if (strand && e.detail === 0) deps?.focusEditor?.();
    });
    pop.addEventListener('keydown', (e) => {
      const items = focusableItems(pop);
      const i = items.indexOf(document.activeElement as HTMLElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if ((document.activeElement as HTMLElement | null)?.tagName === 'INPUT') return;
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        items[(i + step + items.length) % items.length]?.focus();
      } else if (e.key === 'Home' || e.key === 'End') {
        if ((document.activeElement as HTMLElement | null)?.tagName === 'INPUT') return;
        e.preventDefault();
        (e.key === 'Home' ? items[0] : items[items.length - 1])?.focus();
      } else if (e.key === 'Tab') {
        closeRibbonMenu();
      }
    });
  }

  document.addEventListener('pointerdown', (e) => {
    if (!openPop) return;
    const t = e.target as Node | null;
    if (t && (openPop.contains(t) || openTrigger?.contains(t))) return;
    closeRibbonMenu();
  });
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape' || !openPop) return;
      if (isAnyOverlayOpen()) return;
      // A color / size picker opened from a row closes first.
      if (rowPickerOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      // Hand focus back to the menu button only when the keyboard was in
      // the menu; a mouse user's focus never left the editor.
      const fromKeyboard = openPop.contains(document.activeElement);
      closeRibbonMenu({ restoreFocus: fromKeyboard });
    },
    true,
  );
  // Toggle rows: mirror their pressed / active state into aria-checked
  // whenever their wiring changes it.
  const checkboxes = [...root.querySelectorAll('[role="menuitemcheckbox"]')];
  const mo = new MutationObserver((records) => {
    for (const r of records) syncChecked(r.target as Element);
  });
  for (const el of checkboxes) {
    syncChecked(el);
    mo.observe(el, { attributes: true, attributeFilter: ['aria-pressed', 'class'] });
  }
  window.addEventListener('resize', () => closeRibbonMenu());
  window.addEventListener('blur', () => closeRibbonMenu());

  refreshRibbonMenuState();
}
