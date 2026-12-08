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
