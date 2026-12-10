/**
 * Shared pieces of a Research result row (Sources and Cards tabs): the
 * action rail (one primary action, then a ⋯ menu of the rest), the "more"
 * toggle for long author lists, and the menu's keyboard handling.
 *
 * The menu's items are real buttons that stay in the row while the menu is
 * closed (hidden), so each keeps its own click handler and label.
 */

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function btn(cls: string, text: string, onClick: () => void, title?: string): HTMLButtonElement {
  const b = el('button', cls, text);
  b.type = 'button';
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

/** The open menu, if any (one at a time per window). */
let openMenu: { menu: HTMLElement; trigger: HTMLButtonElement; close: (focusTrigger: boolean) => void } | null = null;

/** Close the open ⋯ menu (Escape in the dialog); true when one was open. */
export function closeOpenMenu(focusTrigger = true, within?: Element): boolean {
  if (!openMenu) return false;
  if (within && !within.contains(openMenu.menu)) return false;
  // A menu whose dialog is gone no longer counts.
  const live = openMenu.menu.isConnected;
  openMenu.close(focusTrigger && live);
  openMenu = null;
  return live;
}

const itemsOf = (menu: HTMLElement): HTMLButtonElement[] =>
  Array.from(menu.querySelectorAll<HTMLButtonElement>(':scope > button')).filter((b) => !b.hidden && !b.disabled);

/**
 * A ⋯ button and the menu it opens. `items` keep their handlers; a click on
 * one closes the menu after it runs. Null when there is nothing to list.
 */
export function overflowMenu(
  items: ReadonlyArray<HTMLButtonElement | null | undefined>,
  label = 'More actions',
  opts: { keepOpen?: boolean } = {},
): HTMLElement | null {
  const list = items.filter((b): b is HTMLButtonElement => !!b);
  if (list.length === 0) return null;
  const wrap = el('div', 'pmd-research-menu-wrap');
  const trigger = btn('pmd-research-menu-btn', '⋯', () => (menu.hidden ? open() : close(true)), label);
  trigger.setAttribute('aria-label', label);
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  const menu = el('div', 'pmd-research-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', label);
  menu.hidden = true;
  for (const b of list) {
    b.classList.add('pmd-research-menu-item');
    b.setAttribute('role', 'menuitem');
    b.tabIndex = -1;
  }
  menu.append(...list);
  wrap.append(trigger, menu);

  const onOutside = (e: Event): void => {
    if (!wrap.contains(e.target as Node)) close(false);
  };
  function close(focusTrigger: boolean): void {
    if (menu.hidden) return;
    menu.hidden = true;
    menu.classList.remove('pmd-research-menu-up');
    trigger.setAttribute('aria-expanded', 'false');
    wrap.closest('.pmd-research-result')?.classList.remove('pmd-research-menu-open');
    document.removeEventListener('pointerdown', onOutside, true);
    if (openMenu?.menu === menu) openMenu = null;
    if (focusTrigger) trigger.focus();
  }
  function open(): void {
    closeOpenMenu(false);
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    wrap.closest('.pmd-research-result')?.classList.add('pmd-research-menu-open');
    // Open upward when the menu would run past the bottom of the dialog.
    const scroller = wrap.closest('.pmd-research-dialog') ?? document.documentElement;
    const room = scroller.getBoundingClientRect().bottom - trigger.getBoundingClientRect().bottom;
    if (room < menu.offsetHeight + 56) menu.classList.add('pmd-research-menu-up');
    openMenu = { menu, trigger, close };
    document.addEventListener('pointerdown', onOutside, true);
    itemsOf(menu)[0]?.focus();
  }
  menu.addEventListener('click', (e) => {
    if (opts.keepOpen || !(e.target as HTMLElement).closest('button')) return;
    // Focus goes back to ⋯ unless the action moved it (a dialog it opened).
    const stay = menu.contains(document.activeElement);
    close(stay && trigger.isConnected);
  });
  menu.addEventListener('keydown', (e) => {
    const all = itemsOf(menu);
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = (i + 1) % all.length;
    else if (e.key === 'ArrowUp') next = (i - 1 + all.length) % all.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = all.length - 1;
    else if (e.key === 'Tab') {
      close(false);
      return;
    } else return;
    e.preventDefault();
    all[next]?.focus();
  });
  trigger.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown') return;
    e.preventDefault();
    if (menu.hidden) open();
  });
  return wrap;
}

/** The right-hand rail: the primary action, then ⋯. */
export function actionRail(primary: HTMLButtonElement | null, secondary: ReadonlyArray<HTMLButtonElement | null | undefined>): HTMLElement {
  const rail = el('div', 'pmd-research-actions');
  if (primary) {
    primary.classList.add('pmd-research-primary');
    rail.append(primary);
  }
  const menu = overflowMenu(secondary);
  if (menu) rail.append(menu);
  return rail;
}

/** Put a row's action rail after its text, so Tab reads the title first;
 *  the grid still draws the rail at the top right. */
export function railLast(li: HTMLElement): HTMLElement {
  const rail = li.querySelector(':scope > .pmd-research-actions');
  if (rail) li.append(rail);
  return li;
}

/** A small "more" toggle that shows `full` (hidden until then). */
export function moreToggle(full: HTMLElement, label = 'more', what = 'all authors'): HTMLButtonElement {
  full.hidden = true;
  const t = btn('pmd-research-more-toggle', label, () => {
    full.hidden = !full.hidden;
    t.setAttribute('aria-expanded', String(!full.hidden));
    t.textContent = full.hidden ? label : 'less';
  });
  t.setAttribute('aria-expanded', 'false');
  t.title = `Show ${what}`;
  return t;
}

/** A "more" toggle for a line clamped by CSS (.pmd-research-clamp) that
 *  lifts the clamp; null when the text is short enough to show whole. */
export function clampToggle(target: HTMLElement, minChars = 140): HTMLButtonElement | null {
  if ((target.textContent ?? '').length < minChars) return null;
  target.classList.add('pmd-research-clamp');
  const t = btn('pmd-research-more-toggle', 'more', () => {
    const open = target.classList.toggle('pmd-research-clamp-open');
    t.setAttribute('aria-expanded', String(open));
    t.textContent = open ? 'less' : 'more';
  });
  t.setAttribute('aria-expanded', 'false');
  t.title = 'Show the whole cite';
  return t;
}

/** The text before the first ";" or " (" of a long qualification, for the one-line meta. */
export function shortQual(q: string): string {
  const s = q.trim();
  const cut = s.search(/;|\s\(|,\s+with\s/i);
  return (cut > 0 ? s.slice(0, cut) : s).trim();
}
