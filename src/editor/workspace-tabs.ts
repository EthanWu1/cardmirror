/**
 * Workspace tab strip — a browser-style tab bar below the ribbon, shown in
 * the three-pane workspace when the `tabbedWorkspace` setting is on.
 *
 * A presentation layer over the multi-pane shell: every open document is
 * already a record in some slot's stack, and the strip shows those records
 * as tabs instead of hiding them behind the chip's stack dropdown. Clicking
 * a tab shows that document in its pane; × (or a middle click) closes it;
 * dragging reorders tabs within a pane, or moves a tab to another pane.
 *
 * With one pane it reads as a flat tab bar. With the view split across
 * slots it groups the tabs into one segment per pane, mapped 1:1 onto
 * `slot1` / `slot2` / `slot3`.
 *
 * The component is deliberately dumb: it renders a `TabModel` the shell
 * builds from its live slot state and reports intents through callbacks.
 * The shell owns the records, applies the intent (show / close / reorder /
 * move), then renders again.
 */

/** One tab = one open document record. */
export interface TabEntry {
  /** A stable per-record key the shell routes intents by. */
  uid: string;
  /** Display filename (the shell supplies '(untitled)' when there is none). */
  filename: string;
  /** Unsaved-changes dot. */
  dirty: boolean;
  /** True when this is its slot's visible document. */
  active: boolean;
}

/** One segment = one pane (slot) holding at least one document. */
export interface TabSegment {
  slotId: string;
  /** True when this segment's slot is the focused pane. */
  focused: boolean;
  tabs: TabEntry[];
}

export interface TabModel {
  segments: TabSegment[];
}

export interface WorkspaceTabStripCallbacks {
  /** Make `uid` the visible document of its slot and focus that slot. */
  onSelect(slotId: string, uid: string): void;
  /** Close the document `uid`. Routes through the slot's close flow, so a
   *  document with unsaved changes still gets its save prompt. */
  onClose(slotId: string, uid: string): void;
  /** A drag within one segment settled: reorder that slot's stack to the
   *  given order (every uid in the segment). */
  onReorderSegment(slotId: string, orderedUids: string[]): void;
  /** A drag settled over a DIFFERENT segment: move the tab to `toSlotId`,
   *  ordering that segment as `orderedUids`. */
  onMoveTabToSegment(uid: string, fromSlotId: string, toSlotId: string, orderedUids: string[]): void;
  /** Right-click on a tab: open a context menu at the pointer. */
  onTabContextMenu(slotId: string, uid: string, clientX: number, clientY: number): void;
}

/** Pointer travel (px) before a press becomes a drag rather than a click. */
const DRAG_THRESHOLD = 5;

export class WorkspaceTabStrip {
  readonly el: HTMLElement;
  private cb: WorkspaceTabStripCallbacks;
  /** Coalesces several render() requests in one tick into one rebuild. */
  private pendingModel: TabModel | null = null;
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  /** The pointer drag in progress, or null. */
  private drag: {
    slotId: string;
    uid: string;
    tabEl: HTMLElement;
    segEl: HTMLElement;
    startX: number;
    startY: number;
    /** Pointer offset from the tab's left edge at grab time, so the carried
     *  copy stays under the spot the user grabbed. */
    grabDX: number;
    started: boolean;
    /** The floating copy of the tab that follows the pointer. */
    proxy: HTMLElement | null;
    /** Where the tab would land: a segment and an index among its other
     *  tabs. */
    target: { segEl: HTMLElement; index: number } | null;
  } | null = null;
  /** Removes the window listeners of the press in progress. */
  private dragListeners: (() => void) | null = null;
  /** Insertion caret shown between tabs while dragging (created lazily). */
  private insertCaret: HTMLElement | null = null;
  /** The model the DOM currently shows, serialized. The shell asks for a
   *  render on caret moves and heavy updates; an unchanged model must not
   *  tear down every tab (losing a × press mid-click and keyboard focus)
   *  or force a layout. */
  private renderedSig = '';

