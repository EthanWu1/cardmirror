/**
 * Mirror an element's `hidden` attribute onto a class on `<body>`.
 *
 * Why: stylesheet rules of the form `body:has(#x:not([hidden])) .y`
 * make Chromium invalidate the style of the WHOLE body subtree every
 * time any element anywhere gets its `hidden` attribute written (the
 * :has() argument mentions `[hidden]`, and body is an ancestor of
 * everything). The status bar and ribbon rewrite `hidden` on a few
 * elements on every keystroke and pane switch, so with a 1000-page
 * document open each key paid a full style recalc of the editor DOM
 * (~50-200 ms). A plain body class gives the same styling with an
 * invalidation that only fires when the watched element really
 * changes.
 *
 * The MutationObserver callback runs at the microtask checkpoint, so
 * the class is in place before the next frame renders.
 */
export function mirrorHiddenToBodyClass(el: HTMLElement, bodyClass: string): () => void {
  const sync = (): void => {
    const shown = !el.hidden;
    if (document.body.classList.contains(bodyClass) !== shown) document.body.classList.toggle(bodyClass, shown);
  };
  sync();
  const mo = new MutationObserver(sync);
  mo.observe(el, { attributes: true, attributeFilter: ['hidden'] });
  return () => mo.disconnect();
}

/** Body classes standing in for `body:has(#id:not([hidden]))`. */
export const BODY_VISIBILITY_CLASSES: ReadonlyArray<readonly [id: string, bodyClass: string]> = [
  ['comments-column', 'pmd-comments-open'],
  ['timer-panel', 'pmd-timer-open'],
];

const mirrored = new WeakSet<HTMLElement>();

/** Install the mirrors for the elements in `BODY_VISIBILITY_CLASSES`
 *  that exist in the document. Idempotent per element. */
export function installBodyVisibilityClasses(): void {
  for (const [id, cls] of BODY_VISIBILITY_CLASSES) {
    const el = document.getElementById(id);
    if (!el || mirrored.has(el)) continue;
    mirrored.add(el);
    mirrorHiddenToBodyClass(el, cls);
  }
}

/** True when a batch of `hidden` attribute mutations left some three-pane
 *  `.pmd-pane` shown or hidden differently than before the batch. Chips
 *  and footers inside a pane, and rewrites of the same state, don't count.
 *  Needs a MutationObserver with `attributeOldValue`. */
export function paneVisibilityChanged(
  list: ReadonlyArray<Pick<MutationRecord, 'type' | 'attributeName' | 'target' | 'oldValue'>>,
): boolean {
  const before = new Map<Element, boolean>();
  for (const m of list) {
    if (m.type !== 'attributes' || m.attributeName !== 'hidden') continue;
    const el = m.target as Element;
    if (!el.classList?.contains('pmd-pane') || before.has(el)) continue;
    before.set(el, m.oldValue !== null);
  }
  for (const [el, wasHidden] of before) if (wasHidden !== el.hasAttribute('hidden')) return true;
  return false;
}
