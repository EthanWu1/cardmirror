/**
 * The round-navigation actions behind round-nav-commands.ts: back /
 * forward, Go to Card, pin the current card, and the speech-doc toggle.
 */
import type { EditorView } from 'prosemirror-view';
import { headingAtCaret, pinDocKey, toggleCardPin } from './card-pins.js';
import { getElectronHost } from './host/index.js';
import { activeNavView, navigateBack, navigateForward, revealView } from './nav-history.js';
import type { RoundNavAction } from './round-nav-commands.js';
import { getSpeechDocResolver } from './speech-doc-registry.js';
import { showToast } from './toast.js';

export function runRoundNav(action: RoundNavAction): void {
  // Runs inside ProseMirror's key handling: never let a failure escape.
  try {
    runRoundNavUnguarded(action);
  } catch (err) {
    console.error('[cardmirror] round navigation failed:', err);
  }
}

function runRoundNavUnguarded(action: RoundNavAction): void {
  switch (action) {
    case 'back':
      if (!navigateBack()) showToast('No earlier location');
      return;
    case 'forward':
      if (!navigateForward()) showToast('No later location');
      return;
    case 'goToCard':
      void import('./go-to-card-ui.js').then((m) => m.openGoToCard());
      return;
    case 'togglePin':
      togglePinAtCaret();
      return;
    case 'toggleSpeechDoc':
      void toggleSpeechDoc();
      return;
  }
}

/** Pin (or unpin) the card the caret is in. */
export function togglePinAtCaret(view: EditorView | null = activeNavView()): void {
  if (!view) {
    showToast('Open a document to pin a card');
    return;
  }
  const heading = headingAtCaret(view.state);
  if (!heading) {
    showToast('Put the cursor in a card or under a heading to pin it');
    return;
  }
  const key = pinDocKey(view);
  if (!key) {
    showToast("Couldn't pin: this document has no identity yet");
    return;
  }
  const label = heading.text.trim() || '(untitled heading)';
  const pinned = toggleCardPin(key, heading.id, label);
  showToast(pinned ? `Pinned “${clip(label)}”` : `Unpinned “${clip(label)}”`);
}

function clip(s: string): string {
  return s.length > 60 ? `${s.slice(0, 57)}…` : s;
}

/** The document to return to from the speech doc: the one focused when
 *  the toggle last went TO the speech doc. */
let returnView: EditorView | null = null;

/** Speech-doc toggle: from any document, show the speech doc; from the
 *  speech doc, go back to the document you came from. Each keeps its
 *  scroll and caret (tab switches restore exactly; panes side by side
 *  never move). */
export async function toggleSpeechDoc(): Promise<void> {
  const resolver = getSpeechDocResolver();
  const speechUid = resolver.getSpeechUid();
  if (!speechUid) {
    showToast('No speech doc — mark one first (Mark as Speech Doc)');
    return;
  }
  const active = activeNavView();
  const speechView = resolver.getSpeechView();
  if (speechView && active === speechView) {
    const back = returnView && !returnView.isDestroyed ? returnView : null;
    if (!back || !revealView(back)) showToast('No document to return to');
    return;
  }
  if (speechView) {
    if (active) returnView = active;
    if (!revealView(speechView)) showToast("Couldn't show the speech doc");
    return;
  }
  // The speech doc lives in another window (desktop multi-window).
  const host = getElectronHost();
  if (!host) {
    showToast('The speech doc is not open in this window');
    return;
  }
  try {
    const rows = await host.listDocs();
    const row = rows.find((r) => r.uid === speechUid);
    if (!row || row.isOwnWindow || !(await host.focusWindow(row.windowId))) {
      showToast('The speech doc is not open');
    }
  } catch {
    showToast("Couldn't switch to the speech doc's window");
  }
}