  constructor(cb: WorkspaceTabStripCallbacks) {
    this.cb = cb;
    this.el = document.createElement('div');
    this.el.className = 'pmd-tab-strip';
    this.el.setAttribute('role', 'tablist');
    this.el.setAttribute('aria-label', 'Open documents');
  }

  /** Queue a re-render from `model`, coalesced to once per tick so a burst
   *  of shell changes (open + focus + layout in one tick) rebuilds once.
   *  A timer, not requestAnimationFrame: a minimized window throttles rAF,
   *  which would leave the strip stale after a background open. */
  render(model: TabModel): void {
    this.pendingModel = model;
    if (this.coalesceTimer !== null) return;
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = null;
      const m = this.pendingModel;
      this.pendingModel = null;
      if (m) this.rebuild(m);
    }, 0);
  }

  /** Run any queued render now (tests and teardown). */
  flush(): void {
    if (this.coalesceTimer !== null) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    const m = this.pendingModel;
    this.pendingModel = null;
    if (m) this.rebuild(m);
  }

  destroy(): void {
    if (this.coalesceTimer !== null) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    this.pendingModel = null;
    this.detachDragListeners();
    this.drag?.proxy?.remove();
    this.drag = null;
    this.insertCaret?.remove();
    this.insertCaret = null;
    this.el.replaceChildren();
    this.el.remove();
  }

  private rebuild(model: TabModel): void {
    // Hold it while a tab is being dragged: replacing the elements would
    // drop the dragged tab's placeholder. onTabPointerUp re-queues it.
    if (this.drag?.started) {
      this.pendingModel = model;
      return;
    }
    const sig = JSON.stringify(model);
    if (sig === this.renderedSig) return;
    this.renderedSig = sig;
    const multiSegment = model.segments.length > 1;
    this.el.classList.toggle('pmd-tab-strip-split', multiSegment);
    const frag = document.createDocumentFragment();
    model.segments.forEach((seg, i) => {
      if (i > 0) {
        const divider = document.createElement('div');
        divider.className = 'pmd-tab-seg-divider';
        divider.setAttribute('aria-hidden', 'true');
        frag.appendChild(divider);
      }
      frag.appendChild(this.buildSegment(seg, multiSegment));
    });
    this.el.replaceChildren(frag);
    this.scrollActiveIntoView();
  }

  /** Keep the focused pane's active tab inside the strip's horizontal
   *  scroll when tabs overflow. Moves only the strip's own scrollLeft. */
  private scrollActiveIntoView(): void {
    const focusedSeg = this.el.querySelector('.pmd-tab-seg-focused') ?? this.el;
    const active = focusedSeg.querySelector<HTMLElement>('.pmd-tab-active');
    if (!active) return;
    const ar = active.getBoundingClientRect();
    const sr = this.el.getBoundingClientRect();
    if (ar.width === 0 && ar.left === 0) return; // not laid out
    if (ar.left < sr.left) this.el.scrollLeft -= sr.left - ar.left + 8;
    else if (ar.right > sr.right) this.el.scrollLeft += ar.right - sr.right + 8;
  }

  private buildSegment(seg: TabSegment, showSlotBadge: boolean): HTMLElement {
    const segEl = document.createElement('div');
    segEl.className = 'pmd-tab-seg';
    segEl.dataset['slot'] = seg.slotId;
    segEl.classList.toggle('pmd-tab-seg-focused', seg.focused);
    if (showSlotBadge) {
      const n = seg.slotId.replace('slot', '');
      const badge = document.createElement('span');
      badge.className = 'pmd-tab-seg-badge';
      badge.textContent = n;
      badge.title = `Pane ${n}`;
      segEl.appendChild(badge);
    }
    for (const tab of seg.tabs) segEl.appendChild(this.buildTab(seg.slotId, tab, segEl));
    return segEl;
  }

  private buildTab(slotId: string, tab: TabEntry, segEl: HTMLElement): HTMLElement {
    const el = document.createElement('div');
    el.className = 'pmd-tab';
    el.dataset['uid'] = tab.uid;
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', tab.active ? 'true' : 'false');
    el.classList.toggle('pmd-tab-active', tab.active);
    el.title = tab.filename;

    const dot = document.createElement('span');
    dot.className = 'pmd-tab-dirty';
    dot.setAttribute('aria-hidden', 'true');
    dot.hidden = !tab.dirty;
    el.appendChild(dot);

    const name = document.createElement('span');
    name.className = 'pmd-tab-name';
    name.textContent = tab.filename;
    el.appendChild(name);

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'pmd-tab-close';
    close.title = 'Close';
    close.setAttribute('aria-label', `Close ${tab.filename}`);
    close.textContent = '×';
    // A press on × must not start a drag or select the tab.
    close.addEventListener('pointerdown', (e) => e.stopPropagation());
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      this.cb.onClose(slotId, tab.uid);
    });
    el.appendChild(close);

    // A plain click selects; press and drag reorders or moves.
    el.addEventListener('pointerdown', (e) => this.onTabPointerDown(e, slotId, tab.uid, el, segEl));
    // Middle click closes, as in a browser. `auxclick` fires for the middle
    // button after a full press and release.
    el.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        this.cb.onClose(slotId, tab.uid);
      }
    });
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      this.cb.onTabContextMenu(slotId, tab.uid, e.clientX, e.clientY);
    });
    return el;
  }

  private onTabPointerDown(
    e: PointerEvent,
    slotId: string,
    uid: string,
    tabEl: HTMLElement,
    segEl: HTMLElement,
  ): void {
    if (e.button !== 0) return;
    const rect = tabEl.getBoundingClientRect();
    this.drag = {
      slotId,
      uid,
      tabEl,
      segEl,
      startX: e.clientX,
      startY: e.clientY,
      grabDX: e.clientX - rect.left,
      started: false,
      proxy: null,
      target: null,
    };
    const pointerId = e.pointerId;
    const onMove = (ev: PointerEvent): void => {
      if (ev.pointerId === pointerId) this.onTabPointerMove(ev);
    };
    const onUp = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointerId) return;
      this.detachDragListeners();
      this.onTabPointerUp(ev, slotId, uid);
    };
    // The browser took the pointer (a touch pan, a lost window): drop the
    // drag with no reorder, select or move.
    const onCancel = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointerId) return;
      this.detachDragListeners();
      this.endDrag();
    };
    this.detachDragListeners();
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    this.dragListeners = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
  }

  private detachDragListeners(): void {
    const detach = this.dragListeners;
    this.dragListeners = null;
    detach?.();
  }

  /** Clear the drag's visuals and state, and apply a render held back
   *  while it ran. Returns the drag that ended, if any. */
  private endDrag(): WorkspaceTabStrip['drag'] {
    const drag = this.drag;
    this.drag = null;
    if (drag) {
      drag.tabEl.classList.remove('pmd-tab-dragging');
      drag.proxy?.remove();
    }
    this.el.classList.remove('pmd-tab-strip-dragging');
    this.hideInsertCaret();
    // A render held back during the drag (see rebuild).
    if (this.pendingModel) this.render(this.pendingModel);
    return drag;
  }

  private onTabPointerMove(e: PointerEvent): void {
    const drag = this.drag;
    if (!drag) return;
    if (!drag.started) {
      if (
        Math.abs(e.clientX - drag.startX) < DRAG_THRESHOLD &&
        Math.abs(e.clientY - drag.startY) < DRAG_THRESHOLD
      ) {
        return;
      }
      drag.started = true;
      // The real tab stays put as a dim placeholder; a floating copy moves
      // with the pointer and the order is applied on drop.
      drag.tabEl.classList.add('pmd-tab-dragging');
      this.el.classList.add('pmd-tab-strip-dragging');
      drag.proxy = this.createDragProxy(drag.tabEl);
    }
    this.positionDragProxy(drag, e.clientX, e.clientY);

    // The segment under the pointer (else the one the drag started in), and
    // the gap the tab would land in, by the other tabs' midpoints.
    const segs = Array.from(this.el.querySelectorAll<HTMLElement>('.pmd-tab-seg'));
    let targetSeg: HTMLElement = drag.segEl;
    for (const seg of segs) {
      const r = seg.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right) {
        targetSeg = seg;
        break;
      }
    }
    // Leave the dragged tab out by uid, not by its drag class: a rebuild
    // queued before the drag started can replace the elements, and the
    // fresh ones carry no class.
    const siblings = Array.from(targetSeg.querySelectorAll<HTMLElement>('.pmd-tab')).filter(
      (t) => t.dataset['uid'] !== drag.uid,
    );
    let index = siblings.length;
    for (let i = 0; i < siblings.length; i++) {
      const r = siblings[i]!.getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) {
        index = i;
        break;
      }
    }
    drag.target = { segEl: targetSeg, index };
    this.showInsertCaret(targetSeg, siblings, index);
  }

  private onTabPointerUp(_e: PointerEvent, slotId: string, uid: string): void {
    const drag = this.endDrag();
    if (!drag) return;
    if (!drag.started) {
      // No drag: a click, which selects the tab.
      this.cb.onSelect(slotId, uid);
      return;
    }
    const target = drag.target;
    if (!target) return;
    const toSlotId = target.segEl.dataset['slot'] ?? slotId;
    // The destination segment's new order: its other tabs (by uid, see
    // onTabPointerMove) with the dragged tab inserted at the caret.
    const order = Array.from(target.segEl.querySelectorAll<HTMLElement>('.pmd-tab'))
      .map((t) => t.dataset['uid'] ?? '')
      .filter((u) => u !== '' && u !== uid);
    order.splice(Math.min(target.index, order.length), 0, uid);
    if (toSlotId === slotId) this.cb.onReorderSegment(slotId, order);
    else this.cb.onMoveTabToSegment(uid, slotId, toSlotId, order);
  }

  /** The floating copy of a tab that follows the pointer during a drag. */
  private createDragProxy(tabEl: HTMLElement): HTMLElement {
    const proxy = document.createElement('div');
    proxy.className = 'pmd-tab-drag-proxy';
    const dot = document.createElement('span');
    dot.className = 'pmd-tab-drag-proxy-dot';
    const name = document.createElement('span');
    name.className = 'pmd-tab-drag-proxy-name';
    name.textContent = tabEl.querySelector('.pmd-tab-name')?.textContent ?? '';
    proxy.append(dot, name);
    document.body.appendChild(proxy);
    return proxy;
  }

  private positionDragProxy(drag: NonNullable<WorkspaceTabStrip['drag']>, x: number, y: number): void {
    if (!drag.proxy) return;
    // Under the point the user grabbed, lifted a little above the pointer
    // so the name stays readable.
    const left = x - drag.grabDX;
    const top = y - 14;
    drag.proxy.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px) rotate(-2.5deg) scale(1.03)`;
  }

  private showInsertCaret(segEl: HTMLElement, siblings: HTMLElement[], index: number): void {
    if (!this.insertCaret) {
      this.insertCaret = document.createElement('div');
      this.insertCaret.className = 'pmd-tab-insert-caret';
      this.insertCaret.hidden = true;
      document.body.appendChild(this.insertCaret);
    }
    const segRect = segEl.getBoundingClientRect();
    let caretX: number;
    if (siblings.length === 0) caretX = segRect.left + 4;
    else if (index >= siblings.length) caretX = siblings[siblings.length - 1]!.getBoundingClientRect().right + 1;
    else caretX = siblings[index]!.getBoundingClientRect().left - 1;
    const caret = this.insertCaret;
    caret.style.left = `${Math.round(caretX)}px`;
    caret.style.top = `${Math.round(segRect.top + 3)}px`;
    caret.style.height = `${Math.round(segRect.height - 4)}px`;
    caret.hidden = false;
  }

  private hideInsertCaret(): void {
    if (this.insertCaret) this.insertCaret.hidden = true;
  }
}
