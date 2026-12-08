/**
 * The CardMirror mark in the status bar's bottom-right corner: a drag
 * handle for the focused document's file. Drag it into Slack, Mail,
 * Teams, Finder or Explorer and the OS receives the saved file — the
 * cross-platform counterpart of the macOS title-bar proxy icon (which
 * Windows and Linux lack). A click reveals the file in the file manager.
 *
 * Desktop only: the web build has no file paths, so the mark stays
 * hidden there (and on a packaged shell too old to start a native drag).
 * Dimmed while the focused doc has no file on disk — untitled, a
 * recovered draft, the home screen — because what travels is the file
 * as saved.
 *
 * The drag itself is Electron's `webContents.startDrag`, which must be
 * triggered from the renderer's own `dragstart` (see `host:drag-file-out`
 * in main.ts); the mark image doubles as the drag icon (Windows insists
 * on one).
 */

/** The app icon (apps/desktop/build/icon-source.svg, tight crop) at
 *  48px: the status-bar glyph and the drag icon. */
export const FILE_MARK_DATA_URL =
  'data:image/png;base64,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';

export interface FileDragHost {
  /** False on a packaged shell whose preload predates the drag surface. */
  canDragFileOut(): boolean;
  dragFileOut(path: string, iconDataUrl: string): void;
  showItemInFolder?(path: string): Promise<void>;
}

export interface FileDragMarkState {
  hidden: boolean;
  /** Shown but dimmed and inert: no file on disk to hand out. */
  inert: boolean;
  title: string;
}

export const DRAG_TITLE = 'Drag to share this file · Click to show it in its folder';
export const INERT_TITLE = 'Save the document to share its file from here';

/** Pure: what the mark should show for a host + the focused doc's handle
 *  (the absolute path on desktop; null when there is no file). */
export function fileDragMarkState(host: FileDragHost | null, handle: unknown): FileDragMarkState {
  if (!host || !host.canDragFileOut()) return { hidden: true, inert: true, title: '' };
  const path = typeof handle === 'string' && handle.length > 0 ? handle : null;
  return path
    ? { hidden: false, inert: false, title: DRAG_TITLE }
    : { hidden: false, inert: true, title: INERT_TITLE };
}

/** Wire the mark element. Returns the sync function the window-title
 *  path calls with the focused doc's handle on every identity change. */
export function installFileDragMark(
  el: HTMLElement,
  getHost: () => FileDragHost | null,
): (handle: unknown) => void {
  let currentPath: string | null = null;
  el.style.backgroundImage = `url("${FILE_MARK_DATA_URL}")`;
  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    // Electron: cancel the DOM drag and start the native one from here.
    e.preventDefault();
    const host = getHost();
    if (!host || !currentPath) return;
    host.dragFileOut(currentPath, FILE_MARK_DATA_URL);
  });
  el.addEventListener('click', () => {
    const host = getHost();
    if (!host || !currentPath) return;
    void host.showItemInFolder?.(currentPath);
  });
  return (handle: unknown): void => {
    const state = fileDragMarkState(getHost(), handle);
    currentPath = state.hidden || state.inert ? null : (handle as string);
    el.hidden = state.hidden;
    if (state.inert) el.dataset['inert'] = 'true';
    else delete el.dataset['inert'];
    el.title = state.title;
    el.setAttribute('aria-label', state.title || 'CardMirror');
    el.setAttribute('aria-disabled', state.inert ? 'true' : 'false');
  };
}
