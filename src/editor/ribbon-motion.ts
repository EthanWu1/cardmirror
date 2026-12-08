/**
 * Ribbon motion, in the Flow bar's language: the active-style indicator
 * glides between the style buttons, and a button gives a short press
 * response when its F-key fires.
 *
 * Cost rules (the indicator updates from every transaction):
 * - `update()` reads only attributes until the target button changes.
 *   Layout is read (offset*) only when the target changes or the panel
 *   resized, never per keystroke.
 * - The indicator moves by `transform` (translate + scale) and fades by
 *   `opacity`; nothing it does invalidates the ribbon's layout.
 * - Reduced motion (the app setting or the OS) jumps instead of gliding
 *   and skips the press response.
 */

/** Which button each keyboard command answers with a press response. */
export const RIBBON_PRESS_TARGETS: Readonly<Record<string, string>> = {
  setPocket: 'style-pocket-btn',
  setHat: 'style-hat-btn',
  setBlock: 'style-block-btn',
  setTag: 'style-tag-btn',
  setAnalytic: 'style-analytic-btn',
  setUndertag: 'style-undertag-btn',
  applyCite: 'cite-btn',
  applyUnderline: 'underline-btn',
  applyEmphasis: 'emphasis-btn',
  clearToNormal: 'normal-btn',
  applyHighlight: 'highlight-btn',
  applyShading: 'shading-btn',
  toggleSuperscript: 'superscript-btn',
  toggleSubscript: 'subscript-btn',
  toggleStrikethrough: 'strikethrough-btn',
};

/** True when motion should be flattened: the app's Reduce motion setting
 *  (`data-motion` on <html>) wins; otherwise follow the OS. */
export function isMotionReduced(doc: Document = document): boolean {
  const pref = doc.documentElement.getAttribute('data-motion');
  if (pref === 'reduce') return true;
  if (pref === 'normal') return false;
  const mm = doc.defaultView?.matchMedia;
  return typeof mm === 'function' && mm.call(doc.defaultView, '(prefers-reduced-motion: reduce)').matches;
}

export interface GlideBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The transform that maps an indicator laid out at `base` onto `box`.
 *  Scale is relative to the base size so a wider or narrower target
 *  still lands exactly; origin is the top-left corner. */
export function glideTransform(box: GlideBox, base: { w: number; h: number }): string {
  const sx = base.w > 0 ? box.w / base.w : 1;
  const sy = base.h > 0 ? box.h / base.h : 1;
  const r = (n: number): string => String(Math.round(n * 1000) / 1000);
  return `translate(${r(box.x)}px, ${r(box.y)}px) scale(${r(sx)}, ${r(sy)})`;
}

/** The button the indicator should sit on: the first pressed one. */
export function pickGlideTarget(panel: HTMLElement): HTMLElement | null {
  return panel.querySelector<HTMLElement>(':scope > button[aria-pressed="true"]');
}

export interface RibbonGlider {
  /** Cheap when nothing changed; call after the pressed states update. */
  update(): void;
  /** Forget measurements (panel resized, labels changed); re-place now. */
  invalidate(): void;
  destroy(): void;
  readonly element: HTMLElement;
}

/**
 * Put a gliding indicator inside `panel` (a grid of style buttons). The
 * indicator sits behind the buttons and follows whichever one is
 * pressed. The panel gets `pmd-ribbon-glide-host`; the button under the
 * indicator gets `is-glide-target` so CSS can drop its own fill.
 */
export function createRibbonGlider(panel: HTMLElement): RibbonGlider {
  const doc = panel.ownerDocument;
  const el = doc.createElement('span');
  el.className = 'pmd-ribbon-glider';
  el.setAttribute('aria-hidden', 'true');
  panel.prepend(el);
  panel.classList.add('pmd-ribbon-glide-host');

  let target: HTMLElement | null = null;
  let base: { w: number; h: number } | null = null;
  let shown = false;
  let dirty = true;

  const place = (next: HTMLElement | null, animate: boolean): void => {
    if (target && target !== next) target.classList.remove('is-glide-target');
    target = next;
    if (!next) {
      if (shown) {
        el.classList.remove('is-shown');
        shown = false;
      }
      return;
    }
    next.classList.add('is-glide-target');
    // Layout read: only here, i.e. when the target changed or the panel
    // was invalidated.
    const box: GlideBox = { x: next.offsetLeft, y: next.offsetTop, w: next.offsetWidth, h: next.offsetHeight };
    if (box.w === 0 || box.h === 0) {
      // Panel hidden (narrow-window cascade): measure again once it shows.
      dirty = true;
      return;
    }
    dirty = false;
    if (!base) {
      base = { w: box.w, h: box.h };
      el.style.width = `${box.w}px`;
      el.style.height = `${box.h}px`;
    }
    // Glide only between two visible spots. Appearing, re-placing after
    // a resize, or reduced motion: jump, then let opacity fade it in.
    const glide = animate && shown && !isMotionReduced(doc);
    el.classList.toggle('is-gliding', glide);
    el.style.transform = glideTransform(box, base);
    if (!shown) {
      el.classList.add('is-shown');
      shown = true;
    }
  };

  const update = (): void => {
    const next = pickGlideTarget(panel);
    if (next === target && !dirty) return;
    place(next, next !== target);
  };

  const invalidate = (): void => {
    base = null;
    dirty = true;
    el.style.width = '';
    el.style.height = '';
    place(pickGlideTarget(panel), false);
  };

  let ro: ResizeObserver | null = null;
  const RO = doc.defaultView?.ResizeObserver;
  if (typeof RO === 'function') {
    ro = new RO(() => invalidate());
    ro.observe(panel);
  }

  return {
    update,
    invalidate,
    destroy(): void {
      ro?.disconnect();
      target?.classList.remove('is-glide-target');
      el.remove();
      panel.classList.remove('pmd-ribbon-glide-host');
    },
    element: el,
  };
}

/** Short press response on a ribbon button: a quick dip and return,
 *  transform only. Skipped for hidden buttons and reduced motion. */
export function pulseRibbonButton(btn: HTMLElement | null): boolean {
  if (!btn || typeof btn.animate !== 'function') return false;
  if (isMotionReduced(btn.ownerDocument)) return false;
  if (!btn.isConnected || btn.closest('[hidden]')) return false;
  btn.animate(
    [{ transform: 'scale(1)' }, { transform: 'scale(0.92)', offset: 0.35 }, { transform: 'scale(1)' }],
    { duration: 160, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
  );
  return true;
}

/** Press response for a command run from the keyboard, if a ribbon
 *  button stands for it. */
export function pulseRibbonForCommand(id: string, doc: Document = document): boolean {
  const btnId = RIBBON_PRESS_TARGETS[id];
  if (!btnId) return false;
  return pulseRibbonButton(doc.getElementById(btnId));
}
