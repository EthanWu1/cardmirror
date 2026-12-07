export type PaneRouteChoice<Slot extends string> = Slot | 'separate';
import { pushOverlay, popOverlay } from './overlay-stack.js';
import { captureFocusForDialog, installModalKeys } from './text-prompt.js';
import { isBackdropClick } from './backdrop-click.js';

export interface PaneRouteSlot<Slot extends string> {
  id: Slot;
  label: string;
  filename: string;
  stackCount: number;
}

export interface PaneRouteOverlayOptions<Slot extends string> {
  filename: string;
  slots: readonly PaneRouteSlot<Slot>[];
  activeSlotId: Slot | null;
  allowSeparate?: boolean;
  separateLabel?: string;
  ariaLabel?: string;
}

function slotDisplayName(slot: PaneRouteSlot<string>): string {
  return slot.filename.trim();
}

function makeSlotButton<Slot extends string>(
  slot: PaneRouteSlot<Slot>,
  filename: string,
  active: boolean,
  finish: (choice: PaneRouteChoice<Slot> | null) => void,
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `pmd-pane-route-slot ${slot.stackCount > 0 ? 'is-open' : 'is-empty'}`;
  if (active) button.classList.add('is-active-slot');
  button.dataset['slot'] = slot.id;
  button.setAttribute('aria-label', `Open ${filename} into pane ${slot.label}`);

  const number = document.createElement('span');
  number.className = 'pmd-pane-route-number';
  number.textContent = slot.label;
  button.appendChild(number);

  const title = document.createElement('span');
  title.className = 'pmd-pane-route-title';
  title.textContent = slotDisplayName(slot);
  button.appendChild(title);

  button.addEventListener('click', (event) => {
    event.preventDefault();
    finish(slot.id);
  });
  return button;
}

export function showPaneRouteOverlay<Slot extends string>(
  opts: PaneRouteOverlayOptions<Slot>,
): Promise<PaneRouteChoice<Slot> | null> {
  return new Promise((resolve) => {
    // Register on the shared overlay stack so background number-key handlers
    // stand down — without it, picking a slot with '1'/'2'/'3' over the home
    // screen ALSO fires the matching home action.
    const overlayToken = pushOverlay();
    // Arm focus explicitly and restore it synchronously on close, before the
    // caller's own view.focus() runs, so the caller's focus wins the ordering.
    // (Electron's async focus restoration on dialog teardown has landed after
    // a renderer-side focus() before now.)
    const restoreFocus = captureFocusForDialog();
    const overlay = document.createElement('div');
    overlay.className = 'pmd-route-overlay pmd-pane-route-overlay';

    const dialog = document.createElement('div');
    dialog.className = 'pmd-route-dialog pmd-pane-route-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', opts.ariaLabel ?? `Open ${opts.filename}`);

    let settled = false;
    let removeKeys = (): void => {};
    const removalObserver = new MutationObserver(() => {
      if (!overlay.isConnected) finish(null);
    });

    const finish = (choice: PaneRouteChoice<Slot> | null): void => {
      if (settled) return;
      settled = true;
      removeKeys();
      removalObserver.disconnect();
      overlay.remove();
      popOverlay(overlayToken);
      restoreFocus();
      resolve(choice);
    };

    const header = document.createElement('div');
    header.className = 'pmd-route-header pmd-pane-route-header';
    header.textContent = `Open ${opts.filename} into...`;
    dialog.appendChild(header);

    const slots = document.createElement('div');
    slots.className = 'pmd-pane-route-slots';
    opts.slots.forEach((slot) => {
      slots.appendChild(makeSlotButton(slot, opts.filename, slot.id === opts.activeSlotId, finish));
    });
    dialog.appendChild(slots);

    const actions = document.createElement('div');
    actions.className = 'pmd-pane-route-actions';
    if (opts.allowSeparate) {
      const separate = document.createElement('button');
      separate.type = 'button';
      separate.className = 'pmd-route-cancel pmd-pane-route-cancel pmd-pane-route-separate';
      separate.textContent = opts.separateLabel ?? 'Open separate';
      separate.addEventListener('click', () => finish('separate'));
      actions.appendChild(separate);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'pmd-route-cancel pmd-pane-route-cancel';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => finish(null));
    actions.appendChild(cancel);
    dialog.appendChild(actions);

    overlay.appendChild(dialog);
    // A press that started on a slot button and drifted off before release
    // lands its click on the backdrop — that is not a Cancel.
    overlay.addEventListener('click', (event) => {
      if (isBackdropClick(event, overlay)) finish(null);
    });

    document.body.appendChild(overlay);
    removalObserver.observe(document.body, { childList: true });
    // Capture phase + top-of-stack guard (the shared modal-keys helper): a
    // second picker opened over this one (Ctrl+N while it is up) takes the
    // digits alone, instead of one keypress resolving both.
    removeKeys = installModalKeys(dialog, overlayToken, (event) => {
      if (event.key === 'Escape') {
        finish(null);
        return true;
      }
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
      const index = Number(event.key) - 1;
      if (Number.isInteger(index) && opts.slots[index]) {
        finish(opts.slots[index]!.id);
        return true;
      }
      if (opts.allowSeparate && event.key.toLowerCase() === 's') {
        finish('separate');
        return true;
      }
      return false;
    });
    (overlay.querySelector('button') as HTMLButtonElement | null)?.focus();
  });
}
